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
import { holdList, recallEvent, rememberEvent } from "@/lib/events/held-lists";
import {
  E2E_FIXTURE_EVENTS,
  E2E_PUBLIC_FIXTURE_EVENTS,
  e2eFixturesEnabled,
} from "./fixtures";

const DB_RETRY_ATTEMPTS = 2;
// One event is a 1 ms query; past this, show the copy already held instead.
const EVENT_READ_TIMEOUT_MS = 2500;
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
// cadence, bounds a write the version cannot see, plus the hour each server
// process holds a list in memory (held-lists.ts).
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
  events: readonly EventFeedCursor[],
  after: EventFeedCursor | null
): number {
  if (!after) return 0;
  const index = events.findIndex((event) => compareFeedOrder(event, after) > 0);
  return index < 0 ? events.length : index;
}

export function paginateEvents(
  events: readonly CampusEvent[],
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
 * A random value every server process shares until an admin edit expires the
 * tag. updateTag reaches the Data Cache but not another process's memory, so
 * held lists are keyed by this too.
 */
const getEditToken = cache(
  cachePublicRead(
    async () => crypto.randomUUID(),
    ["events-edit-token"],
    calendarRowsCacheOptions
  )
);

/**
 * A whole list in feed order, read under its version. It is read in batches
 * because the Data Cache keeps no item over 2 MB: a busy month's grid stored
 * as one would be read from Supabase again on every view. Each batch starts
 * after the last one's cursor, so batches read at different times never skip
 * or repeat a row.
 */
async function readVersionedList<Scope>(
  name: string,
  version: string,
  readBatch: (scope: Scope, after: EventFeedCursor | null) => Promise<CampusEvent[]>,
  scope: Scope
): Promise<readonly CampusEvent[]> {
  const key = JSON.stringify([name, version, await getEditToken(), scope]);
  return holdList(key, async () => {
    const cachedBatch = cachePublicRead(readBatch, [name, version], calendarRowsCacheOptions);
    // The version leads with how many rows it counted.
    const total = Number.parseInt(version, 10) || 0;
    const events: CampusEvent[] = [];
    let after: EventFeedCursor | null = null;
    for (;;) {
      const batch = await cachedBatch(scope, after);
      events.push(...batch);
      // A short batch is the end, unless the version counted rows still
      // unread: then the server capped it below the batch size.
      if (!batch.length || (batch.length < EVENTS_READ_BATCH_SIZE && events.length >= total)) {
        return events;
      }
      after = toCursor(batch.at(-1), after);
    }
  });
}

/** One batch of `rows` in feed order, starting after `after`. */
async function readEventBatch(
  operation: string,
  rows: () => ReturnType<typeof publicEvents>,
  after: EventFeedCursor | null
): Promise<CampusEvent[]> {
  const { data } = await withDbRetry(operation, () => {
    const request = rows();
    return (after ? request.or(afterCursorFilter(after)) : request)
      .order("sort_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(EVENTS_READ_BATCH_SIZE)
      .overrideTypes<PublicEventRow[], { merge: false }>();
  });
  return (data ?? []).map(eventRowToCampusEvent);
}

/**
 * activeEventFilter, applied at read time: the cached rows were filtered
 * against Pacific midnight, so they still hold the listings that have ended
 * since, such as a deadline that closed at noon.
 */
function withoutEnded(events: readonly CampusEvent[]): CampusEvent[] {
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

/** One batch of the listings still on today. */
async function getUpcomingEventsBatchUncached(
  todayKey: string,
  after: EventFeedCursor | null
): Promise<CampusEvent[]> {
  const sinceIso = upcomingSinceIso(todayKey);
  return readEventBatch(
    "upcoming events",
    () => publicEvents(PUBLIC_EVENT_SELECT).or(activeEventFilter(sinceIso)),
    after
  );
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
  if (e2eFixturesEnabled()) return [...events];
  return withoutEnded(events).sort(compareFeedOrder);
}

/** A list with the version it was read under; "" when it has none. */
export type Versioned<T> = { version: string; events: readonly T[] };

/** Every listing still on today, those that have ended since included. */
const readUpcomingEvents = cache(async function readUpcomingEvents(): Promise<
  Versioned<CampusEvent>
> {
  if (e2eFixturesEnabled()) return { version: "", events: E2E_PUBLIC_FIXTURE_EVENTS };
  const todayKey = pacificTodayKey();
  const version = await getUpcomingEventsVersion(todayKey);
  const events = await readVersionedList(
    "upcoming-events",
    version,
    getUpcomingEventsBatchUncached,
    todayKey
  );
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
            // The client's own retries sleep seven seconds; withDbRetry
            // tries again at once, and a hung connection is given up on.
            .retry(false)
            .abortSignal(AbortSignal.timeout(EVENT_READ_TIMEOUT_MS))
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
 * One event, read from Supabase on every request (React's cache shares the
 * read between generateMetadata and the page). It is one small row, and an
 * event is visited hours apart: the Data Cache answered such a visit with the
 * copy from the last one, outdated or not, then paid to store a new copy that
 * expired unread. When Supabase cannot answer, the copy this process last
 * showed stands in, or the listing the feed holds.
 */
export const getEventById = cache(async function getEventById(
  id: string
): Promise<CampusEvent | null> {
  try {
    const event = await getEventByIdUncached(id);
    rememberEvent(id, event);
    return event;
  } catch (error) {
    const seen = recallEvent(id);
    if (seen) return seen;
    const listed = await readUpcomingEvents().then(
      ({ events }) => events.find((event) => event.id === id),
      () => undefined
    );
    if (!listed) throw error;
    return listed;
  }
});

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

/** One batch of the events that start in the range. */
async function getCalendarEventsBatchUncached(
  range: CalendarEventsOptions,
  after: EventFeedCursor | null
): Promise<CampusEvent[]> {
  const { startIso, endIso } = calendarRangeIso(range);
  return readEventBatch(
    "calendar events",
    () =>
      publicEvents(PUBLIC_EVENT_SELECT)
        .gte("starts_at", startIso)
        .lt("starts_at", endIso),
    after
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
  if (e2eFixturesEnabled()) {
    const inRange = E2E_PUBLIC_FIXTURE_EVENTS.filter((event) => {
      const day = pacificDayKey(event.startsAt);
      return day >= range.startDayKey && day <= range.endDayKey;
    });
    return { version: "", events: inRange };
  }
  const version = await getCalendarVersion(range);
  const events = await readVersionedList(
    "calendar-events",
    version,
    getCalendarEventsBatchUncached,
    range
  );
  return { version, events };
}
