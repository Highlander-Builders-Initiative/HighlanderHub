import { cache } from "react";
import { unstable_cache } from "next/cache";
import type { CampusEvent } from "@/types/event";
import type { EventFeedCursor, EventFilterCountSource } from "@/types/events-feed";
import {
  PUBLIC_EVENT_COLUMNS,
  eventRowToCampusEvent,
  type PublicEventRow,
} from "@/lib/events/map-event-row";
import { supabase } from "@/lib/supabase";
import {
  addPacificDays,
  pacificDayKey,
  pacificTodayKey,
  parsePacificDateTimeInput,
} from "@/lib/dates";
import {
  coerceCategoryParam,
  coerceDayWindowParam,
  filterEventSource,
  normalizeEventQuery,
  type CategoryValue,
  type DayWindow,
  type EventFeedFacets,
} from "@/components/events/events-filters";
import { coerceHostGroupParam } from "@/lib/host-groups";
import { PUBLIC_CONTENT_KINDS } from "@/lib/events/content-kind";
import { compareFeedOrder } from "@/lib/events/feed-order";
import {
  E2E_FIXTURE_EVENTS,
  E2E_PUBLIC_FIXTURE_EVENTS,
  e2eFixturesEnabled,
} from "./fixtures";

const DB_RETRY_ATTEMPTS = 2;
export const EVENTS_PAGE_SIZE = 24;
const EVENTS_READ_BATCH_SIZE = 500;
const EVENTS_SITEMAP_LIMIT = 500;
const PUBLIC_EVENT_SELECT = PUBLIC_EVENT_COLUMNS.join(",");

// Cross-request caching for the public read path. The Supabase client is
// hardwired to `cache: "no-store"` (see lib/supabase.ts), so route-level
// `revalidate` alone can't cache these reads; they're wrapped in the Data
// Cache below instead. Admin mutations call `updateTag(EVENTS_CACHE_TAG)`
// to bust every entry; otherwise the stale window is EVENTS_CACHE_TTL_SECONDS.
export const EVENTS_CACHE_TAG = "events";
const EVENTS_CACHE_TTL_SECONDS = 300;
const eventsCacheOptions = {
  revalidate: EVENTS_CACHE_TTL_SECONDS,
  tags: [EVENTS_CACHE_TAG],
};
// The upcoming list and the month grid are the large public reads, and
// Supabase meters what it sends (5 GB a month on the Free plan). The rows
// change only when the pipeline or an admin writes, so they are cached under
// their version (getCalendarVersionUncached) and read again when that
// changes; an admin write also busts the tag. Eight hours, the pipeline's
// cadence, bounds a write the version cannot see.
const CALENDAR_ROWS_TTL_SECONDS = 28800;
const calendarRowsCacheOptions = {
  revalidate: CALENDAR_ROWS_TTL_SECONDS,
  tags: [EVENTS_CACHE_TAG],
};

type EventsPageOptions = Partial<EventFeedFacets> & {
  limit?: number;
  /** The last event already loaded; the page starts after it. */
  after?: EventFeedCursor | null;
  query?: string;
  category?: CategoryValue;
  dayWindow?: DayWindow;
  /** The day the day windows count from. The listings are always today's. */
  todayKey?: string;
};

type CalendarEventsOptions = {
  startDayKey: string;
  endDayKey: string;
};

export type EventsPageResult = {
  events: CampusEvent[];
  hasMore: boolean;
  /** Pass as `after` for the next page. */
  cursor: EventFeedCursor | null;
};

export type EventSitemapEntry = {
  id: string;
  lastModified: string;
};

/** The fields the filter rail counts with; the client gets nothing more. */
function toEventFilterCountSource(event: CampusEvent): EventFilterCountSource {
  return {
    id: event.id,
    title: event.title,
    description: event.description,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    sortAt: event.sortAt,
    location: event.location,
    host: event.host,
    hostHandle: event.hostHandle,
    hosts: event.hosts,
    category: event.category,
    contentKind: event.contentKind,
    tags: event.tags,
    hasFreeFood: event.hasFreeFood,
  };
}

function describeSupabaseError(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = error.message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return "Unknown Supabase error";
}

function hasEventPageFilters({
  query,
  category = "all",
  dayWindow = "all",
  freeFood = false,
  deadlines = false,
  hostGroup = "all",
}: EventsPageOptions): boolean {
  return (
    normalizeEventQuery(query).length > 0 ||
    coerceCategoryParam(category) !== "all" ||
    coerceDayWindowParam(dayWindow) !== "all" ||
    freeFood ||
    deadlines ||
    coerceHostGroupParam(hostGroup) !== "all"
  );
}

function toCursor(
  event: EventFeedCursor | undefined,
  fallback: EventFeedCursor | null
): EventFeedCursor | null {
  return event ? { sortAt: event.sortAt, id: event.id } : fallback;
}

/**
 * Index of the first event strictly after `after` in a list in feed order,
 * as `(sort_at, id) > cursor` in SQL: a cursor whose own row has ended or
 * moved still resumes after its place, never before it.
 */
function indexAfter(
  events: EventFeedCursor[],
  after: EventFeedCursor | null
): number {
  if (!after) return 0;
  const index = events.findIndex((event) => compareFeedOrder(event, after) > 0);
  return index < 0 ? events.length : index;
}

export function paginateEvents(
  events: CampusEvent[],
  pageSize: number,
  after: EventFeedCursor | null
): EventsPageResult {
  const from = indexAfter(events, after);
  const pageEvents = events.slice(from, from + pageSize);
  return {
    events: pageEvents,
    hasMore: events.length > from + pageSize,
    cursor: toCursor(pageEvents.at(-1), after),
  };
}

// Quoted, so an id's dots or a timestamp's colons stay part of the value.
const postgrestValue = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;

function afterCursorFilter({ sortAt, id }: EventFeedCursor): string {
  const at = postgrestValue(sortAt);
  return `sort_at.gt.${at},and(sort_at.eq.${at},id.gt.${postgrestValue(id)})`;
}

export function activeEventFilter(nowIso: string): string {
  return `ends_at.gte.${nowIso},and(ends_at.is.null,starts_at.gte.${nowIso})`;
}

/**
 * Every public read starts here, so none can reach a fundraiser or another
 * kind browse never shows. Only getEventById reads `events` directly.
 */
function publicEvents(columns: string, options?: { count: "exact" }) {
  return supabase
    .from("events")
    .select(columns, options)
    .in("content_kind", PUBLIC_CONTENT_KINDS);
}

function reportDbFailure(
  operation: string,
  error: unknown,
  context?: Record<string, string>
): never {
  const message = describeSupabaseError(error);
  console.error(`[events-db] ${operation} failed`, {
    message,
    ...context,
  });
  throw new Error(`Unable to load ${operation}. Please try again.`, {
    cause: error,
  });
}

function withE2eFixture<T>(
  fixture: () => T,
  production: () => Promise<T>
): Promise<T> {
  if (e2eFixturesEnabled()) {
    return Promise.resolve(fixture());
  }

  return production();
}

async function withDbRetry<T extends { error: unknown }>(
  operation: string,
  query: () => PromiseLike<T>,
  context?: Record<string, string>
): Promise<T> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= DB_RETRY_ATTEMPTS; attempt += 1) {
    const result = await query();
    if (!result.error) return result;

    lastError = result.error;
    console.warn(`[events-db] ${operation} attempt ${attempt} failed`, {
      message: describeSupabaseError(result.error),
      ...context,
    });
  }

  reportDbFailure(operation, lastError, context);
}

async function readEventRows<T>(
  operation: string,
  query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  maximum = Infinity,
): Promise<T[]> {
  const rows: T[] = [];
  while (rows.length < maximum) {
    const end = Math.min(rows.length + EVENTS_READ_BATCH_SIZE, maximum) - 1;
    const { data } = await withDbRetry(operation, () => query(rows.length, end));
    if (!data?.length) break;
    rows.push(...data);
  }
  return rows;
}

/**
 * A read through the Data Cache, keyed by `keyParts` and the call's arguments.
 * A day-relative read takes the day as an argument, so it is part of the key:
 * a default computed inside `operation` would reuse yesterday's entry.
 */
function cachePublicRead<Args extends unknown[], Result>(
  operation: (...args: Args) => Promise<Result>,
  keyParts: string[],
  options: typeof eventsCacheOptions = eventsCacheOptions
): (...args: Args) => Promise<Result> {
  const cached = unstable_cache(operation, keyParts, options);
  return (...args: Args) =>
    e2eFixturesEnabled() ? operation(...args) : cached(...args);
}

/**
 * activeEventFilter, applied at read time: the cached rows were filtered
 * against Pacific midnight, so they still hold the listings that have ended
 * since, such as a deadline that closed at noon.
 */
function withoutEnded(events: CampusEvent[]): CampusEvent[] {
  const now = Date.now();
  return events.filter(
    (event) => Date.parse(event.endsAt ?? event.startsAt) >= now
  );
}

/** Pacific midnight on `todayKey`: every listing still on today is on at it. */
function upcomingSinceIso(todayKey: string): string {
  const sinceIso = parsePacificDateTimeInput(`${todayKey}T00:00`);
  if (!sinceIso) throw new Error("Unable to load upcoming events. Invalid date.");
  return sinceIso;
}

/**
 * getCalendarVersionUncached for every listing still on today. The clock
 * stops at midnight so the count moves when events change, not each time one
 * ends.
 */
async function getUpcomingEventsVersionUncached(todayKey: string): Promise<string> {
  const sinceIso = upcomingSinceIso(todayKey);
  const { data, count } = await withDbRetry("upcoming events version", () =>
    publicEvents("updated_at", { count: "exact" })
      .or(activeEventFilter(sinceIso))
      .order("updated_at", { ascending: false })
      .limit(1)
      .overrideTypes<{ updated_at: string }[], { merge: false }>()
  );
  return `${count ?? 0}:${data?.[0]?.updated_at ?? ""}`;
}

/**
 * One batch of the listings still on today, in feed order, starting after
 * `after`. A batch stays under the Data Cache's 2 MB item limit, which the
 * whole list would not; the cursor keeps batches read at different times
 * from skipping or repeating a row.
 */
async function getUpcomingEventsBatchUncached(
  todayKey: string,
  after: EventFeedCursor | null
): Promise<CampusEvent[]> {
  const sinceIso = upcomingSinceIso(todayKey);
  const { data } = await withDbRetry("upcoming events", () => {
    let request = publicEvents(PUBLIC_EVENT_SELECT).or(activeEventFilter(sinceIso));
    if (after) request = request.or(afterCursorFilter(after));
    return request
      .order("sort_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(EVENTS_READ_BATCH_SIZE)
      .overrideTypes<PublicEventRow[], { merge: false }>();
  });
  return (data ?? []).map(eventRowToCampusEvent);
}

const getUpcomingEventsVersion = cachePublicRead(
  getUpcomingEventsVersionUncached,
  ["upcoming-events-version"]
);

/**
 * Every listing that has not ended, in feed order: the one dataset behind the
 * feed, its filter counts, the week count, the sitemap and the public API.
 * Each filters and pages it in memory, so however they are asked, Supabase
 * sends these rows once per change (see getCalendarEvents), and React's cache
 * reads them once per request however many of them a page calls.
 */
export async function getUpcomingEvents(): Promise<CampusEvent[]> {
  const { events } = await readUpcomingEvents();
  if (e2eFixturesEnabled()) return events;
  return withoutEnded(events).sort(compareFeedOrder);
}

/** A list with the version it was read under; "" when it has none. */
export type Versioned<T> = { version: string; events: T[] };

/** Every listing still on today, those that have ended since included. */
const readUpcomingEvents = cache(async function readUpcomingEvents(): Promise<
  Versioned<CampusEvent>
> {
  if (e2eFixturesEnabled()) return { version: "", events: E2E_PUBLIC_FIXTURE_EVENTS };
  const todayKey = pacificTodayKey();
  const version = await getUpcomingEventsVersion(todayKey);
  // The version leads with how many rows it counted.
  const total = Number.parseInt(version, 10) || 0;
  const readBatch = cachePublicRead(
    getUpcomingEventsBatchUncached,
    ["upcoming-events", version],
    calendarRowsCacheOptions
  );
  const events: CampusEvent[] = [];
  let after: EventFeedCursor | null = null;
  for (;;) {
    const batch = await readBatch(todayKey, after);
    events.push(...batch);
    // A short batch is the end, unless the version counted rows still
    // unread: then the server capped it below the batch size.
    if (!batch.length || (batch.length < EVENTS_READ_BATCH_SIZE && events.length >= total)) {
      break;
    }
    after = toCursor(batch.at(-1), after);
  }
  return { version, events };
});

/**
 * One page of the feed, in feed order: by `sort_at` (when each starts or, for
 * a deadline, is due), then id. Events stay visible until their `ends_at`
 * time; without one, until `starts_at`, so one-off posts still disappear.
 * Search and Hosted by use the same sanitized public-host semantics as the
 * browser (every host of a merged listing counts).
 */
export async function getEventsPage({
  limit = EVENTS_PAGE_SIZE,
  after = null,
  query = "",
  category = "all",
  dayWindow = "all",
  freeFood = false,
  deadlines = false,
  hostGroup = "all",
  todayKey = pacificTodayKey(),
}: EventsPageOptions = {}): Promise<EventsPageResult> {
  const pageSize = Math.max(1, Math.min(limit, 60));
  const filters = {
    category: coerceCategoryParam(category),
    dayWindow: coerceDayWindowParam(dayWindow),
    freeFood,
    deadlines,
    hostGroup: coerceHostGroupParam(hostGroup),
    todayKey,
    normalizedQuery: normalizeEventQuery(query),
  };
  const events = await getUpcomingEvents();
  const source = hasEventPageFilters({ query, ...filters })
    ? filterEventSource(events, filters)
    : events;
  return paginateEvents(source, pageSize, after);
}

export async function getEvents(
  options?: EventsPageOptions
): Promise<CampusEvent[]> {
  const page = await getEventsPage(options);
  return page.events;
}

/**
 * Every listing still on today, narrowed to what the filter rail counts. The
 * response is cached for hours (/api/events/counts), so listings that end
 * meanwhile are left in; the reader drops them (fetchFilterCountSource).
 */
export async function getEventFilterCountSource(): Promise<
  Versioned<EventFilterCountSource>
> {
  const { version, events } = await readUpcomingEvents();
  return {
    version,
    events: [...events].sort(compareFeedOrder).map(toEventFilterCountSource),
  };
}

export async function getEventsUpcomingThisWeek(
  todayKey: string = pacificTodayKey()
): Promise<number> {
  return withE2eFixture(
    () => E2E_PUBLIC_FIXTURE_EVENTS.length,
    async () =>
      // "This week" counts exactly what the feed's Week filter shows (today
      // through Saturday), so the number matches the list it links to.
      filterEventSource(await getUpcomingEvents(), {
        category: "all",
        dayWindow: "week",
        todayKey,
      }).length
  );
}

export async function getSitemapEvents(): Promise<EventSitemapEntry[]> {
  return (await getUpcomingEvents())
    .slice(0, EVENTS_SITEMAP_LIMIT)
    .map((event) => ({ id: event.id, lastModified: event.scrapedAt }));
}

async function getEventByIdUncached(id: string): Promise<CampusEvent | null> {
  // Detail-by-id is intentionally NOT content-kind filtered: a direct deep
  // link to any event still resolves (and admins reach all kinds here),
  // even though fundraiser/other never surface in browse. Nor is it limited
  // to upcoming events: a past event's link still opens.
  return withE2eFixture(
    () => E2E_FIXTURE_EVENTS.find((event) => event.id === id) ?? null,
    async () => {
      const { data } = await withDbRetry(
        "event",
        () =>
          supabase
            .from("events")
            .select(PUBLIC_EVENT_SELECT)
            .eq("id", id)
            .limit(1)
            .overrideTypes<PublicEventRow[], { merge: false }>(),
        { id }
      );

      const row = data?.[0];
      if (!row) return null;
      return eventRowToCampusEvent(row);
    }
  );
}

/**
 * React's cache sits outside the Data Cache, so generateMetadata and the page
 * of one /events/[id] request share a single Data Cache read.
 */
export const getEventById = cache(
  cachePublicRead(getEventByIdUncached, ["event-by-id"])
);

function calendarRangeIso({ startDayKey, endDayKey }: CalendarEventsOptions) {
  const startIso = parsePacificDateTimeInput(`${startDayKey}T00:00`);
  const endIso = parsePacificDateTimeInput(
    `${addPacificDays(endDayKey, 1)}T00:00`
  );
  if (!startIso || !endIso) {
    throw new Error("Unable to load calendar events. Invalid date range.");
  }
  return { startIso, endIso };
}

/**
 * How many events the range holds and when one of them last changed: one
 * small row in place of the whole grid. Every insert and update stamps
 * `updated_at` with the current time (events_set_updated_at), and a delete or
 * a move out of the range lowers the count, so a changed range has a new
 * version. The exception is a write that commits after a later-started one
 * and changes no count; CALENDAR_ROWS_TTL_SECONDS bounds how long that shows.
 */
async function getCalendarVersionUncached(
  range: CalendarEventsOptions
): Promise<string> {
  return withE2eFixture(
    () => "",
    async () => {
      const { startIso, endIso } = calendarRangeIso(range);
      const { data, count } = await withDbRetry("calendar version", () =>
        publicEvents("updated_at", { count: "exact" })
          .gte("starts_at", startIso)
          .lt("starts_at", endIso)
          .order("updated_at", { ascending: false })
          .limit(1)
          .overrideTypes<{ updated_at: string }[], { merge: false }>()
      );
      return `${count ?? 0}:${data?.[0]?.updated_at ?? ""}`;
    }
  );
}

async function getCalendarEventsUncached(
  range: CalendarEventsOptions
): Promise<CampusEvent[]> {
  const { startDayKey, endDayKey } = range;
  return withE2eFixture(
    () =>
      E2E_PUBLIC_FIXTURE_EVENTS.filter((event) => {
        const fixtureDay = pacificDayKey(event.startsAt);
        return fixtureDay >= startDayKey && fixtureDay <= endDayKey;
      }),
    async () => {
      const { startIso, endIso } = calendarRangeIso(range);

      const rows = await readEventRows("calendar events", (from, to) =>
        publicEvents(PUBLIC_EVENT_SELECT)
          .gte("starts_at", startIso)
          .lt("starts_at", endIso)
          .order("sort_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
          .overrideTypes<PublicEventRow[], { merge: false }>()
      );

      return rows.map(eventRowToCampusEvent);
    }
  );
}

const getCalendarVersion = cachePublicRead(
  getCalendarVersionUncached,
  ["calendar-version"]
);
/** The grid's rows, read from Supabase only when the range's version changes. */
export async function getCalendarEvents(
  range: CalendarEventsOptions
): Promise<Versioned<CampusEvent>> {
  const version = await getCalendarVersion(range);
  const events = await cachePublicRead(
    getCalendarEventsUncached,
    ["calendar-events", version],
    calendarRowsCacheOptions
  )(range);
  return { version, events };
}
