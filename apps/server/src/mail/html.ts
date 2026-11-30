/**
 * The house layout for the engine's mails, in HTML: the mark and the wordmark
 * centred over one white card on mist, the card's words left-aligned, one dark
 * button, a short centred footer in small type.
 *
 * Ported from Snagset Cloud's `src/mailHtml.js` rather than imported, so the
 * engine depends on nothing outside this repository and a Cloud user gets
 * one family of mail from both: the cloud's own (the sign-in code, the
 * onboarding) and the engine's (invites, comments, assignments, the digest).
 * A change to one should be made to the other.
 *
 * No image, no remote font, no tracking pixel: the mark is two boxes (Outlook
 * shows them square), the fonts are the reader's system's. Tables, because
 * Gmail and Outlook lay out nothing else reliably. Dark mode is the mail
 * program's: Apple Mail reads the `prefers-color-scheme` block, Gmail inverts
 * light colours on its own. Every mail that uses this also goes with its
 * plain text beside it (`Mail.text`), which stays the authority: the HTML
 * says the same things and adds no sign-off.
 *
 * THE PARTS TAKE HTML. Anything a person typed — a name, a studio's or a
 * site's name, a comment, an address — goes through `esc` before it reaches
 * one; the parts that take an address or a code escape their own argument.
 */

/** Escape for HTML text and for a double-quoted attribute. */
export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;",
  );
}

/** The colours: the Ruled direction's paper and inks, and the pencil for links (its night tint, #aabdff, in dark mode). */
export const C = {
  bg: "#f4f6f5",
  card: "#ffffff",
  ink: "#241e1e",
  ink2: "#3d3535",
  soft: "#6b7570",
  line: "#e6ebe8",
  code: "#f4f6f5",
  pencil: "#3d61d9",
} as const;
export const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/** Only http(s) addresses become links: a `javascript:` or `data:` href from a stored value is the one thing escaping does not stop. */
export function isWebUrl(s: string): boolean {
  return /^https?:\/\/[^\s"<>]+$/i.test(s);
}
/** An address for an `href`, escaped; anything that is not http(s) becomes `#`. */
const href = (url: string) => (isWebUrl(url) ? esc(url) : "#");

export const h1 = (html: string) =>
  `<h1 class="ink" style="margin:0 0 12px;font:600 22px/1.25 ${FONT};letter-spacing:-0.02em;color:${C.ink};">${html}</h1>`;
export const p = (html: string, margin = "0 0 16px") =>
  `<p class="ink2" style="margin:${margin};font:400 15px/1.55 ${FONT};color:${C.ink2};">${html}</p>`;
export const small = (html: string, margin = "16px 0 0") =>
  `<p class="soft" style="margin:${margin};font:400 13px/1.5 ${FONT};color:${C.soft};">${html}</p>`;
/** A small heading over a group (a site in a list). */
export const h2 = (html: string, margin = "20px 0 4px") =>
  `<p class="soft" style="margin:${margin};font:600 12px/1.4 ${FONT};letter-spacing:0.04em;text-transform:uppercase;color:${C.soft};">${html}</p>`;
/** Inline code. Escapes its argument. */
export const tt = (text: string) => `<code style="font:400 13px ${MONO};">${esc(text)}</code>`;
/**
 * Words somebody wrote (a comment), in a ruled box, line breaks kept.
 * Escapes its argument.
 */
export const quote = (text: string) =>
  `<div class="codebox ink2" style="margin:0 0 16px;padding:12px 14px;background:${C.code};border:1px solid ${C.line};border-radius:10px;font:400 15px/1.55 ${FONT};color:${C.ink2};white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere;">${esc(text)}</div>`;
/** A link in the pencil, never broken across two lines (labels are a few words). Escapes the address; the label is HTML. */
export const link = (url: string, html: string) =>
  `<a href="${href(url)}" class="pencil" style="color:${C.pencil};text-decoration:none;white-space:nowrap;">${html}</a>`;
/**
 * An address shown whole as its own label, allowed to break anywhere so a
 * long one never pushes the card wider than a phone. Not an http(s) address
 * (or one clipped short, ending in "…"), it is shown and not linked.
 */
export const url = (address: string) =>
  isWebUrl(address) && !address.endsWith("…")
    ? `<a href="${esc(address)}" class="pencil" style="color:${C.pencil};text-decoration:none;word-break:break-all;">${esc(address)}</a>`
    : `<span style="word-break:break-all;">${esc(address)}</span>`;
/** The one button a mail has. Escapes the label and the address. */
export const button = (label: string, address: string) =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 0;"><tr><td class="btn" style="border-radius:10px;background:${C.ink};"><a href="${href(address)}" style="display:inline-block;padding:12px 20px;font:600 15px/1 ${FONT};color:#ffffff;text-decoration:none;border-radius:10px;white-space:nowrap;">${esc(label)}</a></td></tr></table>`;

/** One entry in a ruled list: a linked title, a note beside it, and words under it. All text; everything is escaped. */
export interface Item {
  readonly title: string;
  readonly href: string;
  readonly meta?: string;
  readonly excerpt?: string;
  readonly page?: string;
}
/** A ruled list of entries — the digest's comments, a batch of assignments. */
export const items = (list: readonly Item[]) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 8px;">${list
    .map(
      (it) =>
        `<tr><td class="rule" style="padding:10px 0;border-top:1px solid ${C.line};">` +
        `<p style="margin:0;font:400 14px/1.45 ${FONT};"><a href="${href(it.href)}" class="ink" style="color:${C.ink};font-weight:600;text-decoration:none;">${esc(it.title)}</a>` +
        (it.meta ? `<span class="soft" style="color:${C.soft};"> · ${esc(it.meta)}</span>` : "") +
        `</p>` +
        (it.excerpt
          ? `<p class="ink2" style="margin:2px 0 0;font:400 14px/1.45 ${FONT};color:${C.ink2};overflow-wrap:anywhere;">${esc(it.excerpt)}</p>`
          : "") +
        (it.page ? `<p class="soft" style="margin:2px 0 0;font:400 12px/1.45 ${FONT};color:${C.soft};">${url(it.page)}</p>` : "") +
        `</td></tr>`,
    )
    .join("")}</table>`;

/** A link in the footer's small grey. Escapes the address; the label is HTML. */
export const footLink = (address: string, html: string) =>
  `<a href="${href(address)}" class="soft" style="color:${C.soft};">${html}</a>`;

/**
 * The footer: why the mail came (text, escaped), a way to stop it when there
 * is one, and the instance it came from. One item a line, as the cloud's.
 */
export function footer(o: { why?: string; stop?: string | null; base?: string | null }): string {
  const lines: string[] = [];
  if (o.why) lines.push(esc(o.why));
  if (o.stop) lines.push(footLink(o.stop, "Stop these emails"));
  const host = o.base ? hostOf(o.base) : null;
  lines.push(host && o.base ? `Snagset · ${footLink(o.base, esc(host))}` : "Snagset");
  return lines.join("<br><br>");
}

/** The host of an address, for a footer or a sentence; the address itself if it does not parse. */
export function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
}

/**
 * The whole mail. `body` and `footer` are HTML; `subject` and `preheader`
 * are text (escaped here).
 */
export function layout(m: { subject: string; preheader: string; body: string; footer: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${esc(m.subject)}</title>
<style>
@media (prefers-color-scheme: dark) {
  .bg { background:#121010 !important; } .card { background:#1a1616 !important; border-color:#312a2a !important; }
  .ink, .ink a, a.ink { color:#f3f5f4 !important; } .ink2 { color:#d9dfdb !important; } .soft, .soft a, a.soft { color:#a4ada7 !important; } .rule { border-color:#312a2a !important; }
  .mark { background:#f3f5f4 !important; } .btn { background:#f3f5f4 !important; } .btn a { color:#161212 !important; }
  .codebox { background:#121010 !important; border-color:#312a2a !important; }
  a.pencil, .soft a.pencil, .ink2 a.pencil { color:#aabdff !important; }
}
@media (max-width: 520px) { .pad { padding:28px 22px !important; } }
</style></head>
<body class="bg" style="margin:0;padding:0;background:${C.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(m.preheader)}</div>
<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.bg};">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;">
<tr><td align="center" style="padding:0 4px 24px;text-align:center;">
  <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;"><tr>
    <td style="vertical-align:middle;padding-right:8px;">
      <div class="mark" style="width:15px;height:15px;background:${C.ink};border-radius:8px 8px 8px 0;font-size:0;line-height:0;">&nbsp;</div>
      <div class="mark" style="width:20px;height:2px;margin-top:3px;background:${C.ink};font-size:0;line-height:0;">&nbsp;</div>
    </td>
    <td class="ink" style="vertical-align:middle;font:600 18px/1 ${FONT};letter-spacing:-0.02em;color:${C.ink};">Snagset</td>
  </tr></table>
</td></tr>
<tr><td class="card pad" style="background:${C.card};border:1px solid ${C.line};border-radius:14px;padding:36px 36px 32px;">${m.body}</td></tr>
<tr><td class="soft" align="center" style="padding:24px 4px 0;text-align:center;font:400 12px/1.6 ${FONT};color:${C.soft};">${m.footer}</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
