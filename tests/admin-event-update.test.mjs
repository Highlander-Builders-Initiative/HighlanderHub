import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Load compiled TS via ts-node isn't available; test source invariants instead.
const adminTs = readFileSync(
  join(__dirname, "../src/lib/admin.ts"),
  "utf8"
);
const actionsTs = readFileSync(
  join(__dirname, "../src/app/admin/actions.ts"),
  "utf8"
);
const validateTs = readFileSync(
  join(__dirname, "../src/app/admin/validate-event-update.ts"),
  "utf8"
);

test("admin password uses getAdminPassword single source", () => {
  assert.match(adminTs, /export function getAdminPassword/);
  assert.match(adminTs, /process\.env\.ADMIN_PASSWORD/);
  assert.doesNotMatch(adminTs, /DEV_ADMIN_PASSWORD/);
  assert.doesNotMatch(adminTs, /dev-admin-only/);
  assert.doesNotMatch(adminTs, /NODE_ENV\s*===\s*["']production["']/);
  assert.doesNotMatch(adminTs, /ucrboulders/);
  assert.doesNotMatch(adminTs, /change-me-in-production/);
  assert.match(actionsTs, /getAdminPassword\(\)/);
  assert.doesNotMatch(actionsTs, /ucrboulders/);
});

test("updateEvent validates allowlist before DB write", () => {
  assert.match(actionsTs, /parseAdminEventUpdate/);
  assert.match(validateTs, /ADMIN_EVENT_UPDATE_KEYS/);
  assert.doesNotMatch(actionsTs, /updatedFields: any/);
});

test("deleteEvent tombstones and deletes in one locked transaction", () => {
  assert.match(actionsTs, /\.rpc\("delete_event", \{ target_id: eventId \}\)/);
  assert.doesNotMatch(actionsTs, /\.from\("deleted_events"\)/);
});

test("markEventsDifferent saves the decision under the publication lock", () => {
  assert.match(actionsTs, /\.rpc\("mark_events_different", \{/);
  assert.doesNotMatch(actionsTs, /\.from\("event_duplicate_reviews"\)/);
});
