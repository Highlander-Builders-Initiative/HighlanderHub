import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { importTsModule } from "./helpers/import-ts-module.mjs";

const sourceFile = (path) => new URL(`../${path}`, import.meta.url);
const read = (path) => readFileSync(sourceFile(path), "utf8");

function event(id, sortAt) {
  return { id, sortAt };
}

test("event lists are read in a deterministic order, a batch at a time", () => {
  const source = read("src/lib/events/index.ts");

  assert.match(
    source,
    /\.order\("sort_at", \{ ascending: true \}\)\s*\.order\("id", \{ ascending: true \}\)\s*\.limit\(EVENTS_READ_BATCH_SIZE\)/
  );
});

test("merged event pages keep a stable order when feed times tie", async () => {
  const { mergeUniqueEventsInFeedOrder } = await importTsModule(
    "src/lib/events/merge.ts"
  );

  const sortAt = "2026-05-25T18:00:00.000Z";
  const merged = mergeUniqueEventsInFeedOrder(
    [event("event-b", sortAt)],
    [event("event-a", sortAt), event("event-c", "2026-05-25T19:00:00.000Z")]
  );

  assert.deepEqual(
    merged.map((item) => item.id),
    ["event-a", "event-b", "event-c"]
  );
});

test("feed order keeps Postgres's microsecond precision", async () => {
  const { compareFeedOrder } = await importTsModule("src/lib/events/feed-order.ts");
  // Postgres orders these by time; at millisecond precision they tie and the
  // id would put "event-a" first.
  assert.ok(compareFeedOrder(
    event("event-b", "2026-05-25T18:00:00.000100+00:00"),
    event("event-a", "2026-05-25T18:00:00.000200+00:00")
  ) < 0);
  assert.equal(compareFeedOrder(
    event("x", "2026-05-25T18:00:00Z"),
    event("x", "2026-05-25T11:00:00.000000-07:00")
  ), 0);
  // Ids tie-break by explicit en-US ICU collation (matching production Postgres).
  assert.ok(compareFeedOrder(event("event-a", "2026-05-25T18:00:00Z"), event("Event-B", "2026-05-25T18:00:00Z")) < 0);
  assert.ok(compareFeedOrder(event("ig_org_event_p1", "2026-05-25T18:00:00Z"), event("ig_org.event_p1", "2026-05-25T18:00:00Z")) < 0);
});
