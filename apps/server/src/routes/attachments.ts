import { Hono, type Context } from "hono";
import { randomUUID, createHash } from "node:crypto";
import type postgres from "postgres";
import { HTTP_HEADER, ID_PREFIX } from "@snagset/types/names";
import type { Keyring } from "../keys.ts";
import type { ProjectCache } from "../projectCache.ts";
import type { SessionClaims } from "../session.ts";
import { getBucket, storageStatus } from "../storage/settings.ts";
import { storageKeyFor } from "../storage/bucket.ts";
import { inOrg, maintenance } from "../db/scope.ts";
import { holdFileForUpload } from "../storage/shared.ts";
import { usage, type LimitsSource } from "../plan.ts";

/**
 * Images through the API — (b).
 *
 * *"Browser → our API (≤ 256 KB by construction, clearing every platform cap)
 * → the server writes to the bucket."* Not a presigned direct PUT: images are
 * already inside the encode budget A9b′ sets, so routing them through the API
 * costs nothing and buys the size check, the quota accounting and the
 * project-scoped auth in one place. The presign path is for `kind: 'file'`,
 * which is (c) and not built here.
 *
 * THE CAP IS ENFORCED SERVER-SIDE, always. The widget encodes to 256 KB
 * (A9b′: WebP where encodable, JPEG on WebKit, quality stepped down until it
 * fits), but a cap only the client applies is not a cap.
 */

type Env = { Variables: { requestId: string; session?: SessionClaims } };
type Ctx = Context<Env>;

export interface AttachmentDeps {
  sql: postgres.Sql;
  keys: Keyring;
  projects: ProjectCache;
  /** `SNAGSET_STORAGE_MAX_IMAGE_BYTES` — 262144, which is A9b′'s 256 KB
   *  budget exactly. The widget encodes to fit it by stepping quality down;
   *  this is the server-side check that makes the budget true rather than
   *  merely intended. */
  maxImageBytes: number;
  /** The studio's limits: the plan's picture storage, checked beside L4's per-project ceiling. */
  limits: LimitsSource;
}

function fail(c: Ctx, status: number, code: string, message: string) {
  return c.json({ error: { code, message, requestId: c.get("requestId") } }, status as 400);
}

const EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
};

export function attachmentRoutes(deps: AttachmentDeps): Hono<Env> {
  const app = new Hono<Env>();
  const { sql, keys, projects } = deps;

  /**
   * Upload one image. `kind` is `screenshot` or `image` — the automatic
   * capture and a reviewer's own picture, which differ only in provenance.
   */
  app.post("/api/v1/projects/:uid/attachments", async (c) => {
    const project = await projects.get(c.req.param("uid"));
    if (!project) return fail(c, 404, "project_not_found", "No project with that uid.");

    const session = c.get("session");
    if (!session) return fail(c, 401, "unauthorized", "Open your review link, or reload the page, and try again.");

    const bucket = await getBucket(sql, keys);
    if (!bucket) {
      // Annotation mode. 409 rather than 500: the instance is working exactly
      // as configured, and the fix is an operator action, not a retry.
      return fail(
        c,
        409,
        "storage_not_configured",
        "This instance has no bucket connected, so it does not store pictures. Comments still work.",
      );
    }

    const kind = c.req.header(HTTP_HEADER.attachmentKind) ?? "screenshot";
    if (kind !== "screenshot" && kind !== "image") {
      return fail(c, 422, "validation_failed", `Unsupported attachment kind "${kind}" on this route.`);
    }

    const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim();
    const ext = EXT[contentType];
    if (!ext) {
      return fail(c, 415, "unsupported_media_type", `Expected an image; got "${contentType || "nothing"}".`);
    }

    const body = new Uint8Array(await c.req.arrayBuffer());
    if (!body.length) return fail(c, 400, "validation_failed", "The body was empty.");
    if (body.length > deps.maxImageBytes) {
      // The widget encodes to A9b′'s 256 KB budget; this is the check that
      // makes the budget true rather than merely intended.
      return fail(
        c,
        413,
        "body_too_large",
        `That image is ${Math.round(body.length / 1024)} KB; the limit is ${Math.round(deps.maxImageBytes / 1024)} KB.`,
      );
    }

    // The lifetime quota, counted in bucket bytes. Checked BEFORE the
    // write, because a quota enforced after the fact is a bill.
    if (project.id) {
      const [p] = await inOrg(sql, project.org_id, (tx) => tx<{ used: string; limit: string }[]>`
        SELECT storage_bytes_used AS used, storage_bytes_limit AS limit FROM projects WHERE id = ${project.id}
      `);
      const limit = Number(p?.limit ?? 0);
      if (limit > 0 && Number(p!.used) + body.length > limit) {
        return fail(
          c,
          413,
          "storage_quota_exceeded",
          "This project has used its picture storage. Existing comments are unaffected.",
        );
      }
    }

    // The plan's number for the whole studio, over every site. Read
    // before any write, like the ceiling above; unlimited on every self-host.
    const plan = await deps.limits(project.org_id);
    if (plan.storageBytes !== null) {
      const used = (await inOrg(sql, project.org_id, (tx) => usage(tx, project.org_id))).storageBytes;
      if (used + body.length > plan.storageBytes) {
        return fail(c, 413, "storage_quota_exceeded", "This studio has used the picture storage its plan includes. Existing comments are unaffected; a plan with more storage lifts it.");
      }
    }

    // The same digest the storage key is derived from, stored so integrity can
    // be checked without re-reading the object.
    const digest = createHash("sha256").update(body).digest();
    const key = storageKeyFor(project.id, body, ext);
    const width = Number(c.req.header(HTTP_HEADER.attachmentWidth)) || null;
    const height = Number(c.req.header(HTTP_HEADER.attachmentHeight)) || null;

    /*
     * EVERY UPLOAD IS ITS OWN ROW, whatever its bytes.
     *
     * The key is the content's hash, so two reviewers screenshotting the
     * identical viewport, or one reviewer leaving two comments on a page that
     * did not change, send the same key, and the bucket holds one object.
     * This used to hold one ROW as well: the column was UNIQUE, the insert
     * was ON CONFLICT DO NOTHING, and the second upload was answered with the
     * first one's id. That row was already bound to the first comment, the
     * thread create binds only pending rows, and the second comment was left
     * with no picture after a 201. Migration 0020 took the UNIQUE away. A row
     * is one picture on one comment; the file is shared, and it is the
     * reaper that asks whether anyone still holds it before it deletes one
     * (storage/shared.ts).
     *
     * EACH ROW IS COUNTED. Two comments with the same screenshot take its
     * bytes off the site's storage twice, although the bucket holds them
     * once. The counter is then the plain sum of the pictures a site shows,
     * and every path that gives bytes back (a deleted thread, a reaped
     * upload) gives back its own row's and has no other row to ask about.
     *
     * THE ROW BEFORE THE OBJECT, and that order is the shared file's safety,
     * not a preference: see the lock in storage/shared.ts. A row whose
     * object never arrives is given up below and is the reaper's on its
     * next tick, or, if this process dies in between, is a pending row like
     * any other and the reaper's in two hours.
     *
     * 'pending', and the schema is what taught me that. 05 section 3.6's
     * CHECKs say state='bound' requires bound_at AND exactly one of thread_id
     * or comment_id, and at upload time the thread does not exist yet,
     * because the widget uploads the picture and THEN creates the thread so
     * the attachment ref can ride the same write. So a row is born pending
     * and is bound by the thread create (05 section 6.6: v1's wire binds
     * attachments relationally after the fact).
     */
    const id = randomUUID();
    await inOrg(sql, project.org_id, async (tx) => {
      await holdFileForUpload(tx, key);
      await tx`
        INSERT INTO attachments (id, org_id, project_id, kind, state, storage_key, storage_backend,
                                 content_type, bytes, width, height, sha256, uploaded_by)
        VALUES (${id}, ${project.org_id}, ${project.id}, ${kind}::snag_attachment_kind, 'pending',
                ${key}, 's3', ${contentType}, ${body.length}, ${width}, ${height},
                ${digest}, ${session.sub})
      `;
      await tx`
        UPDATE projects SET storage_bytes_used = storage_bytes_used + ${body.length}
        WHERE id = ${project.id}
      `;
    });

    try {
      await bucket.put(key, body, contentType);
    } catch (e) {
      // The bucket is the operator's, so its failure is theirs to see, and
      // the reviewer's comment must survive it (the widget falls back to
      // sending the thread without a picture).
      console.error(`attachment upload failed [${c.get("requestId")}]`, e);
      /*
       * The row is given up, and its bytes come off the count now. It is
       * NOT marked orphaned here, and that is the point. An orphaned row
       * holds no file, and a row may stop holding one only when somebody has
       * asked, under the key's lock, whether it was the last, and deleted the
       * object if it was (storage/shared.ts). This row may be the last: the
       * same bytes can be in the bucket from a comment since deleted, whose
       * own row the reaper finished a moment ago BECAUSE this one named the
       * file. Marking this one orphaned would leave that object with nobody
       * to delete it, for good.
       *
       * So it is marked the way a deleted picture is, deleted_at and
       * released_at, and left pending: it cannot be bound or served, it is
       * not counted, it still holds, and reap-pending-attachments takes a
       * given-up row on its next tick whatever its age, asks the question
       * and deletes. No lock is taken here and nothing is asked of a bucket
       * that has just said no.
       *
       * If this write fails too, the row is an ordinary pending one, counted
       * until the same reaper reaches it in two hours.
       */
      await inOrg(sql, project.org_id, (tx) => tx`
        WITH gone AS (
          UPDATE attachments SET deleted_at = now(), released_at = now()
           WHERE id = ${id} AND state = 'pending' AND deleted_at IS NULL
          RETURNING project_id, bytes
        )
        UPDATE projects p
           SET storage_bytes_used = GREATEST(0, p.storage_bytes_used - gone.bytes)
          FROM gone
         WHERE p.id = gone.project_id
      `).catch((undo) => console.error(`attachment upload: could not give up ${id} [${c.get("requestId")}]`, undo));
      return fail(c, 502, "storage_unavailable", "The picture could not be stored. Your comment can still be sent.");
    }

    return c.json(
      {
        id: ID_PREFIX.attachment + id,
        kind,
        contentType,
        byteSize: body.length,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
      },
      201,
    );
  });

  /**
   * Serve the bytes back, proxied — (b): *"images proxied through the
   * blob route, cacheable"*.
   *
   * Proxied rather than redirected to a presigned URL because an image in a
   * comment thread is fetched by an `<img>` on our own origin, and a redirect
   * to a short-lived URL breaks the moment the page outlives the signature.
   */
  app.get("/api/v1/attachments/:id/blob", async (c) => {
    const wire = c.req.param("id");
    const id = wire.startsWith(ID_PREFIX.attachment) ? wire.slice(ID_PREFIX.attachment.length) : wire;
    const [row] = await maintenance(sql, (tx) => tx<{ storage_key: string; content_type: string; project_id: string }[]>`
      SELECT storage_key, content_type, project_id FROM attachments
      WHERE id = ${id} AND deleted_at IS NULL AND state <> 'orphaned'
    `);
    // Not an orphaned row's either. That used to follow from the bucket: a
    // reaped upload's object was gone, so the read below found nothing. Since
    // a file can be shared (storage/shared.ts) the object may still be there
    // for another comment, and a reaped row would go on serving it.
    if (!row) return fail(c, 404, "not_found", "No such attachment.");

    const bucket = await getBucket(sql, keys);
    if (!bucket) return fail(c, 409, "storage_not_configured", "This instance has no bucket connected.");

    const bytes = await bucket.get(row.storage_key).catch(() => null);
    if (!bytes) return fail(c, 404, "not_found", "That picture is not in the bucket.");

    // Immutable: the key is a content hash, so the bytes at it cannot change.
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    c.header("Content-Type", row.content_type);
    // Honest note: this route has NO auth. The control is that attachment ids
    // are unguessable UUIDs (a capability URL) plus ACAO: * so an <img> on any
    // origin can render it. A signed/expiring form is attachment_shares
    // and is not built yet.
    c.header("Cross-Origin-Resource-Policy", "cross-origin");
    c.header("Access-Control-Allow-Origin", "*");
    return c.body(bytes as unknown as ArrayBuffer);
  });

  return app;
}

/** A9b: derived server-side from bucket presence, never probed by the widget. */
export async function features(
  sql: postgres.Sql,
  keys: Keyring,
  env: Record<string, string | undefined> = process.env,
): Promise<{ screenshots: boolean; uploads: boolean }> {
  const st = await storageStatus(sql, keys, env);
  return { screenshots: st.connected, uploads: st.connected };
}
