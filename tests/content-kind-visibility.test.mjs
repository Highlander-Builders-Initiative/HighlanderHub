import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("public event reads filter to PUBLIC_CONTENT_KINDS", () => {
  const data = read("src/lib/events/index.ts");

  assert.match(data, /from "@\/lib\/events\/content-kind"/);
  assert.match(data, /PUBLIC_CONTENT_KINDS/);

  // Browse, counts, calendar, and the week count all constrain content_kind:
  // every public read starts from publicEvents(), which adds the filter. Only
  // it and the detail lookup read the events table directly.
  assert.match(
    data,
    /function publicEvents\([^)]*\) \{\s*return supabase\s*\.from\("events"\)\s*\.select\(columns, options\)\s*\.in\("content_kind", PUBLIC_CONTENT_KINDS\);/
  );
  assert.equal((data.match(/\.from\("events"\)/g) ?? []).length, 2);
});

test("event detail by id is intentionally not content-kind filtered", () => {
  const data = read("src/lib/events/index.ts");
  // Deep links to any kind must still resolve (and admins reach all kinds).
  assert.match(data, /NOT content-kind filtered/);
});

test("row mapping and CampusEvent carry contentKind", () => {
  const mapRow = read("src/lib/events/map-event-row.ts");
  const eventType = read("src/types/event.ts");

  assert.match(mapRow, /contentKind: r\.content_kind/);
  assert.match(eventType, /contentKind: EventContentKind/);
});

test("admin can edit content_kind across all four kinds", () => {
  const types = read("src/app/admin/types.ts");
  const validate = read("src/app/admin/validate-event-update.ts");
  const hook = read("src/app/admin/useAdminEventEdit.ts");
  const drawer = read("src/app/admin/AdminEventEditDrawer.tsx");

  assert.match(types, /"content_kind"/);
  assert.match(types, /content_kind: EventContentKind/);
  assert.match(validate, /EVENT_CONTENT_KINDS/);
  assert.match(validate, /content_kind is invalid\./);
  assert.match(hook, /contentKind: event\.content_kind/);
  assert.match(hook, /content_kind: form\.contentKind/);
  assert.match(drawer, /setField\("contentKind"/);
  assert.match(drawer, /value="fundraiser"/);
  assert.match(drawer, /value="other"/);
});

test("deadlines render deadline-oriented affordances", () => {
  const card = read("src/components/events/EventCard.tsx");
  const timeColumn = read("src/components/events/EventListRowTimeColumn.tsx");
  const detail = read("src/components/events/EventDetailView.tsx");
  const a11y = read("src/lib/events/a11y.ts");

  assert.match(timeColumn, /isDeadlineKind/);
  assert.match(timeColumn, />\s*Due\s*</);
  assert.match(card, />Due </);
  assert.match(card, /eventTags\(event\)/);
  assert.match(detail, /Add reminder/);
  assert.match(a11y, /Deadline:/);
});

test("category rail is labeled Topics, not Browse", () => {
  const leftRail = read("src/components/events/EventsLeftRail.tsx");
  const sheet = read("src/components/events/EventsMobileFilterSheet.tsx");

  assert.match(leftRail, />Topics</);
  assert.match(sheet, />Topics</);
  assert.doesNotMatch(leftRail, />Browse</);
  assert.doesNotMatch(sheet, />Browse</);
});
