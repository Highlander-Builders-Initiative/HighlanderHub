// Property-based tests (fast-check) for the app-side event logic: Pacific
// date math, the feed's pagination and restore, filters and their URL, host
// display, validation and small helpers. Each property generalizes a past fix
// or an invariant the code states in its comments; the commit is named above
// each test. A property that found a real bug stays here marked `todo` with
// its minimal counterexample.
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { registerHooks } from "node:module";
import { test } from "node:test";
import fc from "fast-check";
import { importTsModule } from "./helpers/import-ts-module.mjs";
import { optimizerAllows, supabaseOrigin } from "./helpers/next-remote-match.mjs";

process.env.NEXT_PUBLIC_SUPABASE_URL ??= "https://placeholder.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "test";
delete process.env.HIGHLANDERHUB_E2E_FIXTURES;

const RUNS = { numRuns: 200 };
const FEW = { numRuns: 60 };

const dates = await importTsModule("src/lib/dates.ts");
const { campusDaypart, solarElevation } = await importTsModule("src/lib/daylight.ts");
const { resolveObservedDayKey, SCROLL_SPY_OFFSET_PX } = await importTsModule(
  "src/lib/events/observed-day-key.ts"
);
const { mergeUniqueEventsInFeedOrder } = await importTsModule("src/lib/events/merge.ts");
const { groupByDay } = await importTsModule("src/lib/events/grouping.ts");
const { calendarJumpEndsAtLoadedBoundary } = await importTsModule(
  "src/lib/events/calendar-feed-pagination.ts"
);
const { validateEventTimes, normalizeHttpUrl } = await importTsModule(
  "src/lib/events/validation.ts"
);
const { isOnlineLocation } = await importTsModule("src/lib/events/location.ts");
const contentKind = await importTsModule("src/lib/events/content-kind.ts");
const { joinHostNames, hostNamesByline, hostHandlesByline } = await importTsModule(
  "src/lib/events/host-byline.ts"
);
const { publicEventHosts, isAnonymizedHostHandle } = await importTsModule(
  "src/lib/events/anonymized-hosts.ts"
);
const { eventRowToCampusEvent } = await importTsModule("src/lib/events/map-event-row.ts");
const { shareCalendarEvents } = await importTsModule("src/lib/events/share-calendar-events.ts");
const { isOptimizableFlyerHost } = await importTsModule("src/lib/events/flyer-hosts.ts");
const { clientIp } = await importTsModule("src/lib/rate-limit.ts");
const { cn } = await importTsModule("src/lib/utils.ts");
const hostGroups = await importTsModule("src/lib/host-groups.ts");
const filters = await importTsModule("src/components/events/events-filters.ts");
const { restoreEventsUntilTarget, deriveRestoreIntent } = await importTsModule(
  "src/lib/events/feed-restore.ts"
);
const feedSession = await importTsModule("src/lib/events/feed-session.ts");
const { duplicateMergeChanges } = await importTsModule("src/app/admin/duplicate-merge.ts");

// The data layer imports Next and React server helpers; stand them in, as
// tests/event-query-boundaries does, so getEventsPage runs against a fake API.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/cache") {
      return { url: "data:text/javascript,export const unstable_cache = (fn) => fn;", shortCircuit: true };
    }
    if (specifier === "react") {
      return { url: "data:text/javascript,export const cache = (fn) => fn;", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const eventsData = await importTsModule("src/lib/events/index.ts");
hook.deregister();

// ---------------------------------------------------------------------------
// Independent Pacific-time oracle: US rules since 2007 (DST from the second
// Sunday of March, 2 AM PST, to the first Sunday of November, 2 AM PDT).
// ---------------------------------------------------------------------------
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const MIN_MS = Date.UTC(2008, 0, 1);
const MAX_MS = Date.UTC(2037, 11, 31);

function nthSunday(year, month, n) {
  let count = 0;
  for (let d = 1; d <= 31; d += 1) {
    if (new Date(Date.UTC(year, month, d)).getUTCDay() === 0 && ++count === n) return d;
  }
  throw new Error("unreachable");
}
function pacificOffsetHours(ms) {
  const year = new Date(ms - 8 * HOUR).getUTCFullYear();
  const dstStart = Date.UTC(year, 2, nthSunday(year, 2, 2), 10);
  const dstEnd = Date.UTC(year, 10, nthSunday(year, 10, 1), 9);
  return ms >= dstStart && ms < dstEnd ? -7 : -8;
}
const pad = (n, w = 2) => String(n).padStart(w, "0");
function oracleWall(ms) {
  const d = new Date(ms + pacificOffsetHours(ms) * HOUR);
  return {
    dayKey: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    ms: d.getUTCMilliseconds(),
  };
}
/** The instant of Pacific midnight opening `dayKey`. */
function oracleMidnight(dayKey) {
  const [y, m, d] = dayKey.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 8);
  // Midnight is never inside a DST gap in the US rules (changes happen at 2 AM).
  return guess + (pacificOffsetHours(guess) === -7 ? -HOUR : 0);
}
function oracleAddDays(dayKey, n) {
  const [y, m, d] = dayKey.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}
/** sort_at as the event_sort_at migration defines it. */
function oracleSortAt(kind, startsAt, endsAt) {
  const start = Date.parse(startsAt);
  const end = endsAt ? Date.parse(endsAt) : NaN;
  const midnight = (ms) => {
    const w = oracleWall(ms);
    return w.hour === 0 && w.minute === 0 && w.second === 0 && w.ms === 0;
  };
  if (kind === "student_deadline" && end > start && midnight(start) && midnight(end)) {
    const key = oracleWall(start).dayKey;
    return new Date(oracleMidnight(oracleAddDays(key, 1)) - 60 * 1000).toISOString();
  }
  return new Date(start).toISOString();
}

const instantArb = fc.integer({ min: MIN_MS, max: MAX_MS });
// Instants that crowd the DST changeovers (and midnights) as well as anywhere.
const dstEdgeArb = fc
  .tuple(fc.integer({ min: 2008, max: 2037 }), fc.boolean(), fc.integer({ min: -3 * 60, max: 26 * 60 }))
  .map(([year, spring, minutes]) => {
    const base = spring
      ? Date.UTC(year, 2, nthSunday(year, 2, 2), 8)
      : Date.UTC(year, 10, nthSunday(year, 10, 1), 7);
    return base + minutes * 60 * 1000;
  });
const anyInstant = fc.oneof(instantArb, dstEdgeArb);
const dayKeyArb = fc
  .integer({ min: Date.UTC(2008, 0, 1) / DAY, max: Date.UTC(2037, 11, 1) / DAY })
  .map((d) => new Date(d * DAY).toISOString().slice(0, 10));
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Pacific date math (cb13993, 4b6dc9a)
// ---------------------------------------------------------------------------

test("cb13993: pacificDayKey matches an independent DST-rule oracle for any instant", () => {
  fc.assert(
    fc.property(anyInstant, (ms) => {
      assert.equal(dates.pacificDayKey(iso(ms)), oracleWall(ms).dayKey);
    }),
    { numRuns: 400 }
  );
});

test("4b6dc9a: the datetime-local form round-trips every instant to the minute", () => {
  fc.assert(
    fc.property(anyInstant, (ms) => {
      const wall = dates.formatPacificDateTimeInput(iso(ms));
      const w = oracleWall(ms);
      assert.equal(wall, `${w.dayKey}T${pad(w.hour)}:${pad(w.minute)}`);
      const parsed = dates.parsePacificDateTimeInput(wall);
      assert.ok(parsed, wall);
      // Re-rendering what was parsed always shows the same wall time.
      assert.equal(dates.formatPacificDateTimeInput(parsed), wall);
    }),
    { numRuns: 400 }
  );
});

test("4b6dc9a: parsing the form back gives the same instant, or the first of the two a fall-back wall time names", () => {
  // A datetime-local value cannot say which 1:00 AM of the fall-back night it
  // means: 2008-11-02T09:00Z (PST) parses back as 08:00Z (PDT).
  const check = (ms) => {
    const floored = Math.floor(ms / 60000) * 60000;
    const wall = dates.formatPacificDateTimeInput(iso(ms));
    const parsed = dates.parsePacificDateTimeInput(wall);
    if (parsed === iso(floored)) return;
    assert.equal(parsed, iso(floored - 3600000));
    assert.equal(dates.formatPacificDateTimeInput(parsed), wall);
  };
  check(Date.parse("2008-11-02T09:00:00Z"));
  fc.assert(fc.property(anyInstant, check), { numRuns: 400 });
});

test("4b6dc9a: a typed wall time parses to that wall time, or is rejected (DST gap, bad day)", () => {
  const wallArb = fc.record({
    y: fc.integer({ min: 2008, max: 2037 }),
    mo: fc.integer({ min: 1, max: 12 }),
    d: fc.integer({ min: 1, max: 31 }),
    h: fc.integer({ min: 0, max: 23 }),
    mi: fc.integer({ min: 0, max: 59 }),
  });
  fc.assert(
    fc.property(wallArb, ({ y, mo, d, h, mi }) => {
      const wall = `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}`;
      const parsed = dates.parsePacificDateTimeInput(wall);
      const realDay = new Date(Date.UTC(y, mo - 1, d)).getUTCDate() === d;
      const springGapDay = mo === 3 && d === nthSunday(y, 2, 2) && h === 2;
      if (!realDay || springGapDay) {
        assert.equal(parsed, null, wall);
      } else {
        assert.ok(parsed, wall);
        assert.equal(dates.formatPacificDateTimeInput(parsed), wall);
      }
    }),
    { numRuns: 400 }
  );
});

test("cb13993: day-key arithmetic is calendar arithmetic, whatever the offset", () => {
  fc.assert(
    fc.property(dayKeyArb, fc.integer({ min: -400, max: 400 }), fc.integer({ min: -400, max: 400 }), (key, a, b) => {
      assert.equal(dates.addPacificDays(key, a), oracleAddDays(key, a));
      assert.equal(dates.addPacificDays(dates.addPacificDays(key, a), b), dates.addPacificDays(key, a + b));
      assert.equal(
        dates.pacificWeekdayIndex(dates.addPacificDays(key, a)),
        (((dates.pacificWeekdayIndex(key) + a) % 7) + 7) % 7
      );
    }),
    RUNS
  );
});

test("cb13993: relativeDay and the day heading agree with the day keys, across DST", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  fc.assert(
    fc.property(anyInstant, fc.integer({ min: -3 * 24 * 60, max: 10 * 24 * 60 }), (nowMs, deltaMin) => {
      t.mock.timers.setTime(nowMs);
      const target = iso(nowMs + deltaMin * 60 * 1000);
      const today = oracleWall(nowMs).dayKey;
      const key = dates.pacificDayKey(target);
      const relative = dates.relativeDay(target);
      assert.equal(relative === "Today", key === today, `${target} vs now ${iso(nowMs)}`);
      assert.equal(relative === "Tomorrow", key === oracleAddDays(today, 1));
      const heading = dates.pacificDayHeading(key, dates.pacificTodayKey());
      if (relative === "Today" || relative === "Tomorrow") assert.equal(heading.label, relative);
      else assert.ok(!["Today", "Tomorrow"].includes(heading.label));
      // Within the coming week it names the weekday the heading names.
      const ahead = (Date.parse(`${key}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY;
      if (ahead > 1 && ahead < 7) assert.equal(relative, heading.weekday);
    }),
    RUNS
  );
});

test("4ca04fe: an all-day span reads All day (through its last day) across 23- and 25-hour days", () => {
  fc.assert(
    fc.property(dayKeyArb, fc.integer({ min: 1, max: 5 }), (key, days) => {
      const start = iso(oracleMidnight(key));
      const end = iso(oracleMidnight(oracleAddDays(key, days)));
      const last = oracleAddDays(key, days - 1);
      assert.equal(
        dates.formatAllDay(start, end),
        days === 1 ? "All day" : `All day through ${dates.formatPacificMonthDay(last)}`
      );
      const event = { contentKind: "student_event", startsAt: start, endsAt: end, sortAt: start };
      assert.equal(dates.eventTimeLabel(event, "start"), dates.formatAllDay(start, end));
      // Any start off Pacific midnight has clock times.
      assert.equal(dates.formatAllDay(iso(oracleMidnight(key) + 60 * 1000), end), null);
    }),
    RUNS
  );
});

test("4ca04fe: a deadline reads as when it is due; a timed event's label is its wall time", () => {
  fc.assert(
    fc.property(anyInstant, fc.constantFrom("student_event", "student_deadline"), fc.boolean(), (ms, kind, dateOnly) => {
      const key = oracleWall(ms).dayKey;
      const startsAt = dateOnly ? iso(oracleMidnight(key)) : iso(Math.floor(ms / 60000) * 60000);
      const endsAt = dateOnly ? iso(oracleMidnight(oracleAddDays(key, 1))) : undefined;
      const sortAt = oracleSortAt(kind, startsAt, endsAt);
      const label = dates.eventTimeLabel({ contentKind: kind, startsAt, endsAt, sortAt }, "start");
      if (dateOnly && kind === "student_event") {
        assert.equal(label, "All day");
        return;
      }
      if (dateOnly) assert.equal(label, "11:59 PM");
      // "h:mm AM" is the 24-hour wall time the edit form shows.
      const [hh, mm] = dates.formatPacificDateTimeInput(sortAt).slice(11).split(":").map(Number);
      const expected = `${((hh + 11) % 12) + 1}:${pad(mm)} ${hh < 12 ? "AM" : "PM"}`;
      assert.equal(label, expected);
      // A deadline is filed under the day it is due on.
      assert.equal(dates.pacificDayKey(sortAt), dates.pacificDayKey(startsAt));
    }),
    RUNS
  );
});

test("cb13993: the month grid is six whole weeks, Sunday first, holding the whole month", () => {
  fc.assert(
    fc.property(dayKeyArb, (key) => {
      const monthKey = dates.startOfPacificMonthKey(key);
      const { start, end } = dates.pacificCalendarGridRange(monthKey);
      assert.equal(dates.pacificWeekdayIndex(start), 0);
      assert.equal(dates.addPacificDays(start, dates.CALENDAR_GRID_DAYS - 1), end);
      assert.ok(start <= monthKey);
      const lastOfMonth = dates.addPacificDays(dates.addPacificMonths(monthKey, 1), -1);
      assert.ok(end >= lastOfMonth, `${end} < ${lastOfMonth}`);
      assert.ok(start <= key && key <= end);
    }),
    RUNS
  );
});

test("dayWindowRange never reaches into the past and Week/Weekend stay in this week", () => {
  fc.assert(
    fc.property(dayKeyArb, fc.constantFrom("today", "week", "weekend"), (today, window) => {
      const range = filters.dayWindowRange(window, today);
      assert.ok(range.start >= today && range.start <= range.end);
      const span = (Date.parse(range.end) - Date.parse(today)) / DAY;
      assert.ok(span >= 0 && span <= 6, `${window} ${today} → ${range.end}`);
      if (window === "today") assert.deepEqual(range, { start: today, end: today });
      if (window === "week") assert.equal(dates.pacificWeekdayIndex(range.end), 6);
      if (window === "weekend") {
        for (let k = range.start; k <= range.end; k = dates.addPacificDays(k, 1)) {
          assert.ok([0, 6].includes(dates.pacificWeekdayIndex(k)), `${k} is not a weekend day`);
        }
      }
    }),
    RUNS
  );
});

// ---------------------------------------------------------------------------
// Hero daypart
// ---------------------------------------------------------------------------

test("the daypart turns night → golden → day → golden → night once a Pacific day", () => {
  fc.assert(
    fc.property(fc.integer({ min: Date.UTC(2020, 0, 1) / DAY, max: Date.UTC(2049, 11, 1) / DAY }), (dayNum) => {
      const key = new Date(dayNum * DAY).toISOString().slice(0, 10);
      const midnight = oracleMidnight(key);
      const next = oracleMidnight(oracleAddDays(key, 1));
      const parts = [];
      for (let t = midnight; t < next; t += 5 * 60 * 1000) {
        const part = campusDaypart(new Date(t));
        if (parts.at(-1) !== part) parts.push(part);
        const elevation = solarElevation(new Date(t), 33.9737, -117.3281);
        assert.ok(elevation >= -90 && elevation <= 90);
      }
      assert.deepEqual(parts, ["night", "golden", "day", "golden", "night"], key);
    }),
    FEW
  );
});

// ---------------------------------------------------------------------------
// Scroll spy
// ---------------------------------------------------------------------------

const layoutArb = fc
  .record({
    heights: fc.array(fc.integer({ min: 40, max: 900 }), { minLength: 1, maxLength: 8 }),
    firstTop: fc.integer({ min: -6000, max: 900 }),
    viewportHeight: fc.integer({ min: 300, max: 1200 }),
  })
  .map(({ heights, firstTop, viewportHeight }) => {
    const dayKeys = heights.map((_, i) => `2026-05-${pad(i + 10)}`);
    const tops = [];
    let top = firstTop;
    for (const h of heights) {
      tops.push(top);
      top += h;
    }
    return {
      dayKeys,
      tops,
      bottoms: tops.map((t, i) => t + heights[i]),
      viewportHeight,
    };
  });

test("observed day: the day whose section holds the spy line, else the first day above the feed", () => {
  fc.assert(
    fc.property(layoutArb, ({ dayKeys, tops, bottoms, viewportHeight }) => {
      const observed = resolveObservedDayKey({
        dayKeys,
        headerTopByKey: new Map(dayKeys.map((k, i) => [k, tops[i]])),
        sectionBottomByKey: new Map(dayKeys.map((k, i) => [k, bottoms[i]])),
        viewportHeight,
      });
      assert.ok(dayKeys.includes(observed));
      if (tops[0] > SCROLL_SPY_OFFSET_PX) {
        assert.equal(observed, dayKeys[0]);
        return;
      }
      const holding = dayKeys.findIndex(
        (_, i) => tops[i] <= SCROLL_SPY_OFFSET_PX && bottoms[i] > SCROLL_SPY_OFFSET_PX
      );
      if (holding >= 0) assert.equal(observed, dayKeys[holding]);
    }),
    RUNS
  );
  assert.equal(
    resolveObservedDayKey({ dayKeys: [], headerTopByKey: new Map(), viewportHeight: 800 }),
    null
  );
});

test(
  "observed day: scrolled past the whole feed, the last day stays observed",
  () => {
    fc.assert(
      fc.property(layoutArb, ({ dayKeys, tops, bottoms, viewportHeight }) => {
        fc.pre(bottoms.at(-1) <= SCROLL_SPY_OFFSET_PX);
        const observed = resolveObservedDayKey({
          dayKeys,
          headerTopByKey: new Map(dayKeys.map((k, i) => [k, tops[i]])),
          sectionBottomByKey: new Map(dayKeys.map((k, i) => [k, bottoms[i]])),
          viewportHeight,
        });
        assert.equal(observed, dayKeys.at(-1));
      }),
      RUNS
    );
  }
);

// ---------------------------------------------------------------------------
// Feed order: merge, grouping, pagination (fbdfb1e, 00e31b1, bb563de, f029e33)
// ---------------------------------------------------------------------------

const idArb = fc.stringMatching(/^[a-c_1]{1,4}$/);
const feedEventArb = fc.record({
  id: idArb,
  // A coarse grid so ties on sortAt are common.
  sortAt: fc.integer({ min: 0, max: 6 }).map((h) => iso(Date.UTC(2026, 4, 25, 18 + h))),
});
const feedListArb = fc.uniqueArray(feedEventArb, { selector: (e) => e.id, maxLength: 20 });
const feedKey = (e) => `${e.sortAt}|${e.id}`;
const byFeedOrder = (a, b) =>
  Date.parse(a.sortAt) - Date.parse(b.sortAt) || a.id.localeCompare(b.id);

test("fbdfb1e: merging loaded pages keeps every event once, in feed order, current copy first", () => {
  fc.assert(
    fc.property(feedListArb, feedListArb, (current, incomingRaw) => {
      // Same id means the same event; the incoming copy is a different object.
      const sortAtById = new Map(current.map((e) => [e.id, e.sortAt]));
      const incoming = incomingRaw.map((e) => ({ ...e, sortAt: sortAtById.get(e.id) ?? e.sortAt }));
      const merged = mergeUniqueEventsInFeedOrder(current, incoming);
      const ids = merged.map((e) => e.id);
      assert.equal(new Set(ids).size, ids.length);
      assert.deepEqual(new Set(ids), new Set([...current, ...incoming].map((e) => e.id)));
      for (const event of current) assert.ok(merged.includes(event));
      for (let i = 1; i < merged.length; i += 1) assert.ok(byFeedOrder(merged[i - 1], merged[i]) < 0);
      // Idempotent, and the order does not depend on which side an event came from.
      assert.deepEqual(mergeUniqueEventsInFeedOrder(merged, incoming), merged);
      assert.deepEqual(
        mergeUniqueEventsInFeedOrder(incoming, current).map(feedKey),
        merged.map(feedKey)
      );
    }),
    RUNS
  );
});

test(
  "fbdfb1e: appending the next page never moves its events above ones already shown",
  () => {
    // Production orders ids with its ICU en-US collation, which localeCompare
    // reproduces (all 1,814 live ids in the same order on 2026-12-04; byte
    // order differed at 152). PGlite's C collation does not, so model prod.
    const byServerOrder = (a, b) =>
      Date.parse(a.sortAt) - Date.parse(b.sortAt) || a.id.localeCompare(b.id);
    fc.assert(
      fc.property(feedListArb, fc.integer({ min: 1, max: 5 }), (list, pageSize) => {
        const server = [...list].sort(byServerOrder);
        let shown = [];
        for (let from = 0; from < server.length; from += pageSize) {
          shown = mergeUniqueEventsInFeedOrder(shown, server.slice(from, from + pageSize));
          assert.deepEqual(shown.map((e) => e.id), server.slice(0, shown.length).map((e) => e.id));
        }
      }),
      RUNS
    );
  }
);

test("grouping a feed-ordered list by Pacific day keeps every event once with days ascending", () => {
  const eventArb = fc.record({
    id: fc.uuid(),
    startsAt: anyInstant.map(iso),
    kind: fc.constantFrom("student_event", "student_deadline"),
    dateOnly: fc.boolean(),
  }).map(({ id, startsAt, kind, dateOnly }) => {
    const start = dateOnly ? iso(oracleMidnight(dates.pacificDayKey(startsAt))) : startsAt;
    const end = dateOnly ? iso(oracleMidnight(oracleAddDays(dates.pacificDayKey(startsAt), 1))) : undefined;
    return { id, startsAt: start, endsAt: end, sortAt: oracleSortAt(kind, start, end) };
  });
  fc.assert(
    fc.property(fc.array(eventArb, { maxLength: 30 }), (events) => {
      const sorted = mergeUniqueEventsInFeedOrder([], events);
      const groups = groupByDay(sorted);
      const keys = [...groups.keys()];
      assert.deepEqual([...keys].sort(), keys);
      assert.deepEqual([...groups.values()].flat(), sorted);
      for (const [key, bucket] of groups) {
        for (const event of bucket) assert.equal(dates.pacificDayKey(event.startsAt), key);
      }
    }),
    RUNS
  );
});

test("5a056fb: a calendar jump hides More below only at the month's last loaded day", () => {
  const calArb = fc.uniqueArray(
    fc.record({ id: fc.stringMatching(/^e[0-9]{1,2}$/), day: fc.integer({ min: 0, max: 45 }), hour: fc.integer({ min: 0, max: 23 }) }),
    { selector: (e) => e.id, maxLength: 15 }
  );
  fc.assert(
    fc.property(calArb, fc.func(fc.boolean()), fc.integer({ min: 0, max: 45 }), (cal, loaded, jumpDay) => {
      const at = (day, hour) => iso(oracleMidnight(oracleAddDays("2026-10-20", day)) + hour * HOUR);
      const calendar = cal.map((e) => ({ id: e.id, startsAt: at(e.day, e.hour) }));
      const merged = calendar.filter((e) => loaded(e.id));
      const dayKey = oracleAddDays("2026-10-20", jumpDay);
      const result = calendarJumpEndsAtLoadedBoundary(merged, calendar, dayKey);
      const month = dayKey.slice(0, 7);
      const inMonth = calendar.filter((e) => dates.pacificDayKey(e.startsAt).slice(0, 7) === month);
      const onDay = inMonth.filter((e) => dates.pacificDayKey(e.startsAt) === dayKey);
      const lastDay = inMonth.map((e) => dates.pacificDayKey(e.startsAt)).sort().at(-1);
      // As documented: the month's last day with events, all of them loaded.
      const expected = dayKey === lastDay && onDay.every((e) => merged.includes(e));
      assert.equal(result, expected);
      // So it never hides the hint while a later event of the month is unloaded.
      if (result) {
        assert.ok(inMonth.every((e) => dates.pacificDayKey(e.startsAt) < dayKey || merged.includes(e)));
      }
    }),
    RUNS
  );
});

// A fake PostgREST over generated rows, for the real getEventsPage.
const NOW = Date.UTC(2026, 9, 14, 19, 30); // Wed Oct 14 2026, 12:30 PM PDT
const HANDLES = ["acm_ucr", "ucrcsa", "aacfucriverside", "aepi_ucr", "aspucr", "highlander_opps", "club_x"];
const CATEGORIES = ["hangout", "get_involved", "career", "academic", "sports", "arts", "volunteering", "other", "club"];
const KINDS = ["student_event", "student_deadline", "student_application", "fundraiser", "other"];
const WORDS = ["boba", "hack", "night", "fair", "Boba", "@acm"];

const rowArb = fc
  .record({
    hourOffset: fc.integer({ min: -60, max: 24 * 12 }).map((h) => h / 2),
    durationHalfHours: fc.option(fc.integer({ min: 0, max: 12 }), { nil: null }),
    dateOnlyDays: fc.option(fc.integer({ min: 1, max: 3 }), { nil: null }),
    kind: fc.constantFrom(...KINDS, "student_event", "student_deadline"),
    category: fc.constantFrom(...CATEGORIES),
    food: fc.boolean(),
    handle: fc.constantFrom(...HANDLES),
    coHosts: fc.subarray(HANDLES, { maxLength: 2 }),
    title: fc.subarray(WORDS, { minLength: 1, maxLength: 3 }).map((w) => w.join(" ")),
  })
  .map((r) => {
    let start = NOW + r.hourOffset * HOUR;
    let end = r.durationHalfHours === null ? null : start + r.durationHalfHours * HOUR / 2;
    if (r.dateOnlyDays) {
      const key = oracleWall(start).dayKey;
      start = oracleMidnight(key);
      end = oracleMidnight(oracleAddDays(key, r.dateOnlyDays));
    }
    const starts_at = iso(start);
    const ends_at = end === null ? null : iso(end);
    return {
      title: r.title, description: "", starts_at, ends_at,
      sort_at: oracleSortAt(r.kind, starts_at, ends_at), all_day: Boolean(r.dateOnlyDays),
      location: "HUB", host: r.handle.toUpperCase(), host_handle: r.handle,
      hosts: r.coHosts.map((h) => ({ host: h.toUpperCase(), host_handle: h })),
      category: r.category, content_kind: r.kind, tags: [], source: "instagram",
      has_free_food: r.food, rsvp_required: false, scraped_at: "2026-10-01T00:00:00Z",
    };
  });
const sourceArb = fc
  .uniqueArray(fc.stringMatching(/^ig_[a-c1_]{1,3}$/), { maxLength: 30 })
  .chain((ids) => fc.tuple(...ids.map(() => rowArb)).map((rows) => rows.map((row, i) => ({ id: ids[i], ...row }))));
const queryArb = fc.record({
  query: fc.constantFrom("", "", "", "boba", " Boba ", "@ACM", "ucrcsa", "zzz"),
  category: fc.constantFrom("all", "all", "hangout", "career", "volunteering"),
  dayWindow: fc.constantFrom("all", "all", "today", "week", "weekend"),
  freeFood: fc.boolean(),
  deadlines: fc.boolean(),
  hostGroup: fc.constantFrom("all", "all", "culture", "faith", "greek"),
});

function postgrestRows(source, url) {
  const p = url.searchParams;
  let rows = source;
  const cmp = (value, op, operand) =>
    op === "gte" ? value >= operand : op === "gt" ? value > operand : op === "lt" ? value < operand : value === operand;
  for (const [key, raw] of p) {
    if (["select", "order", "offset", "limit"].includes(key)) continue;
    if (key === "or") {
      const after = /^\(sort_at\.gt\."(.+)",and\(sort_at\.eq\."(.+)",id\.gt\."(.+)"\)\)$/.exec(raw);
      const active = /^\(ends_at\.gte\.(.+),and\(ends_at\.is\.null,starts_at\.gte\.(.+)\)\)$/.exec(raw);
      if (after) {
        const at = Date.parse(after[1]);
        rows = rows.filter((r) => Date.parse(r.sort_at) > at || (Date.parse(r.sort_at) === at && r.id > after[3]));
      } else if (active) {
        const now = Date.parse(active[1]);
        rows = rows.filter((r) => (r.ends_at !== null && Date.parse(r.ends_at) >= now) ||
          (r.ends_at === null && Date.parse(r.starts_at) >= now));
      } else throw new Error(`unexpected or=${raw}`);
      continue;
    }
    const [op, ...rest] = raw.split(".");
    const operand = rest.join(".");
    if (op === "in") {
      const values = operand.slice(1, -1).split(",");
      rows = rows.filter((r) => values.includes(String(r[key])));
    } else if (["starts_at", "ends_at", "sort_at"].includes(key)) {
      rows = rows.filter((r) => r[key] !== null && cmp(Date.parse(r[key]), op, Date.parse(operand)));
    } else if (op === "eq") {
      rows = rows.filter((r) => String(r[key]) === operand);
    } else throw new Error(`unexpected ${key}=${raw}`);
  }
  if (p.get("select") === "updated_at") return rows; // the calendar's version read
  // Every list read pages in feed order; only the head count has none.
  if (p.has("order") || p.get("select") !== "id") assert.equal(p.get("order"), "sort_at.asc,id.asc");
  rows = [...rows].sort((a, b) => Date.parse(a.sort_at) - Date.parse(b.sort_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const offset = Number(p.get("offset") ?? 0);
  rows = rows.slice(offset, offset + Number(p.get("limit") ?? 1000));
  const select = p.get("select");
  if (select !== "*") rows = rows.map((r) => Object.fromEntries(select.split(",").map((k) => [k, r[k]])));
  return rows;
}

function installPostgrest(t, getSource) {
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const rows = postgrestRows(getSource(), url);
    const head = (init.method ?? "GET") === "HEAD";
    const total = head ? rows.length : null;
    const body = head ? null : JSON.stringify(url.searchParams.get("select") === "updated_at" ? rows.slice(0, 1) : rows);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Range": total === null ? `0-${rows.length - 1}/*` : `*/${total}`,
      },
    });
  });
}

function expectedFeed(source, query, nowMs) {
  const active = source.filter((r) =>
    contentKind.PUBLIC_CONTENT_KINDS.includes(r.content_kind) &&
    Date.parse(r.ends_at ?? r.starts_at) >= nowMs);
  const events = active.map(eventRowToCampusEvent);
  const criteria = {
    ...query, todayKey: oracleWall(nowMs).dayKey, normalizedQuery: filters.normalizeEventQuery(query.query),
  };
  return filters.filterEventSource(events, criteria)
    .sort((a, b) => Date.parse(a.sortAt) - Date.parse(b.sortAt) || a.id.localeCompare(b.id, "en-US"))
    .map((e) => e.id);
}

test("fbdfb1e/bb563de: paging any filtered feed at any page size yields every visible event once, in order", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, queryArb, fc.integer({ min: -2, max: 70 }), async (rows, query, limit) => {
      source = rows;
      const pageSize = Math.max(1, Math.min(limit, 60));
      const seen = [];
      let after = null;
      for (let i = 0; i < 100; i += 1) {
        const page = await eventsData.getEventsPage({ ...query, limit, after });
        assert.ok(page.events.length <= pageSize);
        seen.push(...page.events.map((e) => e.id));
        if (!page.hasMore) break;
        assert.ok(page.events.length > 0, "a page with more after it is never empty");
        assert.notDeepEqual(page.cursor, after, "the cursor advances");
        after = page.cursor;
      }
      assert.deepEqual(seen, expectedFeed(rows, query, NOW));
    }),
    { numRuns: 300 }
  );
});

test("f029e33: the filter-count source is exactly the visible public events, and its counts match the list", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, queryArb, async (rows, query) => {
      source = rows;
      const countSource = await eventsData.getEventFilterCountSource();
      assert.deepEqual(countSource.map((e) => e.id), expectedFeed(rows, filters.DEFAULT_EVENT_FEED_QUERY, NOW));
      const criteria = { ...query, todayKey: oracleWall(NOW).dayKey };
      const shown = filters.filterEventSource(countSource, criteria).length;
      const counts = filters.countEventFacets(countSource, criteria);
      // The number beside each chosen filter is what the list shows.
      assert.equal(counts.categories.get(query.category), shown);
      // A group no event is in has no entry; the rail reads it as 0.
      assert.equal(counts.hostGroups.get(query.hostGroup) ?? 0, shown);
      if (query.freeFood) assert.equal(counts.freeFood, shown);
      if (query.deadlines) assert.equal(counts.deadlines, shown);
      // Every topic count is part of All; uncategorized events count only there.
      const topics = filters.CATEGORIES.filter((c) => c.value !== "all")
        .reduce((sum, c) => sum + counts.categories.get(c.value), 0);
      assert.ok(topics <= counts.categories.get("all"));
    }),
    { numRuns: 120 }
  );
});

test("bb563de: an event stays in the feed exactly until its end (its start without one)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, fc.integer({ min: -24 * 60, max: 24 * 60 * 5 }), async (rows, minutes) => {
      source = rows;
      const now = NOW + minutes * 60 * 1000;
      t.mock.timers.setTime(now);
      const page = await eventsData.getEventsPage({ limit: 60 });
      for (const event of page.events) {
        assert.ok(Date.parse(event.endsAt ?? event.startsAt) >= now, event.id);
      }
      const visible = new Set(page.events.map((e) => e.id));
      for (const row of rows.filter((r) => contentKind.PUBLIC_CONTENT_KINDS.includes(r.content_kind))) {
        if (Date.parse(row.ends_at ?? row.starts_at) >= now) assert.ok(visible.has(row.id), row.id);
      }
    }),
    { numRuns: 100 }
  );
});

test("EventFeedCursor: events ending mid-scroll never make the next page skip one still showing", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, queryArb, fc.integer({ min: 1, max: 6 }), fc.array(fc.integer({ min: 0, max: 6 * 60 }), { maxLength: 12 }),
      async (rows, query, limit, waits) => {
        source = rows;
        let now = NOW;
        t.mock.timers.setTime(now);
        const seen = new Set();
        let after = null;
        for (let i = 0; i < 100; i += 1) {
          const page = await eventsData.getEventsPage({ ...query, limit, after });
          for (const e of page.events) seen.add(e.id);
          if (!page.hasMore) break;
          after = page.cursor;
          now += (waits[i] ?? 0) * 60 * 1000;
          t.mock.timers.setTime(now);
        }
        // Whatever is still showing at the end was shown on some page. (The
        // day window stays anchored to the day the scroll started.)
        if (oracleWall(now).dayKey !== oracleWall(NOW).dayKey && query.dayWindow !== "all") return;
        for (const id of expectedFeed(rows, query, now)) assert.ok(seen.has(id), `skipped ${id}`);
      }),
    { numRuns: 200 }
  );
});

test("cb13993: the calendar grid holds exactly the public events whose Pacific start day is in range", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, fc.integer({ min: -1, max: 1 }), async (rows, monthShift) => {
      source = rows;
      const monthKey = dates.addPacificMonths("2026-10-01", monthShift);
      const { start, end } = dates.pacificCalendarGridRange(monthKey);
      const events = await eventsData.getCalendarEvents({ startDayKey: start, endDayKey: end });
      const expected = rows
        .filter((r) => contentKind.PUBLIC_CONTENT_KINDS.includes(r.content_kind))
        .filter((r) => { const k = oracleWall(Date.parse(r.starts_at)).dayKey; return k >= start && k <= end; })
        .sort((a, b) => Date.parse(a.sort_at) - Date.parse(b.sort_at) || (a.id < b.id ? -1 : 1))
        .map((r) => r.id);
      assert.deepEqual(events.map((e) => e.id), expected);
    }),
    { numRuns: 150 }
  );
});

test("the home page's this-week count is the number of events the Week filter lists", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  let source = [];
  installPostgrest(t, () => source);
  await fc.assert(
    fc.asyncProperty(sourceArb, fc.integer({ min: -3 * 24, max: 7 * 24 }), async (rows, hours) => {
      source = rows;
      const now = NOW + hours * HOUR;
      t.mock.timers.setTime(now);
      const count = await eventsData.getEventsUpcomingThisWeek();
      const week = await eventsData.getEventsPage({ dayWindow: "week", limit: 60 });
      assert.equal(count, week.events.length);
      assert.equal(count, expectedFeed(rows, { ...filters.DEFAULT_EVENT_FEED_QUERY, dayWindow: "week" }, now).length);
    }),
    { numRuns: 150 }
  );
});

// ---------------------------------------------------------------------------
// Feed restore (7281220, 85f5a8d, c512ecc, ffd9b40)
// ---------------------------------------------------------------------------

function serverOver(list, { stuckAfter = Infinity } = {}) {
  let calls = 0;
  const fetchPage = async (after, limit) => {
    calls += 1;
    if (calls > stuckAfter) return { events: [], hasMore: true, cursor: after };
    const from = after
      ? list.findIndex((e) => Date.parse(e.sortAt) > Date.parse(after.sortAt) ||
          (e.sortAt === after.sortAt && e.id.localeCompare(after.id) > 0))
      : 0;
    const start = from < 0 ? list.length : from;
    const page = list.slice(start, start + (limit ?? 3));
    const last = page.at(-1);
    return {
      events: page,
      hasMore: start + page.length < list.length,
      cursor: last ? { sortAt: last.sortAt, id: last.id } : after,
    };
  };
  return { fetchPage, calls: () => calls };
}

const restoreCaseArb = feedListArb
  .map((list) => mergeUniqueEventsInFeedOrder([], list))
  .chain((list) =>
    fc.record({
      list: fc.constant(list),
      loaded: fc.integer({ min: 0, max: list.length }),
      target: list.length ? fc.oneof(fc.constantFrom(...list.map((e) => e.id)), fc.constant("gone")) : fc.constant("gone"),
      loadedCount: fc.option(fc.integer({ min: 0, max: 25 }), { nil: undefined }),
    })
  );

test("7281220: restoring to a card loads exactly the feed's prefix through the card, or all of it", async () => {
  await fc.assert(
    fc.asyncProperty(restoreCaseArb, async ({ list, loaded, target, loadedCount }) => {
      const current = list.slice(0, loaded);
      const last = current.at(-1);
      const next = last ? { sortAt: last.sortAt, id: last.id } : null;
      const { fetchPage } = serverOver(list);
      const result = await restoreEventsUntilTarget(
        current, next, loaded < list.length, { eventId: target, loadedCount }, filters.DEFAULT_EVENT_FEED_QUERY, fetchPage
      );
      const ids = result.current.map((e) => e.id);
      // A prefix of the feed: in order, nothing skipped, nothing twice.
      assert.deepEqual(ids, list.slice(0, ids.length).map((e) => e.id));
      assert.ok(ids.length >= loaded);
      assert.equal(result.more, ids.length < list.length);
      if (list.some((e) => e.id === target)) assert.ok(ids.includes(target));
      else assert.equal(ids.length, list.length);
      if (loadedCount !== undefined) assert.ok(ids.length >= Math.min(loadedCount, list.length));
      // The cursor is the last loaded event, so the next page continues the list.
      if (ids.length) assert.equal(result.next?.id, ids.at(-1));
    }),
    RUNS
  );
});

test("85f5a8d: restoring stops when the server stops advancing", async () => {
  await fc.assert(
    fc.asyncProperty(restoreCaseArb, fc.integer({ min: 0, max: 3 }), async ({ list, loaded, loadedCount }, stuckAfter) => {
      const current = list.slice(0, loaded);
      const last = current.at(-1);
      const server = serverOver(list, { stuckAfter });
      const result = await restoreEventsUntilTarget(
        current, last ? { sortAt: last.sortAt, id: last.id } : null, true,
        { eventId: "gone", loadedCount }, filters.DEFAULT_EVENT_FEED_QUERY, server.fetchPage
      );
      assert.ok(server.calls() <= stuckAfter + 1 + 1);
      assert.ok(result.current.length >= current.length);
    }),
    RUNS
  );
});

const cursorArb = fc.option(fc.record({ sortAt: fc.constant("2026-05-25T18:00:00.000Z"), id: idArb }), { nil: null });
const snapshotArb = fc.record({
  path: fc.constant("/events"),
  eventId: fc.option(fc.constantFrom("a", "b"), { nil: undefined }),
  eventTop: fc.option(fc.integer({ min: 0, max: 900 }), { nil: undefined }),
  loadedCount: fc.integer({ min: 0, max: 50 }),
  events: fc.array(fc.record({ id: idArb, sortAt: fc.constant("2026-05-25T18:00:00.000Z") }), { maxLength: 3 }),
  hasMore: fc.boolean(),
  cursor: cursorArb,
  category: fc.constant("all"), query: fc.constant(""), dayWindow: fc.constant("all"),
  freeFood: fc.boolean(), deadlines: fc.boolean(), hostGroup: fc.constant("all"),
});
const returnScrollArb = fc.record({
  path: fc.constant("/events"), scrollY: fc.integer({ min: 0, max: 5000 }), detailPath: fc.constant("/events/x"),
  eventId: fc.option(fc.constantFrom("a", "b"), { nil: undefined }),
  eventTop: fc.option(fc.integer({ min: 0, max: 900 }), { nil: undefined }),
  loadedCount: fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
});

test("7281220: a card restore takes its events, cursor and hasMore from one list", () => {
  fc.assert(
    fc.property(
      fc.option(snapshotArb, { nil: null }), fc.option(returnScrollArb, { nil: null }),
      fc.array(fc.record({ id: idArb, sortAt: fc.constant("2026-05-25T18:00:00.000Z") }), { maxLength: 3 }),
      fc.boolean(), cursorArb,
      (snapshot, returnScroll, currentEvents, currentHasMore, currentCursor) => {
        const intent = deriveRestoreIntent(snapshot, returnScroll, currentEvents, currentHasMore, currentCursor);
        const target = snapshot?.eventId ?? returnScroll?.eventId;
        if (target) {
          assert.equal(intent.kind, "card");
          assert.equal(intent.eventId, target);
          const from = snapshot ?? { events: currentEvents, hasMore: currentHasMore, cursor: currentCursor };
          assert.equal(intent.events, from.events);
          assert.equal(intent.hasMore, from.hasMore);
          assert.equal(intent.cursor, from.cursor);
        } else if (returnScroll) {
          assert.deepEqual(intent, { kind: "scrollY", scrollY: returnScroll.scrollY });
        } else {
          assert.deepEqual(intent, { kind: "none" });
        }
      }
    ),
    RUNS
  );
});

function installBrowser(pathname = "/events", search = "") {
  const store = new Map();
  const previous = globalThis.window;
  globalThis.window = {
    location: { pathname, search },
    scrollY: 0,
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
  return { store, restore: () => { globalThis.window = previous; } };
}

test("85f5a8d: a saved feed snapshot reads back as saved for ten minutes, then never", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const env = installBrowser();
  try {
    fc.assert(
      fc.property(snapshotArb, fc.integer({ min: 0, max: 20 * 60 * 1000 }), fc.boolean(), (input, elapsed, fromStorage) => {
        t.mock.timers.setTime(NOW);
        const { eventId: _eventId, eventTop: _eventTop, ...snapshot } = input;
        feedSession.saveEventFeedSnapshot({ ...snapshot, scrollY: 10 });
        if (fromStorage) {
          // A reload: only sessionStorage survives.
          const raw = env.store.get("highlanderhub.eventFeed");
          env.store.clear();
          globalThis.window.location.pathname = "/elsewhere";
          feedSession.getSavedEventFeedSnapshot(); // drops nothing on another path
          globalThis.window.location.pathname = "/events";
          env.store.set("highlanderhub.eventFeed", raw);
        }
        t.mock.timers.setTime(NOW + elapsed);
        const saved = feedSession.getSavedEventFeedSnapshot();
        if (elapsed > 10 * 60 * 1000) {
          assert.equal(saved, null);
        } else {
          assert.ok(saved);
          const { savedAt, ...rest } = saved;
          assert.equal(savedAt, NOW);
          assert.deepEqual(rest, { ...snapshot, scrollY: 10 });
        }
      }),
      RUNS
    );
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// URL filter state (bfdfdff, fbdfb1e)
// ---------------------------------------------------------------------------

const feedQueryArb = fc.record({
  query: fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom("  boba ", "@acm", "a&b=c", "100%", "+")),
  category: fc.constantFrom(...filters.CATEGORIES.map((c) => c.value)),
  dayWindow: fc.constantFrom("all", "today", "week", "weekend"),
  freeFood: fc.boolean(),
  deadlines: fc.boolean(),
  hostGroup: fc.constantFrom("all", ...hostGroups.HOST_GROUPS.map((g) => g.value)),
});

test("bfdfdff: every filter survives the URL: read(serialize(q)) is q with its query trimmed", () => {
  fc.assert(
    fc.property(feedQueryArb, (query) => {
      const href = filters.eventsFeedHref(query);
      const params = new URLSearchParams(href.split("?")[1] ?? "");
      const read = filters.readEventFeedQuery((key) => params.get(key));
      assert.deepEqual(read, { ...query, query: query.query.trim() });
      assert.ok(filters.eventFeedQueriesEqual(read, query));
      assert.equal(filters.eventFeedSearchParams(read).toString(), params.toString());
    }),
    { numRuns: 400 }
  );
});

test("any URL reads to a valid filter set, and re-reading its canonical URL changes nothing", () => {
  const paramArb = fc.dictionary(
    fc.constantFrom("cat", "q", "when", "food", "deadlines", "host", "x"),
    fc.oneof(fc.string({ maxLength: 8 }), fc.constantFrom("1", "free_food", "social", "club", "week", "culture", "other", "__proto__", "toString")),
  );
  fc.assert(
    fc.property(paramArb, (dict) => {
      const read = filters.readEventFeedQuery((key) => (Object.hasOwn(dict, key) ? dict[key] : null));
      assert.ok(filters.CATEGORIES.some((c) => c.value === read.category));
      assert.ok(["all", "today", "week", "weekend"].includes(read.dayWindow));
      assert.equal(hostGroups.coerceHostGroupParam(read.hostGroup), read.hostGroup);
      const params = filters.eventFeedSearchParams(read);
      const again = filters.readEventFeedQuery((key) => params.get(key));
      assert.ok(filters.eventFeedQueriesEqual(again, read));
    }),
    { numRuns: 400 }
  );
});

// ---------------------------------------------------------------------------
// Hosts (event-multiple-hosts, host anonymization)
// ---------------------------------------------------------------------------

const handleArb = fc.oneof(
  fc.constantFrom(...HANDLES, "@Highlander_Opps", " HIGHLANDER_OPPS ", "@ACM_UCR", ""),
  fc.stringMatching(/^[a-z_]{1,6}$/)
);
const hostEntryArb = fc.record({
  host: fc.oneof(fc.constantFrom("", "ACM", "Secret Opps", "acm"), fc.stringMatching(/^[A-Za-z ]{0,6}$/)),
  host_handle: fc.option(handleArb, { nil: null }),
});
const hostRowArb = fc.tuple(hostEntryArb, fc.array(hostEntryArb.map((h) => ({ ...h, host_handle: h.host_handle ?? "" })), { maxLength: 4 }))
  .map(([primary, hosts]) => ({ ...primary, hosts }));
const normHandle = (h) => (h ?? "").trim().replace(/^@/, "").toLowerCase();

test("event-multiple-hosts: public hosts are unique, never anonymized, and stable when re-derived", () => {
  fc.assert(
    fc.property(hostRowArb, (row) => {
      const hosts = publicEventHosts(row);
      const keys = hosts.map((h) => normHandle(h.hostHandle) || h.host.trim().toLowerCase());
      assert.equal(new Set(keys).size, keys.length);
      for (const [i, h] of hosts.entries()) {
        assert.ok(keys[i], "no nameless host");
        assert.ok(!isAnonymizedHostHandle(h.hostHandle));
      }
      // No host or handle of an anonymized entry is shown.
      const shown = JSON.stringify(hosts);
      for (const entry of [row, ...row.hosts]) {
        if (isAnonymizedHostHandle(entry.host_handle) && entry.host) {
          const elsewhere = [row, ...row.hosts].some((e) => !isAnonymizedHostHandle(e.host_handle) && e.host === entry.host);
          if (!elsewhere) assert.ok(!hosts.some((h) => h.host === entry.host), shown);
        }
      }
      // Each shown host is the first entry of its key, in row order.
      const [first, ...rest] = hosts.map((h) => ({ host: h.host, host_handle: h.hostHandle ?? null }));
      if (first) {
        assert.deepEqual(publicEventHosts({ ...first, hosts: rest.map((h) => ({ ...h, host_handle: h.host_handle ?? "" })) }), hosts);
      }
      const event = eventRowToCampusEvent({
        id: "x", title: "", description: "", starts_at: iso(NOW), ends_at: null, sort_at: iso(NOW),
        location: "", category: "other", content_kind: "student_event", tags: [], source: "instagram",
        has_free_food: false, rsvp_required: false, scraped_at: iso(NOW), ...row,
      });
      assert.deepEqual(event.hosts, hosts);
      assert.equal(event.hostHandle, hosts[0]?.hostHandle);
      assert.equal(event.host, hosts.map((h) => h.host || h.hostHandle).join(" & "));
    }),
    { numRuns: 400 }
  );
});

test("joinHostNames lists every name once with & before the last", () => {
  fc.assert(
    fc.property(fc.array(fc.stringMatching(/^[A-Za-z]{1,6}$/), { maxLength: 6 }), (names) => {
      const joined = joinHostNames(names);
      if (names.length === 0) return assert.equal(joined, "");
      if (names.length === 1) return assert.equal(joined, names[0]);
      const [head, last] = joined.split(" & ");
      assert.equal(last, names.at(-1));
      assert.deepEqual(head.split(", "), names.slice(0, -1));
    }),
    RUNS
  );
  fc.assert(
    fc.property(fc.array(fc.record({ host: fc.stringMatching(/^[A-Z][a-z]{0,5}$/), hostHandle: fc.option(fc.constantFrom("@ACM_ucr", " Csa ", ""), { nil: undefined }) }), { maxLength: 4 }), (hosts) => {
      const handles = hostHandlesByline(hosts);
      assert.equal(handles, joinHostNames(hosts.map((h) => normHandle(h.hostHandle) || h.host)));
      assert.equal(hostNamesByline(hosts), joinHostNames(hosts.map((h) => h.host || h.hostHandle || "")));
    }),
    RUNS
  );
});

test("Hosted by: a listing is in a group iff one of its hosts is, whatever the handle's case, @ or order", () => {
  const groupHandles = { culture: ["ucrcsa", "aspucr"], faith: ["aacfucriverside"], greek: ["aepi_ucr", "fsicucr"], campus: ["ucrcareercenter"] };
  const knownArb = fc.constantFrom(...Object.values(groupHandles).flat(), "acm_ucr", "nobody_here");
  const dress = fc.tuple(knownArb, fc.constantFrom("", "@"), fc.boolean(), fc.constantFrom("", " "))
    .map(([h, at, upper, space]) => `${space}${at}${upper ? h.toUpperCase() : h}${space}`);
  fc.assert(
    fc.property(fc.array(dress, { minLength: 1, maxLength: 4 }), fc.constantFrom("all", "culture", "faith", "greek", "campus"), (handles, group) => {
      const event = { hostHandle: handles[0], hosts: handles.map((h) => ({ host: "", hostHandle: h })) };
      const expected = group === "all" || handles.some((h) => (groupHandles[group] ?? []).includes(normHandle(h)));
      assert.equal(hostGroups.matchesHostGroup(event, group), expected);
      const reversed = { ...event, hosts: [...event.hosts].reverse() };
      assert.equal(hostGroups.matchesHostGroup(reversed, group), expected);
    }),
    RUNS
  );
});

test("duplicate-merge: merged co-hosts keep the kept listing's first, add each new handle once, never an anonymized one", () => {
  const listing = (id, row) => ({
    id, title: "T", description: "", starts_at: "2026-11-06T18:00:00+00:00", ends_at: null, all_day: false,
    location: "HUB", category: "other", content_kind: "student_event", tags: [], source: "instagram",
    source_url: null, image_url: null, has_free_food: false, rsvp_required: false, rsvp_url: null,
    scraped_at: "2026-09-25T00:00:00+00:00", is_locked: false, ...row,
    hosts: row.hosts.filter((h) => h.host_handle),
  });
  fc.assert(
    fc.property(hostRowArb, hostRowArb, (a, b) => {
      const kept = listing("kept", a);
      const removed = listing("removed", b);
      const { changes } = duplicateMergeChanges(kept, removed);
      if (!changes.hosts) return;
      const handles = changes.hosts.map((h) => h.host_handle);
      assert.equal(new Set(handles).size, handles.length);
      for (const h of handles) assert.ok(h && !isAnonymizedHostHandle(h) && h === normHandle(h));
      const keptHandles = [...new Set([kept, ...kept.hosts].map((e) => normHandle(e.host_handle))
        .filter((h) => h && !isAnonymizedHostHandle(h)))];
      assert.deepEqual(handles.slice(0, keptHandles.length), keptHandles);
      // Merging the same partner again adds nothing new.
      const again = duplicateMergeChanges({ ...kept, hosts: changes.hosts }, removed).changes.hosts;
      assert.equal(again, undefined);
    }),
    RUNS
  );
});

// ---------------------------------------------------------------------------
// Rows, validation and URLs
// ---------------------------------------------------------------------------

test("validation accepts the times map-event-row produces, as the edit form shows them", () => {
  fc.assert(
    fc.property(anyInstant, fc.option(fc.integer({ min: 0, max: 3 * 24 * 60 }), { nil: null }), (startMs, minutes) => {
      const row = {
        id: "x", title: "t", description: "", starts_at: iso(startMs),
        ends_at: minutes === null ? null : iso(startMs + minutes * 60 * 1000),
        sort_at: iso(startMs), location: "", host: "Club", host_handle: "club", hosts: [],
        category: "hangout", content_kind: "student_event", tags: [], source: "instagram",
        has_free_food: false, rsvp_required: false, scraped_at: iso(startMs),
      };
      const event = eventRowToCampusEvent(row);
      const result = validateEventTimes(
        dates.formatPacificDateTimeInput(event.startsAt),
        dates.formatPacificDateTimeInput(event.endsAt)
      );
      // Only an end in the repeated fall-back hour can read as before its start.
      const nearChangeover = (ms) => pacificOffsetHours(ms - HOUR) !== pacificOffsetHours(ms + HOUR);
      if (result.error) {
        assert.equal(result.field, "ends_at");
        assert.ok(nearChangeover(startMs) || nearChangeover(Date.parse(row.ends_at)), JSON.stringify(result));
        return;
      }
      assert.equal(dates.formatPacificDateTimeInput(result.startsAt), dates.formatPacificDateTimeInput(row.starts_at));
      assert.equal(result.endsAt === null, row.ends_at === null);
    }),
    { numRuns: 400 }
  );
});

test("an end before its start is always rejected, an end at or after it never", () => {
  fc.assert(
    fc.property(instantArb, fc.integer({ min: -3000, max: 3000 }), (startMs, minutes) => {
      const start = Math.floor(startMs / 60000) * 60000;
      const end = start + minutes * 60000;
      fc.pre(pacificOffsetHours(start) === pacificOffsetHours(start - HOUR) &&
        pacificOffsetHours(end) === pacificOffsetHours(end - HOUR) &&
        pacificOffsetHours(start) === pacificOffsetHours(start + HOUR) &&
        pacificOffsetHours(end) === pacificOffsetHours(end + HOUR));
      const result = validateEventTimes(dates.formatPacificDateTimeInput(iso(start)), dates.formatPacificDateTimeInput(iso(end)));
      assert.equal(result.error !== null, minutes < 0);
      if (minutes >= 0) assert.equal(result.endsAt, iso(end));
    }),
    RUNS
  );
});

test("normalizeHttpUrl yields only http(s) URLs and is idempotent", () => {
  fc.assert(
    fc.property(fc.oneof(fc.webUrl(), fc.string(), fc.constantFrom("javascript:alert(1)", " https://x.y/ ", "HTTPS://A.B", "ftp://a.b", "data:text/html,x")), (value) => {
      const url = normalizeHttpUrl(value);
      if (url === null) return;
      assert.ok(["http:", "https:"].includes(new URL(url).protocol));
      assert.equal(normalizeHttpUrl(url), url);
    }),
    { numRuns: 400 }
  );
});

test("shareCalendarEvents hands the client the same data, sharing only exact matches", () => {
  const base = { title: "T", description: "", startsAt: iso(NOW), sortAt: iso(NOW), location: "HUB", host: "A", category: "hangout", contentKind: "student_event", tags: [], hasFreeFood: false };
  const entryArb = fc.record({
    id: fc.constantFrom("a", "b", "c", "d"),
    title: fc.constantFrom("T", "U"),
    hostHandle: fc.option(fc.constantFrom("x", "y"), { nil: undefined }),
    hasFreeFood: fc.boolean(),
  }).map((e) => ({ ...base, ...e }));
  fc.assert(
    fc.property(fc.array(entryArb, { maxLength: 6 }), fc.uniqueArray(entryArb, { selector: (e) => e.id, maxLength: 4 }), (countSource, calendar) => {
      const calendarEvents = calendar.map((e) => ({ ...e, endsAt: iso(NOW + HOUR), source: "instagram", rsvpRequired: false, scrapedAt: iso(NOW) }));
      const shared = shareCalendarEvents(calendarEvents, countSource);
      assert.equal(shared.length, countSource.length);
      for (const [i, entry] of countSource.entries()) {
        const out = shared[i];
        assert.ok(out === entry || calendarEvents.includes(out));
        assert.equal(out.id, entry.id);
        // Every field the count entry had reads the same.
        assert.deepEqual(JSON.parse(JSON.stringify(Object.fromEntries(Object.keys(entry).map((k) => [k, out[k]])))), JSON.parse(JSON.stringify(entry)));
      }
    }),
    RUNS
  );
});

test("95d581d: online is a platform with no walk-in venue left over; case, filler and links don't change it", () => {
  const platform = fc.constantFrom("Zoom", "Google Meet", "Discord", "Microsoft Teams", "Online", "Virtual", "Livestream", "YouTube Live", "IG Live");
  const filler = fc.constantFrom("via", "link in bio", "TBA", "meeting ID 123 456", "passcode 99", "or");
  const link = fc.constantFrom("https://ucr.zoom.us/j/123", "discord.gg/abc", "youtube.com/live");
  const venue = fc.constantFrom("HUB 302", "CE-CERT Room 105", "Bell Tower", "Student Rec Center", "Pierce Hall");
  fc.assert(
    fc.property(platform, fc.array(fc.oneof(filler, link), { maxLength: 3 }), fc.option(venue, { nil: null }), fc.boolean(), (p, extra, v, upper) => {
      let text = [p, ...extra].join(" ");
      if (v) text = `${v} & ${text}`;
      if (upper) text = text.toUpperCase();
      assert.equal(isOnlineLocation(text), v === null, text);
    }),
    { numRuns: 400 }
  );
  fc.assert(
    fc.property(fc.string({ maxLength: 20 }), (s) => {
      assert.equal(isOnlineLocation(s), isOnlineLocation(s.toUpperCase()));
    }),
    RUNS
  );
});

test("content kinds: coercion always yields a known kind and every public kind is known", () => {
  fc.assert(
    fc.property(fc.oneof(fc.constantFrom(...KINDS), fc.string(), fc.anything()), (value) => {
      const kind = contentKind.coerceContentKind(value);
      assert.ok(contentKind.isContentKind(kind));
      assert.equal(contentKind.coerceContentKind(kind), kind);
      if (contentKind.isPublicContentKind(value)) assert.ok(contentKind.isContentKind(value));
      if (contentKind.isDeadlineKind(value)) assert.ok(contentKind.isPublicContentKind(value));
    }),
    RUNS
  );
});

test("flyer hosts: the client's optimizable check agrees with next/image remotePatterns", () => {
  const supabaseHost = new URL(supabaseOrigin).hostname;
  const urlArb = fc.record({
    scheme: fc.constantFrom("https", "http"),
    host: fc.constantFrom("cdninstagram.com", "a.cdninstagram.com", "x.y.cdninstagram.com", "evilcdninstagram.com",
      "cdninstagram.com.evil.com", supabaseHost, `x.${supabaseHost}`, "SCONTENT.CDNINSTAGRAM.COM"),
    port: fc.constantFrom("", ":443", ":8443"),
    path: fc.constantFrom("/", "/storage/v1/object/public/event-flyers/", "/storage/v1/object/public/event-flyers/a/b.jpg",
      "/storage/v1/object/public/event-flyers/../submission-flyers/x.jpg", "/storage/v1/object/public/event-flyers/.hidden.jpg",
      "/storage/v1/object/public/event-flyers%2F..%2Fx.jpg", "/storage/v1/object/public/submission-flyers/x.jpg", "/v/t51/flyer.jpg"),
    query: fc.constantFrom("", "?a=1"),
  });
  fc.assert(
    fc.property(urlArb, ({ scheme, host, port, path, query }) => {
      const url = `${scheme}://${host}${port}${path}${query}`;
      assert.equal(isOptimizableFlyerHost(url), optimizerAllows(url), url);
    }),
    { numRuns: 300 }
  );
});

test("b3766eb: the rate-limit key is the client's IP or the shared unknown bucket", () => {
  const ipArb = fc.oneof(fc.ipV4(), fc.ipV6());
  const junkArb = fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom("unknown", "999.1.1.1", "1.2.3.4:80", "[::1]"));
  fc.assert(
    fc.property(fc.option(fc.oneof(ipArb, junkArb), { nil: null }), fc.option(fc.oneof(ipArb, junkArb), { nil: null }), fc.array(ipArb, { maxLength: 2 }), (first, real, rest) => {
      const headers = new Headers();
      const forwarded = first === null ? null : [first, ...rest].join(", ");
      try {
        if (forwarded !== null) headers.set("x-forwarded-for", forwarded);
        if (real !== null) headers.set("x-real-ip", real);
      } catch {
        return; // not a header value
      }
      const ip = clientIp(headers);
      assert.ok(ip === "unknown" || isIP(ip));
      const firstSeen = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
      if (firstSeen && isIP(firstSeen)) assert.equal(ip, firstSeen);
      else if (headers.get("x-real-ip")?.trim() && isIP(headers.get("x-real-ip").trim())) assert.equal(ip, headers.get("x-real-ip").trim());
      else assert.equal(ip, "unknown");
    }),
    { numRuns: 400 }
  );
});

test("cn: later Tailwind classes win a conflict and merging is idempotent", () => {
  const cls = fc.constantFrom("p-2", "p-4", "px-3", "text-sm", "text-lg", "font-bold", "m-1", "mt-2", "hidden", "block", "bg-red-500", "bg-blue-500");
  fc.assert(
    fc.property(fc.array(cls, { maxLength: 6 }), fc.array(cls, { maxLength: 6 }), (a, b) => {
      const merged = cn(...a, ...b);
      assert.equal(cn(merged), merged);
      assert.equal(cn(a.join(" "), b.join(" ")), merged);
      if (b.length) assert.ok(merged.split(" ").includes(b.at(-1)));
    }),
    RUNS
  );
});
