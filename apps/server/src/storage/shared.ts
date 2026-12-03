import type postgres from "postgres";

/**
 * Several pictures, one file.
 *
 * The storage key is the content's hash under the site's id
 * (`storageKeyFor`), so the same bytes uploaded twice to one site are one
 * object in the bucket. Each upload is still its own row: its own id, its
 * own comment, its own delete. So a file can have several rows naming it,
 * and the one thing that must never happen is the file leaving the bucket
 * while a row that is still shown names it.
 *
 * Two rules keep that, and both live here so that the upload and the reaper
 * cannot come to mean different things by them:
 *
 *   · WHO HOLDS A FILE. A row that is `pending` or `bound`. An `orphaned`
 *     row is one the reaper has finished with; it names a key and holds
 *     nothing. A `bound` row with `deleted_at` set still holds, until the
 *     reaper reaches it: it is the reaper's own turn at that row that lets
 *     go, so of two deleted rows naming one file the second one collected
 *     is the one that deletes it. The same goes for a `pending` row the
 *     upload route gave up when the bucket refused its write. ONLY THE
 *     REAPER MAKES A ROW `orphaned`, and only after `fileHolding` below:
 *     a row marked orphaned anywhere else could be the last to name a file,
 *     and no job comes back for an orphaned row.
 *
 *   · THE LOCK. "Nobody else holds it" and "delete it" are two steps with a
 *     network call between them, and an upload of the same bytes can land in
 *     the gap: the reaper finds no other holder, the upload writes the object
 *     and its row, the reaper deletes the object. The new comment then has a
 *     row and no picture, for good. An advisory lock on the key closes the
 *     gap. The reaper takes it exclusively before it looks and keeps it until
 *     its pass commits. The upload takes it shared, in the transaction that
 *     inserts its row, and writes the object only after that transaction has
 *     committed. So either the row is there when the reaper looks, and the
 *     file stays; or the reaper is done before the row exists, and the
 *     object is written after the delete, not before it.
 *
 *   · WHO WAITS. The upload waits for the lock; the reaper only TRIES it,
 *     and leaves the row for its next tick when an upload has it. That is
 *     not politeness. The reaper's pass is one transaction that by then may
 *     hold the site's `projects` row (it takes bytes off the counter as it
 *     goes), and the upload, holding the key, is about to wait for that same
 *     row to add its own. A reaper that waited for the key there would be a
 *     deadlock, and Postgres would settle it by failing one of the two. A
 *     file whose bytes are being uploaded this instant is in no hurry to be
 *     deleted.
 *
 * Transaction-scoped, for the reason `migrate.ts` gives: a pooler in
 * transaction mode hands out a backend per transaction, and a session lock
 * taken on one and released on another is held by nobody. Shared between
 * uploads, so two reviewers sending the same picture never wait on each
 * other. An upload waits only on a reaper pass that is, at that moment,
 * collecting a file with exactly its bytes, and for no longer than the rest
 * of that pass.
 *
 * 0x6364424C is the ASCII for "cdBL", picked as `JOB_LOCK_NAMESPACE` picks
 * "cdJB": the number means nothing, and every instance computes the same
 * one. `hashtext` runs in Postgres on both sides, so the two agree by
 * construction; a collision between two keys costs a wait and nothing else.
 */
export const FILE_LOCK_NAMESPACE = 0x6364424c;

/** The upload's side: hold the key while this transaction inserts a row that names it. */
export async function holdFileForUpload(tx: postgres.TransactionSql, storageKey: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock_shared(${FILE_LOCK_NAMESPACE}, hashtext(${storageKey}))`;
}

/**
 * The reaper's side: may this row's file leave the bucket?
 *
 *   "last"    no other row that is pending or bound names the key: delete it.
 *   "shared"  another row still holds it: leave the file, finish the row.
 *   "busy"    an upload of these bytes is in flight: leave the row as it is
 *             and ask again on the next tick.
 *
 * Takes the key's lock first and keeps it to the end of the caller's
 * transaction, which is what makes "last" still true when the delete that
 * follows reaches the bucket. So it is for a caller already inside a
 * transaction, as every job is (jobs/index.ts); on a bare connection the
 * lock would be gone before the answer came back.
 *
 * Two statements on purpose. A statement's snapshot is taken when it starts,
 * so one that locked and looked in the same breath could miss the row of an
 * upload that committed in between.
 */
export async function fileHolding(
  tx: postgres.Sql | postgres.TransactionSql,
  row: { id: string; storage_key: string },
): Promise<"last" | "shared" | "busy"> {
  const [lock] = await tx<{ ok: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${FILE_LOCK_NAMESPACE}, hashtext(${row.storage_key})) AS ok
  `;
  if (!lock?.ok) return "busy";
  const [other] = await tx<{ id: string }[]>`
    SELECT id FROM attachments
     WHERE storage_key = ${row.storage_key} AND id <> ${row.id} AND state <> 'orphaned'
     LIMIT 1
  `;
  return other ? "shared" : "last";
}
