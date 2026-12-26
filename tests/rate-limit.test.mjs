import { test } from "node:test";
import assert from "node:assert/strict";
import { importTsModule } from "./helpers/import-ts-module.mjs";

const { clientIp } = await importTsModule("src/lib/rate-limit.ts");

test("the client address is the one Cloudflare sets", () => {
  assert.equal(clientIp(new Headers({ "cf-connecting-ip": "203.0.113.5" })), "203.0.113.5");
  assert.equal(clientIp(new Headers({ "cf-connecting-ip": "2001:db8::1" })), "2001:db8::1");
});

test("headers a client can write never pick the bucket", () => {
  const forged = { "x-forwarded-for": "198.51.100.1", "x-real-ip": "198.51.100.2" };
  assert.equal(clientIp(new Headers(forged)), "unknown");
  assert.equal(clientIp(new Headers({ ...forged, "cf-connecting-ip": "203.0.113.5" })), "203.0.113.5");
});

test("missing or invalid addresses share a bucket", () => {
  for (const value of ["", "arbitrary-key", "999.1.1.1", "https://example.com"]) {
    assert.equal(clientIp(new Headers({ "cf-connecting-ip": value })), "unknown");
  }
  assert.equal(clientIp(new Headers()), "unknown");
});
