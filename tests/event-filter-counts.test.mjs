import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { importTsModule } from "./helpers/import-ts-module.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function makeEvent(id, category, overrides = {}) {
  return {
    id,
    title: id,
    description: "Event description",
    startsAt: "2026-05-25T18:30:00.000-07:00",
    location: "HUB",
    host: "QA",
    category,
    tags: [],
    source: "manual",
    rsvpRequired: false,
    scrapedAt: "2026-05-18T12:00:00.000Z",
    ...overrides,
  };
}

test("event category badge counts come from the full count source, not the loaded page", async () => {
  const { useEventFeedFilters } = await importTsModule(
    "src/components/events/useEventFeedFilters.ts"
  );
  let result;

  function Harness() {
    result = useEventFeedFilters({
      loadedEvents: [makeEvent("loaded-hangout", "hangout")],
      filterCountSource: [
        makeEvent("loaded-hangout", "hangout"),
        makeEvent("unloaded-hangout", "hangout"),
        makeEvent("unloaded-academic", "academic"),
      ],
      category: "all",
      query: "",
      dayWindow: "all",
      todayKey: "2026-05-23",
    });

    return React.createElement("pre", null, result.resultsLabel);
  }

  renderToStaticMarkup(React.createElement(Harness));

  assert.ok(result);
  assert.equal(result.filtered.length, 1);
  assert.equal(result.resultsLabel, "1 of 3 events loaded");
  assert.equal(result.counts.categories.get("all"), 3);
  assert.equal(result.counts.categories.get("hangout"), 2);
  assert.equal(result.counts.categories.get("academic"), 1);
});

test("event filter summary omits the total when every event is loaded", async () => {
  const { useEventFeedFilters } = await importTsModule(
    "src/components/events/useEventFeedFilters.ts"
  );
  let result;
  const hangoutEvent = makeEvent("loaded-hangout", "hangout");

  function Harness() {
    result = useEventFeedFilters({
      loadedEvents: [hangoutEvent],
      filterCountSource: [hangoutEvent],
      category: "all",
      query: "",
      dayWindow: "all",
      todayKey: "2026-05-23",
    });

    return React.createElement("pre", null, result.resultsLabel);
  }

  renderToStaticMarkup(React.createElement(Harness));

  assert.ok(result);
  assert.equal(result.resultsLabel, "1 event loaded");
});

test("the server's counts stand in until the lists load, for its own filters only", async () => {
  const { useEventFeedFilters } = await importTsModule(
    "src/components/events/useEventFeedFilters.ts"
  );
  const { DEFAULT_EVENT_FEED_QUERY } = await importTsModule(
    "src/components/events/events-filters.ts"
  );
  const loaded = makeEvent("loaded-hangout", "hangout");
  const initial = {
    filters: DEFAULT_EVENT_FEED_QUERY,
    feedTotal: 3,
    counts: {
      categories: new Map([["all", 3], ["hangout", 2]]),
      freeFood: 1,
      deadlines: 0,
      hostGroups: new Map([["all", 3]]),
    },
    countsByDay: new Map([["2026-05-25", 3]]),
  };
  const run = (overrides) => {
    let result;
    function Harness() {
      result = useEventFeedFilters({
        loadedEvents: [loaded],
        filterCountSource: null,
        calendarEvents: null,
        category: "all",
        query: "",
        dayWindow: "all",
        todayKey: "2026-05-23",
        initial,
        ...overrides,
      });
      return null;
    }
    renderToStaticMarkup(React.createElement(Harness));
    return result;
  };

  const first = run({});
  assert.equal(first.counts, initial.counts);
  assert.equal(first.countsByDay, initial.countsByDay);
  assert.equal(first.countsPending, false);
  assert.equal(first.hasDayCounts, true);
  assert.equal(first.resultsLabel, "1 of 3 events loaded");

  // A filter chosen before the lists arrive: no number is shown for it.
  const early = run({ category: "hangout" });
  assert.equal(early.countsPending, true);
  assert.equal(early.hasDayCounts, false);
  assert.equal(early.countsByDay.size, 0);

  // Once they arrive, the lists decide.
  const after = run({
    category: "hangout",
    filterCountSource: [loaded, makeEvent("arts", "arts")],
    calendarEvents: [loaded],
  });
  assert.equal(after.countsPending, false);
  assert.equal(after.matchingTotal, 1);
  assert.equal(after.feedTotal, 2);
  assert.deepEqual([...after.countsByDay], [["2026-05-25", 1]]);
});

test("event category badges use a full-feed count source outside pagination", () => {
  const feedPage = read("src/lib/events/initial-feed-counts.ts");
  const browser = read("src/components/events/EventsBrowser.tsx");
  const filters = read("src/components/events/useEventFeedFilters.ts");
  const data = read("src/lib/events/index.ts");

  // The versioned upcoming events, narrowed to the fields the rail counts.
  assert.match(data, /\.map\(toEventFilterCountSource\)/);
  assert.match(feedPage, /counts: countEventFacets\(upcoming, criteria\)/);
  assert.match(browser, /filterCountSource,/);
  assert.match(filters, /filterCountSource: EventFilterCountSource\[\] \| null/);
  assert.match(filters, /countEventFacets\(filterCountSource, filters/);
  assert.doesNotMatch(
    filters,
    /map\.set\("all", filteredExceptCategory\.length\)/
  );
});

test("facet counts in one pass equal counting each facet with the others applied", async () => {
  const fc = (await import("fast-check")).default;
  const filters = await importTsModule("src/components/events/events-filters.ts");
  const { HOST_GROUPS, matchesHostGroup } = await importTsModule("src/lib/host-groups.ts");
  const { isDeadlineKind } = await importTsModule("src/lib/events/content-kind.ts");
  const { CATEGORIES, countEventFacets, filterEventSource, matchesCategory } = filters;

  // The multi-pass definition the single pass replaced.
  function referenceCounts(events, criteria, searchText) {
    const except = (facet) => filterEventSource(events, criteria, { except: facet, searchText });
    const byCategory = except("category");
    const categories = new Map();
    for (const c of CATEGORIES) {
      categories.set(c.value, byCategory.filter((ev) => matchesCategory(ev, c.value)).length);
    }
    const byHost = except("hostGroup");
    const hostGroups = new Map([["all", byHost.length]]);
    for (const ev of byHost) {
      for (const { value } of HOST_GROUPS) {
        if (matchesHostGroup(ev, value)) hostGroups.set(value, (hostGroups.get(value) ?? 0) + 1);
      }
    }
    return {
      categories,
      freeFood: except("freeFood").filter((ev) => ev.hasFreeFood).length,
      deadlines: except("deadlines").filter((ev) => isDeadlineKind(ev.contentKind)).length,
      hostGroups,
    };
  }

  // One handle per Hosted by group, plus an ungrouped one.
  const handles = ["acc_ucr", "aacfucriverside", "aepi_ucr", "apspucr", "fsicucr", "nobody_here", undefined];
  const categoryValues = [...CATEGORIES.map((c) => c.value).filter((v) => v !== "all"), "other"];
  const eventArb = fc.record({
    title: fc.constantFrom("Boba night", "Career fair", "Showcase", "Study jam"),
    category: fc.constantFrom(...categoryValues),
    contentKind: fc.constantFrom("student_event", "student_deadline", undefined),
    hasFreeFood: fc.boolean(),
    hostHandle: fc.constantFrom(...handles),
    coHost: fc.option(fc.constantFrom(...handles), { nil: null }),
    day: fc.integer({ min: 20, max: 31 }),
  }).map(({ coHost, day, ...event }, ) => ({
    ...event,
    id: `${event.title}-${day}`,
    description: "",
    host: event.hostHandle ?? "Someone",
    hosts: coHost === null ? undefined : [
      { host: "Lead", hostHandle: event.hostHandle },
      { host: "Co-host", hostHandle: coHost },
    ],
    startsAt: `2026-05-${day}T19:00:00.000-07:00`,
    location: "HUB",
    tags: [],
  }));
  const criteriaArb = fc.record({
    category: fc.constantFrom(...CATEGORIES.map((c) => c.value)),
    dayWindow: fc.constantFrom("all", "today", "week", "weekend"),
    freeFood: fc.boolean(),
    deadlines: fc.boolean(),
    hostGroup: fc.constantFrom("all", ...HOST_GROUPS.map((g) => g.value)),
    query: fc.constantFrom("", "night", "@acc_ucr", "zzz"),
    todayKey: fc.constantFrom("2026-05-20", "2026-05-23", "2026-05-24"),
  });

  fc.assert(
    fc.property(fc.array(eventArb, { maxLength: 30 }), criteriaArb, fc.boolean(), (events, criteria, withText) => {
      const searchText = withText ? events.map(filters.buildEventSearchText) : undefined;
      const counts = countEventFacets(events, criteria, searchText);
      const expected = referenceCounts(events, criteria, searchText);
      assert.deepEqual([...counts.categories], [...expected.categories]);
      assert.deepEqual([...counts.hostGroups], [...expected.hostGroups]);
      assert.equal(counts.freeFood, expected.freeFood);
      assert.equal(counts.deadlines, expected.deadlines);
    }),
    { numRuns: 400 }
  );
});

test("filtering without a query never builds an event's search text", async () => {
  const { filterEventSource, matchesEventFilters } = await importTsModule(
    "src/components/events/events-filters.ts"
  );
  // Reading any searchable field would throw.
  const event = makeEvent("opaque", "hangout");
  for (const field of ["title", "description", "host", "location", "tags"]) {
    Object.defineProperty(event, field, { get() { throw new Error(`read ${field}`); } });
  }
  const criteria = { category: "all", dayWindow: "all", todayKey: "2026-05-23", query: "" };
  assert.equal(matchesEventFilters(event, criteria), true);
  assert.equal(filterEventSource([event], criteria).length, 1);
  assert.throws(() => matchesEventFilters(event, { ...criteria, query: "boba" }), /read title/);
});
