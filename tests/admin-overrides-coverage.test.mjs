import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RECORD, fingerprint } from "../verification/admin-overrides/fingerprint.mjs";

test("code the admin-override TLA+ model covers is unchanged since the model last passed", () => {
  const recorded = JSON.parse(readFileSync(new URL(`../${RECORD}`, import.meta.url), "utf8"));
  const current = fingerprint();
  const changed = Object.keys({ ...recorded, ...current }).filter(
    (unit) => recorded[unit]?.sha256 !== current[unit]?.sha256
  );
  assert.deepEqual(
    changed,
    [],
    `${changed.join(", ")} changed. This code can race an admin's edit, delete or "different" ` +
      "decision. Mirror the change in verification/admin-overrides/AdminOverrides.tla, run " +
      "verification/admin-overrides/check.sh (see its README), then record it with " +
      "`node verification/admin-overrides/fingerprint.mjs --write`."
  );
});
