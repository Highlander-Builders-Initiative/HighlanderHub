import {
  countEventFacets,
  filterEventSource,
  type EventFeedQuery,
} from "@/components/events/events-filters";
import {
  getCalendarEvents,
  getEventFilterCountSource,
  getEventsUpcomingThisWeek,
  getUpcomingEvents,
} from "@/lib/events";
import { groupByDay } from "@/lib/events/grouping";
import {
  pacificCalendarGridRange,
  pacificTodayKey,
  startOfPacificMonthKey,
} from "@/lib/dates";
import type { InitialFeedCounts } from "@/types/events-feed";

/**
 * What the rail, the calendar and the totals show for these filters, counted
 * here. The page carries these numbers and each list's version; the browser
 * then loads the lists themselves, from a URL the CDN shares between visitors.
 * Never pass the lists: every visit would send the whole month again.
 */
export async function getInitialFeedCounts(filters: EventFeedQuery): Promise<InitialFeedCounts> {
  const todayKey = pacificTodayKey();
  const range = pacificCalendarGridRange(startOfPacificMonthKey(todayKey));
  const [calendar, source, upcoming, upcomingThisWeek] = await Promise.all([
    getCalendarEvents({ startDayKey: range.start, endDayKey: range.end }),
    getEventFilterCountSource(),
    getUpcomingEvents(),
    getEventsUpcomingThisWeek(),
  ]);
  const criteria = { ...filters, todayKey };

  return {
    feedTotal: upcoming.length,
    upcomingThisWeek,
    counts: countEventFacets(upcoming, criteria),
    countsByDay: new Map(
      [...groupByDay(filterEventSource(calendar.events, criteria))].map(
        ([day, events]) => [day, events.length]
      )
    ),
    countsVersion: source.version,
    calendar: { ...range, version: calendar.version },
  };
}
