import { test } from "node:test";
import assert from "node:assert/strict";
import { siteAddress } from "../src/lib/address.ts";

test("a site added with only its domain gets a whole address, not a bare fragment", () => {
  // The bug: adding a site asks for a domain and nothing else, and the
  // reviewer link read only the exact addresses, so it came out `/#snag_k=…`.
  assert.equal(siteAddress({ domain: "kilnwork.studio", origins: [] }), "https://kilnwork.studio");
});

test("the domain wins over an exact address; the exact address is the fallback", () => {
  assert.equal(siteAddress({ domain: "acme.com", origins: ["https://staging.acme.dev"] }), "https://acme.com");
  assert.equal(siteAddress({ domain: null, origins: ["https://acme.com/", "https://b.dev"] }), "https://acme.com");
});

test("with neither, or before the addresses load, there is no address", () => {
  assert.equal(siteAddress({ domain: null, origins: [] }), "");
  assert.equal(siteAddress(undefined), "");
});
