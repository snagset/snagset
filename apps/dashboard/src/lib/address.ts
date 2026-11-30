import type { Addresses } from "./api";

/**
 * The address a link to a site starts with: a reviewer's `#snag_k=` link, the
 * brief's "open the page". `""` when the site has none, and the caller says so.
 *
 * The DOMAIN first: it is the site's real host, the one field adding a
 * site asks for, so a site added since the decision has it and usually nothing else.
 * Reading only the exact addresses gave such a site a link with no host,
 * `/#snag_k=…`. The exact addresses ("Also allowed": a staging host, a
 * preview, an older site from before the domain) are the fallback, the first
 * one, as before.
 *
 * `https://` because a domain is stored bare (`acme.com`, `www.` stripped):
 * a site that lives on `www.` redirects there, and the fragment rides along.
 */
export function siteAddress(a: Addresses | undefined): string {
  if (a?.domain) return `https://${a.domain}`;
  return a?.origins[0]?.replace(/\/+$/, "") ?? "";
}
