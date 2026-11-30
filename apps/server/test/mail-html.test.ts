import { test } from "node:test";
import assert from "node:assert/strict";
import { esc, layout, footer } from "../src/mail/html.ts";
import { inviteMail, resetMail, testMail } from "../src/mail/account.ts";
import { renderNotice, type OutboxRow } from "../src/mail/notify.ts";
import { renderAssigned, type AssignedItem } from "../src/mail/assigned.ts";
import { renderDigest, type DigestEvent } from "../src/mail/digest.ts";
import { dashboardUrl, threadUrl } from "../src/mail/links.ts";

/**
 * The HTML beside every engine mail (the house layout, `mail/html.ts`).
 *
 * Three things are checked for each mail, because they are the three ways an
 * HTML part goes wrong where its text does not: a string somebody typed
 * reaching the markup unescaped, the one link that matters missing or
 * mangled, and the plain text drifting while the HTML was being added. The
 * account mails' text is pinned word for word as the routes sent it before.
 */

const BASE = "https://snag.studio.test";
const EVIL = `<img src=x onerror="alert(1)">&'`;
const EVIL_ESC = esc(EVIL);

/** No raw copy of the hostile string anywhere in the HTML: only its escaped form. */
function noRaw(html: string, what = EVIL) {
  assert.ok(!html.includes(what), `unescaped ${JSON.stringify(what)} in:\n${html}`);
}
/** `<a href="…">` values, decoded the way a browser reads the attribute. */
const hrefs = (html: string) =>
  [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">"));

test("the layout: no image, no remote font or stylesheet, no script; dark mode; the preheader and title escaped", () => {
  const html = layout({ subject: EVIL, preheader: EVIL, body: "<p>x</p>", footer: footer({ base: BASE }) });
  assert.doesNotMatch(html, /<img|<script|<link|@import|url\(/i);
  assert.match(html, /@media \(prefers-color-scheme: dark\)/);
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(html, /role="presentation"/, "table-based");
  noRaw(html);
  assert.equal(html.split(EVIL_ESC).length - 1, 2, "title and preheader, both escaped");
  assert.ok(hrefs(html).includes(BASE), "the footer names the instance it came from");
});

test("an address that is not http(s) never becomes a link", () => {
  const html = footer({ stop: "javascript:alert(1)", base: BASE });
  assert.ok(!html.includes("javascript:"), html);
  assert.ok(hrefs(html).includes("#"));
});

test("invite: the text word for word, the join link as the button and under it, every name escaped", () => {
  const link = `${BASE}/invite#tok_abc`;
  const m = inviteMail({ who: "Ada", studio: "Kilnwork", role: "member", link, expires: new Date("2026-12-07T10:00:00Z"), base: BASE });
  assert.equal(m.subject, "Ada invited you to Kilnwork");
  assert.equal(
    m.text,
    "Ada has invited you to join Kilnwork as a member.\n\n" +
      `Open this link to join:\n${link}\n\n` +
      "It works once and expires on 2026-12-07. If you were not expecting it, you can ignore this email.\n",
  );
  assert.deepEqual(
    hrefs(m.html).filter((h) => h === link).length,
    2,
    "the button and the address shown under it",
  );
  assert.match(m.html, />Join the studio</);

  const bad = inviteMail({ who: EVIL, studio: EVIL, role: "admin", link, expires: new Date(), base: BASE });
  noRaw(bad.html);
  assert.ok(bad.html.includes(EVIL_ESC));
  assert.ok(bad.text.startsWith(`${EVIL} has invited you to join ${EVIL} as an admin.`), "the text is not escaped: it is text");
});

test("reset: the text word for word, the link twice, the address escaped", () => {
  const link = `${BASE}/reset#tok_xyz`;
  const m = resetMail({ email: "ada@kilnwork.test", link, base: BASE });
  assert.equal(m.subject, "Reset your Snagset password");
  assert.equal(
    m.text,
    "Somebody asked to reset the password for ada@kilnwork.test on snag.studio.test.\n\n" +
      `Open this link to choose a new one:\n${link}\n\n` +
      "It works once and expires in an hour. If that was not you, ignore this email: nothing changes unless the link is used.\n",
  );
  assert.equal(hrefs(m.html).filter((h) => h === link).length, 2);
  noRaw(resetMail({ email: EVIL, link, base: BASE }).html);
});

test("test mail: the text word for word, no button", () => {
  const m = testMail({ base: BASE });
  assert.equal(m.subject, "Snagset can send mail");
  assert.equal(
    m.text,
    "This is the test message from Studio › General. If you are reading it, notifications from this instance will arrive the same way.\n",
  );
  assert.doesNotMatch(m.html, /class="btn"/);
  assert.match(testMail({ base: null }).html, />Snagset<\/td>/);
});

const row = (event: OutboxRow["event"]): OutboxRow => ({
  id: "r1",
  org_id: "o1",
  project_id: "p1",
  attempts: 1,
  thread_id: "t1",
  topic: "comment.created",
  event,
});
const LINK = threadUrl(BASE, "site_1", "SN-4", 2);

test("comment: the comment in its box, the thread as the button, the page linked, everything typed escaped", () => {
  const m = renderNotice(
    row({ threadKey: "SN-4", authorName: "Dana", body: "The table is wrong.\nSee row 2.", pageUrl: "https://client.test/pricing", toReviewer: "rv1" }),
    "rv@client.test",
    LINK,
    BASE,
    `${BASE}/unsubscribe?t=tok`,
  );
  assert.equal(m.subject, "SN-4: new comment from Dana");
  assert.match(m.text, /^Dana commented on SN-4:\n\nThe table is wrong\.\nSee row 2\.\n\nOn the page: https:\/\/client\.test\/pricing\nOpen the thread: /);
  assert.match(m.text, /\n\n— Snagset$/, "the text keeps its sign-off; the HTML has none");
  assert.doesNotMatch(m.html, /— Snagset/);
  const links = hrefs(m.html);
  assert.ok(links.includes(LINK), "the thread, round and all");
  assert.ok(links.includes("https://client.test/pricing"));
  assert.ok(links.includes(`${BASE}/unsubscribe?t=tok`), "a reviewer's mail has its opt-out in the footer");
  assert.match(m.html, /white-space:pre-wrap;[^>]*>The table is wrong\.\nSee row 2\.</, "line breaks kept");
  assert.match(m.html, /You get this because you took part in this thread\./);

  const bad = renderNotice(row({ threadKey: "SN-4", authorName: EVIL, body: EVIL, pageUrl: "javascript:alert(1)" }), "o@s.test", LINK, BASE, null);
  noRaw(bad.html);
  assert.ok(!bad.html.includes("javascript:alert(1)\""), "a page address that is not http(s) is not a link");
  assert.ok(!hrefs(bad.html).some((h) => h.startsWith("javascript:")));
  assert.doesNotMatch(bad.html, /Stop these emails/, "the owner's mail has no opt-out link: it has no header either");
  assert.match(bad.html, /You get this because you own this studio\./);
});

test("resolved: a sentence and the thread, escaped", () => {
  const m = renderNotice(row({ threadKey: "SN-4", resolved: true, actorName: EVIL, toReviewer: "rv1" }), "rv@c.test", LINK, BASE, null);
  assert.equal(m.subject, "SN-4 was marked resolved");
  assert.ok(m.text.startsWith(`${EVIL} marked SN-4 resolved.`));
  noRaw(m.html);
  assert.ok(hrefs(m.html).includes(LINK));
  assert.match(m.html, />See the thread</);
});

const item = (o: Partial<AssignedItem> = {}): AssignedItem => ({
  rowId: "a1",
  threadKey: "SN-7",
  site: "Kilnwork",
  siteUid: "site_1",
  round: 1,
  actorName: "Ada",
  excerpt: "Logo is blurry",
  ...o,
});

test("assigned, one: the snag as the button, the excerpt quoted, the opt-out in the footer", () => {
  const m = renderAssigned([item()], "dana@c.test", BASE, `${BASE}/unsubscribe?t=tok`);
  assert.equal(m.subject, "SN-7 was assigned to you on Kilnwork");
  assert.ok(m.text.startsWith("Ada assigned SN-7 to you on Kilnwork.\n\n“Logo is blurry”\n\nOpen it: "));
  const links = hrefs(m.html);
  assert.ok(links.includes(threadUrl(BASE, "site_1", "SN-7", 1)));
  assert.ok(links.includes(`${BASE}/unsubscribe?t=tok`));
  noRaw(renderAssigned([item({ site: EVIL, actorName: EVIL, excerpt: EVIL, threadKey: EVIL })], "d@c.test", BASE).html);
});

test("assigned, several: every snag linked under its site, the dashboard as the button", () => {
  const list = [
    item(),
    item({ rowId: "a2", threadKey: "SN-8", round: null, excerpt: "" }),
    item({ rowId: "a3", threadKey: "SN-2", site: EVIL, siteUid: "site_2" }),
  ];
  const m = renderAssigned(list, "dana@c.test", BASE);
  assert.equal(m.subject, "3 snags assigned to you across 2 sites");
  const links = hrefs(m.html);
  for (const it of list) {
    assert.ok(links.includes(threadUrl(BASE, it.siteUid, it.threadKey, it.round)), it.threadKey);
    assert.ok(m.html.includes(`href="${esc(threadUrl(BASE, it.siteUid, it.threadKey, it.round))}"`), `${it.threadKey}, escaped`);
  }
  assert.ok(links.includes(dashboardUrl(BASE)));
  noRaw(m.html);
  assert.doesNotMatch(m.html, /Stop these emails/, "no stop link without a header");
});

test("digest: every listed comment linked to its thread, the dashboard as the button, everything escaped", () => {
  const event: DigestEvent = {
    digest: true,
    through: "2026-11-30T00:00:00Z",
    total: 5,
    sites: [
      {
        name: "Kilnwork",
        uid: "site_1",
        count: 2,
        items: [
          { threadKey: "SN-1", round: 1, author: "Dana", excerpt: "Too small", page: "https://kilnwork.test/" },
          { threadKey: "SN-2", round: null, author: "Ada", excerpt: "Typo", page: "" },
        ],
      },
      { name: EVIL, uid: "site_2", count: 2, items: [{ threadKey: "X-1", round: 3, author: EVIL, excerpt: EVIL, page: "javascript:alert(1)" }] },
    ],
  };
  const m = renderDigest(event, "owner@s.test", BASE);
  assert.equal(m.subject, "5 new comments across 2 sites");
  assert.match(m.text, /…and 2 more not listed here\./);
  const links = hrefs(m.html);
  assert.ok(links.includes(threadUrl(BASE, "site_1", "SN-1", 1)));
  assert.ok(links.includes(threadUrl(BASE, "site_1", "SN-2", null)));
  assert.ok(links.includes(threadUrl(BASE, "site_2", "X-1", 3)));
  assert.ok(m.html.includes(`href="${esc(threadUrl(BASE, "site_1", "SN-1", 1))}"`), "the address escaped in its attribute (&amp;round=)");
  assert.ok(links.includes("https://kilnwork.test/"));
  assert.ok(links.includes(dashboardUrl(BASE)));
  assert.ok(!links.some((h) => h.startsWith("javascript:")));
  assert.match(m.html, /…and 2 more not listed here\./);
  assert.match(m.html, /You get this at most once a day\.</);
  assert.ok(!m.html.includes("SNAGSET_"), "the owner is never told to set a variable only the operator can");
  noRaw(m.html);
});
