import { withArticle } from "@snagset/types/roles";
import { button, esc, footer, h1, hostOf, layout, p, small, url } from "./html.ts";

/**
 * The account mails, each `{ subject, text, html }`: the invite, the password
 * reset and the operator's test message. Moved here from their routes so the
 * words can be read and tested without a database; the plain text is word for
 * word what the routes sent before, and the HTML beside it says the same in
 * the house layout (`html.ts`), every string a person typed escaped there.
 *
 * The invite and the reset carry a one-time link, so the HTML shows the
 * address itself under the button too, as the cloud's newsletter
 * confirmation does: a button a mail program has broken still leaves a link
 * to paste. Neither has an opt-out — each is one mail somebody asked for.
 */

export interface Message {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

const pasteable = (address: string) => small(`Or paste this address into your browser:<br>${url(address)}`, "20px 0 0");

/** "<who> invited you to <studio>": the first mail a new teammate gets. */
export function inviteMail(o: { who: string; studio: string; role: string; link: string; expires: Date; base: string }): Message {
  const { who, studio, link } = o;
  const day = o.expires.toISOString().slice(0, 10);
  const subject = `${who} invited you to ${studio}`;
  return {
    subject,
    text:
      `${who} has invited you to join ${studio} as ${withArticle(o.role)}.\n\n` +
      `Open this link to join:\n${link}\n\n` +
      `It works once and expires on ${day}. ` +
      `If you were not expecting it, you can ignore this email.\n`,
    html: layout({
      subject,
      preheader: `${who} has invited you to join ${studio} as ${withArticle(o.role)}.`,
      body:
        h1(`Join ${esc(studio)}`) +
        p(`${esc(who)} has invited you to join <strong>${esc(studio)}</strong> as ${esc(withArticle(o.role))}.`) +
        button("Join the studio", link) +
        small(`It works once and expires on ${esc(day)}. If you were not expecting it, you can ignore this email.`, "20px 0 0") +
        pasteable(link),
      footer: footer({ why: "You get this because someone invited this address to a studio.", base: o.base }),
    }),
  };
}

/** "Reset your Snagset password" — self-hosted only; Cloud is passwordless. */
export function resetMail(o: { email: string; link: string; base: string }): Message {
  const { email, link, base } = o;
  const subject = "Reset your Snagset password";
  return {
    subject,
    text:
      `Somebody asked to reset the password for ${email} on ${hostOf(base)}.\n\n` +
      `Open this link to choose a new one:\n${link}\n\n` +
      `It works once and expires in an hour. ` +
      `If that was not you, ignore this email: nothing changes unless the link is used.\n`,
    html: layout({
      subject,
      preheader: "Open the link to choose a new password. It works once and expires in an hour.",
      body:
        h1("Reset your password") +
        p(`Somebody asked to reset the password for <strong>${esc(email)}</strong> on ${esc(hostOf(base))}.`) +
        button("Choose a new password", link) +
        small("It works once and expires in an hour. If that was not you, ignore this email: nothing changes unless the link is used.", "20px 0 0") +
        pasteable(link),
      footer: footer({ why: "You get this because someone asked to reset the password for this address.", base }),
    }),
  };
}

/** "Snagset can send mail": the operator's test, from Studio › General. No link, so no button. */
export function testMail(o: { base: string | null }): Message {
  const subject = "Snagset can send mail";
  const said =
    "This is the test message from Studio › General. If you are reading it, notifications " +
    "from this instance will arrive the same way.";
  return {
    subject,
    text: `${said}\n`,
    html: layout({
      subject,
      preheader: said,
      body: h1("Snagset can send mail") + p(esc(said), "0"),
      footer: footer({ why: "You get this because you sent a test message from Studio › General.", base: o.base }),
    }),
  };
}
