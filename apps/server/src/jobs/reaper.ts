import type { Bucket } from "../storage/bucket.ts";
import type { Job, JobContext, JobOutcome } from "./index.ts";
import { fileHolding } from "../storage/shared.ts";

/**
 * The reaper, cut to the three jobs L1 needs.
 *
 * The design lists eighteen steps. The other fifteen land with L2, and the split is
 * not arbitrary — these three are the ones whose ABSENCE is already costing
 * something today:
 *
 *   · `write-mode-downgrade` makes the read-time downgrade in
 *     `routes/sessions.ts` real. Until now `effectiveWriteMode()` computed the
 *     right answer on every request and no row ever changed, so the dashboard
 *     showed `open` on a project that had behaved as `link-required` for days.
 *     One of those two is lying to the operator.
 *   · `expire-rows` (steps 1, 2, 4) deletes rows that are already expired by
 *     their own column. Nothing reads them — every consumer checks
 *     `expires_at` — so this is purely a table that grows without bound. A
 *     nonce table nobody sweeps is the one that eventually makes an INSERT
 *     slow at three in the morning.
 *   · `reap-pending-attachments` (step 5) is the one that costs actual money:
 *     an upload that was presigned and never bound leaves a blob in the bucket
 *     that no row will ever reference and no user will ever see.
 *
 * Every statement here is idempotent and bounded by a `WHERE` clause on time.
 * That is what makes DoD 3's "two ticks do not double-run" a belt-and-braces
 * guarantee rather than the only thing standing between us and corruption:
 * running any of these twice does exactly what running it once does.
 */

/** How many rows one pass will touch. Small enough that the transaction is
 *  short and the advisory lock is not held across a long DELETE; large enough
 *  that a normal backlog clears in one pass. `more: true` is what makes the
 *  size a batching decision rather than a cap on how much ever gets done. */
const BATCH = 500;

/**
 * The first-run auto-downgrade.
 *
 * The design gives a new project 24 hours of `open` writes so that `npx snagset`
 * reaches a first pin with no dashboard round trip. This is the other half:
 * the clock actually running out.
 *
 * `write_mode_downgrade_at = NULL` in the same statement, because the column
 * means "a downgrade is pending" and leaving a past timestamp on a project
 * that is already `link-required` makes the dashboard's countdown render a
 * negative number.
 */
export const writeModeDowngrade: Job = {
  name: "write-mode-downgrade",
  everyMs: 60_000,
  async run({ sql, now }: JobContext): Promise<JobOutcome> {
    const rows = await sql<{ id: string }[]>`
      UPDATE projects
         SET write_mode = 'link-required',
             write_mode_downgrade_at = NULL
       WHERE write_mode = 'open'
         AND write_mode_downgrade_at IS NOT NULL
         AND write_mode_downgrade_at <= ${now}
         AND deleted_at IS NULL
      RETURNING id
    `;
    return rows.length
      ? { did: rows.length, note: `${rows.length} project(s) downgraded to link-required` }
      : { did: 0 };
  },
};

/**
 * Rows whose own column says they are expired.
 *
 * One job rather than three because they share a shape, a cadence and a
 * failure mode, and three jobs would mean three advisory locks and three
 * `_jobs` rows to describe one sentence: "delete what has expired".
 *
 * The `stream_tickets` case (step 3) is deliberately absent — deleted
 * SSE outright, so there is no such table to sweep and a statement against one
 * would be dead code that reads as coverage.
 */
export const expireRows: Job = {
  name: "expire-rows",
  everyMs: 15 * 60_000,
  async run({ sql, now }: JobContext): Promise<JobOutcome> {
    // Separate statements, counted together. A single statement with UNION
    // would need different row shapes to line up and would tell the operator
    // nothing about WHICH table was growing.
    const idem = await sql`
      DELETE FROM idempotency_keys
       WHERE ctid IN (SELECT ctid FROM idempotency_keys WHERE expires_at < ${now} LIMIT ${BATCH})
    `;
    const nonces = await sql`
      DELETE FROM identity_nonces
       WHERE ctid IN (SELECT ctid FROM identity_nonces WHERE expires_at < ${now} LIMIT ${BATCH})
    `;
    const counters = await sql`
      DELETE FROM rate_counters
       WHERE ctid IN (SELECT ctid FROM rate_counters WHERE expires_at < ${now} LIMIT ${BATCH})
    `;

    // A mailed reset link, a day past its expiry. The day is kept so a
    // person opening yesterday's mail is told "expired" or "already used"
    // rather than "not valid", which reads as a broken link.
    const links = await sql`
      DELETE FROM password_resets
       WHERE ctid IN (SELECT ctid FROM password_resets WHERE expires_at < ${new Date(now.getTime() - 86_400_000)} LIMIT ${BATCH})
    `;

    const did = idem.count + nonces.count + counters.count + links.count;
    // Any one of them filling its batch means there is more of that one left.
    const more =
      idem.count === BATCH || nonces.count === BATCH || counters.count === BATCH || links.count === BATCH;
    return did
      ? {
          did,
          more,
          note: `expired ${idem.count} idempotency · ${nonces.count} nonces · ${counters.count} counters · ${links.count} links`,
        }
      : { did: 0, more };
  },
};

/**
 * Presigned uploads that were never bound to a comment.
 *
 * The two windows are the, and the difference between them is not a
 * rounding preference. An IMAGE is captured, resized and uploaded by our own
 * code inside one composer submission, so two hours is enormous slack for a
 * slow phone on hotel wifi. A FILE is a browser PUT straight to the bucket
 * against a 5-minute presign, so anything older than 15 minutes cannot still
 * be in flight — the URL it would use has already expired.
 *
 * `DeleteObject` is attempted unconditionally and its failure is swallowed,
 * because both outcomes are fine and neither is worth a retry: the browser may
 * never have PUT anything (delete on a missing key is a no-op in S3), or the
 * bucket may be misconfigured (in which case the row still has to leave
 * `pending`, or it is re-tried on every tick forever). What must NOT happen is
 * the row being marked orphaned while the bytes stay — so the delete is
 * attempted first and the row is updated after.
 *
 * A ROW THE UPLOAD ROUTE GAVE UP is taken at once, whatever its age. When the
 * bucket refuses an upload's write, the route marks the row deleted_at and
 * released_at, takes its bytes off the count and leaves it pending
 * (routes/attachments.ts): the row may be the last to name a file a deleted
 * comment left behind, and whether it is can only be asked here, under the
 * key's lock. For such a row a refused delete is NOT swallowed. It stays as
 * it is for the next tick, because the row exists for this delete and
 * nothing would come back for the object after it; a key that is not there
 * is not a refusal, so a row cannot get stuck on a file that never arrived.
 * Its bytes are not taken off a second time.
 *
 * THE FILE MAY NOT BE THIS ROW'S ALONE. Keys are content hashes, so the same
 * bytes uploaded again are another row naming the same object, and that row
 * may be on a comment that was sent. The delete is attempted only when no
 * other pending or bound row names the key (storage/shared.ts); the row is
 * written off and its bytes uncounted either way, since each row is counted.
 *
 * With no bucket configured the job does nothing and says so. That is the
 * annotation-mode deployment, where no blob was ever written and
 * there is nothing to reap.
 */
export function reapPendingAttachments(bucket: Bucket | null): Job {
  return {
    name: "reap-pending-attachments",
    everyMs: 5 * 60_000,
    async run({ sql, now, log }: JobContext): Promise<JobOutcome> {
      const imageCutoff = new Date(now.getTime() - 2 * 60 * 60_000);
      const fileCutoff = new Date(now.getTime() - 15 * 60_000);

      const rows = await sql<
        { id: string; project_id: string; storage_key: string; bytes: string; kind: string; given_up: boolean; released_at: Date | null }[]
      >`
        SELECT id, project_id, storage_key, bytes, kind, (deleted_at IS NOT NULL) AS given_up, released_at
          FROM attachments
         WHERE state = 'pending'
           AND ((kind = 'file' AND created_at < ${fileCutoff})
             OR (kind <> 'file' AND created_at < ${imageCutoff})
             OR deleted_at IS NOT NULL)
         ORDER BY created_at
         LIMIT ${BATCH}
      `;
      if (!rows.length) return { did: 0 };
      if (!bucket) {
        return { did: 0, note: `${rows.length} pending attachment(s) and no bucket to reap from` };
      }

      let reaped = 0;
      for (const row of rows) {
        // The file goes only with the last row that names it: the same bytes
        // may be on a comment that WAS sent (storage/shared.ts). And a row
        // whose bytes are being uploaded again this instant waits a tick.
        const holding = await fileHolding(sql, row);
        if (holding === "busy") continue;
        if (holding === "last") {
          try {
            await bucket.del(row.storage_key);
          } catch (e) {
            // Named, not silent: a bucket that refuses every delete is a bill
            // that grows, and the only place it shows up is here.
            log(`jobs: reap-pending-attachments: delete ${row.storage_key} failed: ${String(e)}`);
            // A given-up row is here FOR this delete, and may be the last to
            // name a file that is known to be there. It waits for a bucket
            // that answers, as a deleted picture does in the job below.
            if (row.given_up) continue;
          }
        }
        await sql`UPDATE attachments SET state = 'orphaned' WHERE id = ${row.id}`;
        // The counter. Decremented per row rather than in one statement at
        // the end so a mid-batch failure cannot leave the counter describing
        // rows that were already reaped. Not for a row whose bytes the upload
        // route already gave back when it gave the row up (released_at).
        if (!row.released_at) {
          await sql`
            UPDATE projects
               SET storage_bytes_used = GREATEST(0, storage_bytes_used - ${Number(row.bytes)})
             WHERE id = ${row.project_id}
          `;
        }
        reaped++;
      }

      return {
        did: reaped,
        more: rows.length === BATCH,
        note: `${reaped} orphaned upload(s) reaped`,
      };
    },
  };
}

/**
 * How long a deleted site keeps its pictures. The fixed grace: thirty
 * days, not a setting. The delete is soft so that a site deleted by mistake
 * is a row to restore, and for these thirty days it comes back whole. After
 * them its words are still in the database and its pictures are not.
 */
export const DELETED_SITE_GRACE_MS = 30 * 24 * 60 * 60_000;

/**
 * The "blob deleted … it is the expensive part" — the pictures of a
 * deleted thread or comment leave the bucket, and so do those of a site
 * deleted more than thirty days ago (DELETED_SITE_GRACE_MS).
 *
 * A DELETED SITE. Deleting a site marks the one row and touches nothing
 * under it, so its pictures are still `bound` and not deleted, and nothing
 * counted them against the studio from the moment the site went (plan.ts
 * sums live sites). They cost only us, in the bucket, and this is where
 * that ends: past the grace each is taken out and its row marked deleted and
 * `orphaned` like any other. The comparison is on `projects.deleted_at`, so a
 * site restored by hand inside the grace (the column set back to NULL) is
 * simply not selected, and one deleted before this existed is counted from
 * the day it was deleted. The site's rows and words are not touched.
 * A site whose pictures are all out stays a deleted site and is asked about
 * again on every tick; `attachments_site_idx` (0017) is what makes that an
 * empty index range and not a read of every row it ever had. The thirty
 * days are measured with the job's injected clock against a `deleted_at`
 * the database wrote, as every boundary in this file is.
 *
 * The delete itself already marked the row and took its bytes off the site's
 * count (storage/release.ts), so the studio has its room back before this
 * runs. What is left is ours: bytes in a bucket that no route will serve
 * again. A row is `bound` with `deleted_at` set exactly until this has dealt
 * with it, then `orphaned` — the same end state as an upload that never
 * reached a thread — so one pass never meets the same row twice.
 *
 * THE COUNTER MOVES HERE ONLY FOR A PICTURE NOBODY GAVE BACK. `released_at`
 * (0016) is set by the delete as it subtracts; a deleted picture without it
 * was deleted by a version that did not (before 0.1.45, or an older server
 * still running beside this one), and its bytes come off here, in the same
 * statement that marks it. Once, whichever of the two gets to it.
 *
 * Unlike the pending reaper, a delete the bucket refuses LEAVES the row as it
 * is, to be tried on the next tick: these bytes are known to exist, so marking
 * the row done while they stay would hide them for good. A missing key is not
 * a refusal (S3 answers a delete of nothing with success), so a row cannot
 * get stuck on a blob that is already gone. A refused row is not retried
 * inside the same run (`more` is false unless the whole batch went).
 *
 * A FILE SHARED WITH A LIVE PICTURE STAYS. Two comments with the same
 * screenshot are two rows naming one object (keys are content hashes). The
 * deleted one's row is marked `orphaned` here like any other, and the object
 * is deleted only when no other pending or bound row names it
 * (storage/shared.ts), so it leaves with whichever row is collected last.
 *
 * With no bucket the job does nothing and says how many are waiting: a studio
 * that disconnected its bucket still has the rows, and reconnecting it lets
 * the next tick finish.
 */
export function collectDeletedAttachments(bucket: Bucket | null): Job {
  return {
    name: "collect-deleted-attachments",
    everyMs: 5 * 60_000,
    async run({ sql, now, log }: JobContext): Promise<JobOutcome> {
      // Two reasons a bound picture is ours to take out, oldest first: it was
      // deleted itself (with its thread, round or comment), or its whole site
      // was deleted longer ago than the grace.
      const siteCutoff = new Date(now.getTime() - DELETED_SITE_GRACE_MS);
      const rows = await sql<{ id: string; storage_key: string }[]>`
        SELECT id, storage_key FROM (
          SELECT a.id, a.storage_key, a.deleted_at AS since
            FROM attachments a
           WHERE a.state = 'bound' AND a.deleted_at IS NOT NULL
          UNION ALL
          SELECT a.id, a.storage_key, p.deleted_at AS since
            FROM projects p
            JOIN attachments a ON a.project_id = p.id
           WHERE p.deleted_at < ${siteCutoff}
             AND a.state = 'bound' AND a.deleted_at IS NULL
        ) due
         ORDER BY since, id
         LIMIT ${BATCH}
      `;
      if (!rows.length) return { did: 0 };
      if (!bucket) {
        return { did: 0, note: `${rows.length} deleted attachment(s) and no bucket to take them out of` };
      }

      let collected = 0;
      for (const row of rows) {
        // The file goes only with the last row that names it. A row that is
        // not the last is marked all the same: it is done with, and the one
        // that IS the last finds no other holder when its turn comes. A row
        // whose bytes are being uploaded again this instant waits a tick.
        const holding = await fileHolding(sql, row);
        if (holding === "busy") continue;
        if (holding === "last") {
          try {
            await bucket.del(row.storage_key);
          } catch (e) {
            log(`jobs: collect-deleted-attachments: delete ${row.storage_key} failed: ${String(e)}`);
            continue;
          }
        }
        // What goes with the state, by the table's CHECKs: only a bound row
        // has `bound_at`, and only a bound row names a thread or a comment.
        // The row that is left says a picture of this size was here, in
        // this site, and no longer says where. One statement: the row is
        // locked, marked, and its bytes subtracted only if they never were.
        await sql`
          WITH old AS (
            SELECT id, project_id, bytes, released_at
              FROM attachments
             WHERE id = ${row.id} AND state = 'bound'
               FOR UPDATE
          ),
          done AS (
            UPDATE attachments a
               SET state = 'orphaned', bound_at = NULL, thread_id = NULL, comment_id = NULL,
                   deleted_at = COALESCE(a.deleted_at, now()),
                   released_at = COALESCE(a.released_at, now())
              FROM old
             WHERE a.id = old.id
            RETURNING old.project_id, old.bytes, old.released_at AS was
          )
          UPDATE projects p
             SET storage_bytes_used = GREATEST(0, p.storage_bytes_used - done.bytes)
            FROM done
           WHERE p.id = done.project_id AND done.was IS NULL
        `;
        collected++;
      }
      // More only when the whole batch went: a batch of refusals would
      // otherwise be asked for again and again inside one tick.
      return {
        did: collected,
        more: rows.length === BATCH && collected === rows.length,
        ...(collected < rows.length ? { note: `${rows.length - collected} could not be taken out of the bucket yet and will be tried again` } : {}),
      };
    },
  };
}

/** The L1 set, in the order a tick runs them: cheapest and most
 *  user-visible first, so a budget that runs out costs the least. */
export function l1Jobs(bucket: Bucket | null): Job[] {
  return [writeModeDowngrade, expireRows, reapPendingAttachments(bucket), collectDeletedAttachments(bucket)];
}
