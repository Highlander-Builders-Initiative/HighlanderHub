import type { CampusEvent } from "@/types/event";
import type { EventFeedCursor, EventFilterCountSource } from "@/types/events-feed";
import {
  eventFeedSearchParams,
  type EventFeedQuery,
} from "@/components/events/events-filters";
import { CALENDAR_GRID_DAYS, addPacificDays } from "@/lib/dates";

export type EventsApiPage = {
  events: CampusEvent[];
  hasMore: boolean;
  cursor: EventFeedCursor | null;
};

export async function fetchEventsPage(
  after: EventFeedCursor | null,
  limit: number | undefined,
  filters: EventFeedQuery
): Promise<EventsApiPage> {
  const params = eventFeedSearchParams(filters);
  if (after) {
    params.set("after", after.sortAt);
    params.set("afterId", after.id);
  }
  if (typeof limit === "number") {
    params.set("limit", String(limit));
  }

  const response = await fetch(`/api/events?${params}`);
  if (!response.ok) throw new Error("Unable to load more events.");
  return (await response.json()) as EventsApiPage;
}

export async function fetchCalendarEvents(
  startDayKey: string,
  endDayKey: string,
  /** The grid's version, when the page named one: the CDN keeps that URL. */
  version = ""
): Promise<CampusEvent[]> {
  const params = new URLSearchParams({
    start: startDayKey,
    end: endDayKey,
  });
  if (version) params.set("v", version);

  const response = await fetch(`/api/events/calendar?${params}`);
  if (!response.ok) throw new Error("Unable to load calendar events.");
  const payload = (await response.json()) as { events: CampusEvent[] };
  return payload.events;
}

/** What the filter rail counts, without the listings that have ended. */
export async function fetchFilterCountSource(
  version: string
): Promise<EventFilterCountSource[]> {
  const params = new URLSearchParams(version ? { v: version } : {});
  const response = await fetch(`/api/events/counts?${params}`);
  if (!response.ok) throw new Error("Unable to load event counts.");
  const payload = (await response.json()) as {
    version: string;
    events: EventFilterCountSource[];
  };
  // Only the e2e fixtures have no version, and their dates are long past.
  if (!payload.version) return payload.events;
  const now = Date.now();
  return payload.events.filter(
    (event) => Date.parse(event.endsAt ?? event.startsAt) >= now
  );
}

/** Any range of days, one grid per request (the calendar route's limit). */
export async function fetchCalendarRange(
  startDayKey: string,
  endDayKey: string
): Promise<CampusEvent[]> {
  const requests: Promise<CampusEvent[]>[] = [];
  for (
    let from = startDayKey;
    from <= endDayKey;
    from = addPacificDays(from, CALENDAR_GRID_DAYS)
  ) {
    const to = addPacificDays(from, CALENDAR_GRID_DAYS - 1);
    requests.push(fetchCalendarEvents(from, to < endDayKey ? to : endDayKey));
  }
  return (await Promise.all(requests)).flat();
}
