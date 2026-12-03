import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type postgres from "postgres";
import { randomUUID } from "node:crypto";
import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { connect } from "../src/db/connect.ts";
import { loadConfig } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../src/routes/owner.ts";
import { createKeyring } from "../src/keys.ts";
import { getBucket } from "../src/storage/settings.ts";
import { holdFileForUpload } from "../src/storage/shared.ts";
import { runDueJobs } from "../src/jobs/index.ts";
import { collectDeletedAttachments, reapPendingAttachments } from "../src/jobs/reaper.ts";
import type { Bucket } from "../src/storage/bucket.ts";
import { HTTP_HEADER } from "@snagset/types/names";

/**
 * The same picture, twice.
 *
 * A reviewer who leaves two comments on a page that did not change between
 * them sends the same bytes twice: the capture is deterministic, so the
 * second screenshot is the first one again. The storage key is the content's
 * hash, so the bucket holds those bytes once, which is the design. What must
 * not follow from it is that the second comment has no picture, or that
 * deleting one comment takes the picture away from the other.
 *
 * Everything here goes through the routes a widget and a dashboard use
 * (upload, thread create, thread list, blob, thread delete) and the two
 * reaper jobs with the instance's own bucket client, against a bucket that
 * is a real HTTP server holding real objects. No attachment row is written
 * by hand. Skipped without `SNAGSET_TEST_DATABASE_URL`; drops the schema.
 */

const URL_ = process.env.SNAGSET_TEST_DATABASE_URL;
const skip = URL_ ? false : "set SNAGSET_TEST_DATABASE_URL to run the same-picture tests";

let sql: postgres.Sql;
let app: ReturnType<typeof createApp>;
let owner: { cookie: string; csrf: string };
let uid: string;
let guest: Record<string, string>;
let store: FakeBucket;
let bucket: Bucket;
const SECRET = Buffer.alloc(32, 11).toString("base64url");
const PASSWORD = "correct horse battery staple";
const json = { "content-type": "application/json" };
const as = (a: { cookie: string; csrf: string }) => ({ ...json, Cookie: a.cookie, [HTTP_HEADER.csrf]: a.csrf });

interface FakeBucket {
  server: HttpServer;
  url: string;
  /** What the bucket holds, by request path. */
  objects: Map<string, Buffer>;
  /** How many PUTs it has taken, refused ones included. */
  puts: number;
  refusePut: boolean;
  /** Runs once a PUT has arrived and before it is answered: the moment between an upload's row and its object. */
  duringPut: (() => Promise<void>) | null;
}

/** A bucket over HTTP: PUT stores, GET reads, DELETE forgets. */
function fakeBucket(): Promise<FakeBucket> {
  return new Promise((resolve) => {
    const self = { objects: new Map<string, Buffer>(), puts: 0, refusePut: false, duringPut: null } as FakeBucket;
    self.server = createHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const key = req.url ?? "/";
        if (req.method === "PUT") {
          self.puts++;
          if (self.duringPut) await self.duringPut().catch(() => {});
          // 403 and not 500: the client retries a 5xx for half a minute before it gives up.
          if (self.refusePut) return void res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
          self.objects.set(key, Buffer.concat(chunks));
          res.writeHead(200).end();
        } else if (req.method === "GET") {
          const body = self.objects.get(key);
          if (!body) return void res.writeHead(404).end();
          res.writeHead(200, { "content-type": "application/octet-stream" }).end(body);
        } else if (req.method === "DELETE") {
          self.objects.delete(key);
          res.writeHead(204).end();
        } else res.writeHead(405).end();
      });
    });
    self.server.listen(0, "127.0.0.1", () => {
      self.url = `http://127.0.0.1:${(self.server.address() as { port: number }).port}`;
      resolve(self);
    });
  });
}

/** A PNG's signature and then whatever makes this picture its own. */
const picture = (...tail: number[]) => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, ...tail]);

const upload = (bytes: Uint8Array) =>
  app.request(`/api/v1/projects/${uid}/attachments`, { method: "POST", headers: { ...guest, "content-type": "image/png" }, body: bytes });

/** Upload, and the wire id the widget would put in the thread it sends next. */
async function stored(bytes: Uint8Array): Promise<string> {
  const res = await upload(bytes);
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { id: string }).id;
}

/** A comment as the widget sends it: the picture's id rides the thread create. */
async function comment(body: string, attachment?: string): Promise<string> {
  const res = await app.request(`/api/v1/projects/${uid}/threads`, {
    method: "POST",
    headers: { ...guest, ...json },
    body: JSON.stringify({
      comment: { body },
      anchor: { offset: { x: 0.5, y: 0.5 }, page: { route: "/", pathname: "/", origin: "https://kilnwork.test" } },
      context: { url: "https://kilnwork.test/" },
      ...(attachment ? { attachments: [attachment] } : {}),
    }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { id: string }).id;
}

type Listed = { id: string; attachments?: { id: string; url: string }[] };

/** The dashboard's list: each thread with the pictures it shows. */
async function listed(): Promise<Map<string, Listed>> {
  const res = await app.request(`/api/v1/projects/${uid}/threads`, { headers: as(owner) });
  assert.equal(res.status, 200, await res.clone().text());
  return new Map(((await res.json()) as { data: Listed[] }).data.map((t) => [t.id, t]));
}

/** The one picture a thread shows, fetched the way an <img> would; null when it shows none. */
async function shown(threadId: string): Promise<{ id: string; status: number; bytes: Uint8Array } | null> {
  const t = (await listed()).get(threadId);
  assert.ok(t, `thread ${threadId} is in the list`);
  const a = t.attachments?.[0];
  if (!a) return null;
  const res = await app.request(a.url);
  return { id: a.id, status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
}

async function hasPicture(threadId: string, bytes: Uint8Array, why: string): Promise<string> {
  const s = await shown(threadId);
  assert.ok(s, `${why}: the thread lists a picture`);
  assert.equal(s.status, 200, `${why}: and the picture is served`);
  assert.deepEqual(s.bytes, bytes, `${why}: with the bytes that were uploaded`);
  return s.id;
}

const used = async () =>
  Number((await sql<{ used: string }[]>`SELECT storage_bytes_used AS used FROM projects WHERE uid = ${uid}`)[0]!.used);

const remove = async (threadId: string) => {
  const res = await app.request(`/api/v1/projects/${uid}/threads/${threadId}`, { method: "DELETE", headers: as(owner) });
  assert.equal(res.status, 204, await res.clone().text());
};

/** Both reaper jobs, with the instance's own bucket client, `hours` from now. */
async function reap(hours: number): Promise<void> {
  const at = new Date(Date.now() + hours * 3_600_000);
  const r = await runDueJobs(sql, [reapPendingAttachments(bucket), collectDeletedAttachments(bucket)], { force: true, budgetMs: 10_000, now: () => at });
  assert.deepEqual(r.failed, []);
}

before(async () => {
  if (skip) return;
  if (process.env.DATABASE_URL && URL_ === process.env.DATABASE_URL) throw new Error("SNAGSET_TEST_DATABASE_URL is the same as DATABASE_URL — this suite drops the schema.");
  sql = connect(URL_!, { max: 4 });
  await sql`DROP SCHEMA IF EXISTS public CASCADE`;
  await sql`CREATE SCHEMA public`;
  await migrate(sql, () => {});
  const orgId = randomUUID();
  const ownerId = randomUUID();
  await sql.begin(async (tx) => {
    await tx`SET LOCAL app.maintenance = 'on'`;
    await tx`INSERT INTO orgs (id, name, slug, plan) VALUES (${orgId}, 'Studio', 'studio', 'studio')`;
    await tx`INSERT INTO users (id, org_id, email, name, password_hash, email_verified) VALUES (${ownerId}, ${orgId}, 'o@studio.test', 'Owner', ${hashPassword(PASSWORD)}, true)`;
    await tx`INSERT INTO memberships (org_id, user_id, role) VALUES (${orgId}, ${ownerId}, 'owner')`;
  });
  app = createApp({
    sql,
    cfg: loadConfig({ SNAGSET_TRUST_PROXY: "1", DATABASE_URL: URL_!, SNAGSET_SECRET_KEY: SECRET, SNAGSET_BASE_URL: "https://review.example.dev" }),
    secretKey: SECRET,
    state: "READY",
    version: "0.0.0-test",
    commit: "test",
    sourceUrl: "https://example.test",
    modified: false,
    env: {},
  });
  const signedIn = await app.request("/auth/login", { method: "POST", headers: json, body: JSON.stringify({ email: "o@studio.test", password: PASSWORD }) });
  assert.equal(signedIn.status, 200, await signedIn.clone().text());
  owner = { cookie: signedIn.headers.getSetCookie().map((s) => s.split(";")[0]).join("; "), csrf: ((await signedIn.json()) as { csrfToken: string }).csrfToken };

  const made = await app.request("/api/v1/projects", { method: "POST", headers: as(owner), body: JSON.stringify({ name: "Kilnwork", domain: "kilnwork.test" }) });
  assert.equal(made.status, 201, await made.clone().text());
  uid = ((await made.json()) as { uid: string }).uid;

  store = await fakeBucket();
  const connected = await app.request("/api/v1/instance/storage", { method: "PUT", headers: as(owner), body: JSON.stringify({ endpoint: store.url, bucket: "pics", accessKeyId: "k", secretAccessKey: "s" }) });
  assert.equal(connected.status, 200, await connected.clone().text());
  // The client the sweep hands the reaper (jobs/set.ts), not a stand-in for it.
  const live = await getBucket(sql, createKeyring(SECRET), {});
  assert.ok(live, "the instance has a bucket");
  bucket = live;

  const exchange = await app.request(`/api/v1/projects/${uid}/sessions`, {
    method: "POST",
    headers: { ...json, Origin: "https://kilnwork.test" },
    body: JSON.stringify({ identity: { kind: "guest", name: "Carla", secret: "0123456789abcdef0123456789abcdef" } }),
  });
  assert.equal(exchange.status, 201, await exchange.clone().text());
  guest = { Authorization: `Bearer ${((await exchange.json()) as { sessionToken: string }).sessionToken}`, Origin: "https://kilnwork.test" };
  // The connect probe wrote and removed an object of its own; start from what is left.
  store.objects.clear();
  store.puts = 0;
});

after(async () => {
  store?.server.close();
  if (!skip) {
    await sql`DROP SCHEMA IF EXISTS public CASCADE`;
    await sql`CREATE SCHEMA public`;
  }
  await sql?.end({ timeout: 5 });
});

test("two comments on a page that did not change each keep their screenshot, and the bucket holds it once", { skip }, async () => {
  const shot = picture(1, 1, 1);
  const before_ = await used();

  // The order a reviewer produces: capture, upload, send; then the same again.
  const first = await comment("The heading is too tight.", await stored(shot));
  const second = await comment("And this button is off-centre.", await stored(shot));

  const a = await hasPicture(first, shot, "the first comment");
  const b = await hasPicture(second, shot, "the second comment, same bytes");
  assert.notEqual(a, b, "each comment has a picture of its own to show, delete and count");
  assert.equal(store.objects.size, 1, "the bucket holds the bytes once");
  assert.equal(await used(), before_ + 2 * shot.length, "each comment's picture is counted");
});

test("two reviewers who upload the same picture before either sends both keep it", { skip }, async () => {
  const shot = picture(2, 2, 2);
  const [one, two] = [await stored(shot), await stored(shot)];
  assert.notEqual(one, two, "two uploads are two pictures, whatever their bytes");
  const first = await comment("Mine.", one);
  const second = await comment("Mine too.", two);
  await hasPicture(first, shot, "the first to send");
  await hasPicture(second, shot, "the second to send");
});

test("deleting one of two comments that share a picture leaves the other its picture; the file goes with the last", { skip }, async () => {
  const shot = picture(3, 3, 3);
  const before_ = await used();
  const first = await comment("Keep me.", await stored(shot));
  const second = await comment("Delete me.", await stored(shot));
  const objects = store.objects.size;

  await remove(second);
  assert.equal(await used(), before_ + shot.length, "the deleted comment's picture stops being counted, the other's stays");
  await reap(1);
  await hasPicture(first, shot, "after the reaper collected the deleted comment's picture");
  assert.equal(store.objects.size, objects, "nothing left the bucket while a comment still shows it");
  const [waiting] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE state = 'bound' AND deleted_at IS NOT NULL`;
  assert.equal(waiting!.n, 0, "and the deleted row is done with, not left to be asked about on every tick");

  await remove(first);
  await reap(2);
  assert.equal(store.objects.size, objects - 1, "the last comment gone, the file leaves the bucket");
  assert.equal(await used(), before_, "and nothing of it is counted");
});

test("an upload that never reached a comment is reaped without taking a comment's picture with it", { skip }, async () => {
  const shot = picture(4, 4, 4);
  const before_ = await used();
  const kept = await comment("Sent.", await stored(shot));
  // The same picture again, for a comment the reviewer never sent.
  const abandoned = await stored(shot);
  assert.equal(await used(), before_ + 2 * shot.length);

  await reap(3); // past the two hours an unsent picture is kept
  const [row] = await sql<{ state: string }[]>`SELECT state FROM attachments WHERE id = ${abandoned.replace(/^att_/, "")}`;
  assert.equal(row!.state, "orphaned", "the unsent upload is reaped");
  assert.equal((await app.request(`/api/v1/attachments/${abandoned}/blob`)).status, 404, "and its own address stops serving the file the sent comment still has");
  await hasPicture(kept, shot, "after the unsent copy was reaped");
  assert.equal(await used(), before_ + shot.length, "only the unsent one stops being counted");
});

test("the same picture again after its first comment was deleted: before the reaper has collected it, and after", { skip }, async () => {
  const shot = picture(5, 5, 5);
  const gone = await comment("Posted in the wrong place.", await stored(shot));
  await remove(gone);

  // Deleted, its file still waiting for the reaper: the new comment must not lose its picture to that collection.
  const again = await comment("Posted again, in the right place.", await stored(shot));
  await hasPicture(again, shot, "before the reaper ran");
  await reap(1);
  await hasPicture(again, shot, "after the reaper collected the deleted one");

  // And once the bytes have left the bucket altogether, the same bytes are a new picture like any other.
  await remove(again);
  await reap(2);
  const fresh = await comment("A third time.", await stored(shot));
  await hasPicture(fresh, shot, "after the earlier copies were collected");
});

test("a picture uploaded and not yet sent holds its file: the reaper collects the deleted comment's row and leaves the file", { skip }, async () => {
  const shot = picture(9, 9, 9);
  await remove(await comment("Deleted before the reviewer tried again.", await stored(shot)));
  const objects = store.objects.size;

  // The reviewer has captured the same page again and is still typing: uploaded, not sent.
  const waiting = await stored(shot);
  await reap(1); // the deleted comment's row is collected now; an hour is well inside the two an unsent picture is kept
  assert.equal(store.objects.size, objects, "the file stays: a picture on its way to a comment names it");

  const sent = await comment("Sent after the reaper ran.", waiting);
  await hasPicture(sent, shot, "sent after the reaper collected the deleted one");
});

test("an upload of the same bytes while the reaper is deleting their file waits for it, and keeps its picture", { skip }, async () => {
  const shot = picture(7, 7, 7);
  await remove(await comment("Deleted, its file waiting for the reaper.", await stored(shot)));

  // The reaper, stopped where the race is: it has found nobody holding the file and is about to delete it.
  let reached!: () => void;
  let release!: () => void;
  const atDelete = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  const slow: Bucket = {
    ...bucket,
    del: async (key) => {
      reached();
      await gate;
      await bucket.del(key);
    },
  };
  const at = new Date(Date.now() + 3_600_000);
  const pass = runDueJobs(sql, [collectDeletedAttachments(slow)], { force: true, budgetMs: 10_000, now: () => at });
  await atDelete;

  let answered = false;
  const sending = Promise.resolve(upload(shot)).then((res) => {
    answered = true;
    return res;
  });
  const objects = store.objects.size;
  try {
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(answered, false, "the upload waits: its file is the one being deleted");
  } finally {
    // Whatever the assertion said, the reaper's transaction must not be left open behind the gate.
    release();
    assert.deepEqual((await pass).failed, []);
  }
  const res = await sending;
  assert.equal(res.status, 201, await res.clone().text());
  const kept = await comment("Sent while the reaper ran.", ((await res.json()) as { id: string }).id);
  await hasPicture(kept, shot, "after the reaper's delete went through");
  assert.equal(store.objects.size, objects, "deleted by the reaper, then written again by the upload");
});

test("the reaper does not wait on a file whose bytes are being uploaded: it leaves the row for its next tick", { skip }, async () => {
  const shot = picture(8, 8, 8);
  const gone = await stored(shot);
  await remove(await comment("Deleted while the same picture is on its way in again.", gone));
  const [row] = await sql<{ storage_key: string }[]>`SELECT storage_key FROM attachments WHERE id = ${gone.replace(/^att_/, "")}`;
  const objects = store.objects.size;
  const state = async () => (await sql<{ state: string }[]>`SELECT state FROM attachments WHERE id = ${gone.replace(/^att_/, "")}`)[0]!.state;

  // An upload caught between taking the key and committing its row: the upload's own lock, held open.
  let finish!: () => void;
  const inFlight = new Promise<void>((r) => (finish = r));
  let held!: () => void;
  const holding = new Promise<void>((r) => (held = r));
  const uploading = sql.begin(async (tx) => {
    await holdFileForUpload(tx, row!.storage_key);
    held();
    await inFlight;
  });
  await holding;
  const pass = reap(1).then(() => "back" as const);
  try {
    // A reaper that waited for the key would sit behind that upload until it ended; five seconds is the whole of its patience here.
    const outcome = await Promise.race([pass, new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 5_000))]);
    assert.equal(outcome, "back", "the reaper came back while the upload was still in flight");
    assert.equal(await state(), "bound", "left as it was");
    assert.equal(store.objects.size, objects, "and the file with it");
  } finally {
    // Whatever was found, neither transaction is left open behind the other.
    finish();
    await uploading;
    await pass.catch(() => {});
  }
  await reap(2);
  assert.equal(await state(), "orphaned", "collected on the next tick");
  assert.equal(store.objects.size, objects - 1);
});

test("a refused upload that was the last to name a deleted comment's file does not leave that file in the bucket", { skip }, async () => {
  const shot = picture(10, 10, 10);
  const gone = await stored(shot);
  await remove(await comment("Deleted, its file waiting for the reaper.", gone));
  const [named] = await sql<{ storage_key: string }[]>`SELECT storage_key FROM attachments WHERE id = ${gone.replace(/^att_/, "")}`;
  const objects = store.objects.size;
  const before_ = await used();

  // The same bytes again. Its row is in; the bucket has the write and has not answered. In that gap the
  // reaper collects the deleted comment's row and, rightly, leaves the file for the upload. Then the bucket says no.
  store.refusePut = true;
  store.duringPut = () => reap(1);
  try {
    const res = await upload(shot);
    assert.equal(res.status, 502, await res.clone().text());
  } finally {
    store.refusePut = false;
    store.duringPut = null;
  }
  const [first] = await sql<{ state: string }[]>`SELECT state FROM attachments WHERE id = ${gone.replace(/^att_/, "")}`;
  assert.equal(first!.state, "orphaned", "the reaper did run in the gap, and finished with the deleted comment's row");
  assert.equal(store.objects.size, objects, "and left the file, since the upload named it then");
  assert.equal(await used(), before_, "the refused picture is not counted");

  // A bucket still saying no when the reaper comes: the row waits for one that answers, and is not written off over the file.
  const refusing: Bucket = { ...bucket, del: async () => { throw new Error("the bucket said no"); } };
  const tried = await runDueJobs(sql, [reapPendingAttachments(refusing)], { force: true, budgetMs: 10_000, now: () => new Date(Date.now() + 3_600_000) });
  assert.deepEqual(tried.failed, []);
  const [still] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE storage_key = ${named!.storage_key} AND state <> 'orphaned'`;
  assert.equal(still!.n, 1, "refused by the bucket: the row still names the file");

  await reap(2);
  assert.equal(store.objects.size, objects - 1, "nobody names the file any more, so it leaves the bucket");
  const [holders] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE storage_key = ${named!.storage_key} AND state <> 'orphaned'`;
  assert.equal(holders!.n, 0, "and every row that named it is done with");
  assert.equal(await used(), before_, "with nothing given back twice");
});

test("a bucket that refuses the picture: 502, nothing is left counted, and the reaper finishes the row on its next tick", { skip }, async () => {
  const shot = picture(6, 6, 6);
  const before_ = await used();
  const objects = store.objects.size;
  store.refusePut = true;
  try {
    const res = await upload(shot);
    assert.equal(res.status, 502, await res.clone().text());
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "storage_unavailable");
  } finally {
    store.refusePut = false;
  }
  assert.equal(await used(), before_, "a picture that was not stored is not counted");

  await reap(0); // no two-hour wait for a row the upload itself gave up
  const [pending] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE state = 'pending'`;
  assert.equal(pending!.n, 0, "and no row waits for a file that is not there");
  assert.equal(await used(), before_, "its bytes are not given back a second time");
  assert.equal(store.objects.size, objects);

  // The bucket back, the same bytes go through.
  const kept = await comment("Second try.", await stored(shot));
  await hasPicture(kept, shot, "once the bucket answers again");
});
