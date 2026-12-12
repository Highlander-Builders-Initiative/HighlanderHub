import {
  categoryLabel,
  dayWindowPhrase,
  type CategoryValue,
  type DayWindow,
} from "@/components/events/events-filters";
import { hostGroupPhrase, type HostGroupValue } from "@/lib/host-groups";

export type EmptyFeedCopy = {
  headline: string;
  nudge: string;
};

export type EmptyFeedCopyFilters = {
  query: string;
  hasQuery: boolean;
  category: CategoryValue;
  hasCategory: boolean;
  dayWindow: DayWindow;
  hasDayWindow: boolean;
  freeFood: boolean;
  deadlines: boolean;
  hostGroup: HostGroupValue;
  hasHostGroup: boolean;
};

type EmptyFeedCopyContext = {
  what: string;
  win: string;
  quoted: string;
  dayWindow: DayWindow;
};

type EmptyFeedCopyFactory = (context: EmptyFeedCopyContext) => EmptyFeedCopy;

const EMPTY_HAS_QUERY = 1;
const EMPTY_HAS_FILTERS = 2;
const EMPTY_HAS_WINDOW = 4;

const EMPTY_COPY_BY_MASK: Record<number, EmptyFeedCopyFactory> = {
  [EMPTY_HAS_QUERY | EMPTY_HAS_FILTERS | EMPTY_HAS_WINDOW]: ({
    what,
    win,
    quoted,
  }) => ({
    headline: `No ${what} ${win} match ${quoted}.`,
    nudge:
      "Try a shorter search or remove a filter.",
  }),
  [EMPTY_HAS_QUERY | EMPTY_HAS_FILTERS]: ({ what, quoted }) => ({
    headline: `No ${what} match ${quoted}.`,
    nudge: "Clear the search to see all events with these filters.",
  }),
  [EMPTY_HAS_QUERY | EMPTY_HAS_WINDOW]: ({ win, quoted }) => ({
    headline: `Nothing ${win} matches ${quoted}.`,
    nudge: "Try a different date range or a shorter search.",
  }),
  [EMPTY_HAS_FILTERS | EMPTY_HAS_WINDOW]: ({ what, win }) => ({
    headline: `No ${what} ${win}.`,
    nudge: "Choose All under When to see more dates.",
  }),
  [EMPTY_HAS_QUERY]: ({ quoted }) => ({
    headline: `No events match ${quoted}.`,
    nudge:
      "Try a shorter search or a club name.",
  }),
  [EMPTY_HAS_FILTERS]: ({ what }) => ({
    headline: `No ${what} coming up.`,
    nudge: "Remove a filter to see more events.",
  }),
  [EMPTY_HAS_WINDOW]: ({ win, dayWindow }) => ({
    headline: `Nothing on the calendar ${win}.`,
    nudge:
      dayWindow === "today"
        ? "Try Week or Weekend."
        : "Choose All under When to see more dates.",
  }),
  0: () => ({
    headline: "No upcoming events yet.",
    nudge: "Check back soon for new listings.",
  }),
};

/** "Hang out events with free food from faith groups", "Career & skills deadlines". */
function describeFilters(filters: EmptyFeedCopyFilters): string {
  const noun = filters.deadlines ? "deadlines" : "events";
  return [
    filters.hasCategory ? `${categoryLabel(filters.category)} ${noun}` : noun,
    filters.freeFood ? "with free food" : "",
    filters.hasHostGroup ? `from ${hostGroupPhrase(filters.hostGroup)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function getEmptyFeedCopy(filters: EmptyFeedCopyFilters): EmptyFeedCopy {
  const hasFilters =
    filters.hasCategory || filters.freeFood || filters.deadlines || filters.hasHostGroup;
  const win = dayWindowPhrase(filters.dayWindow);
  const quoted = `“${filters.query}”`;
  const mask =
    (filters.hasQuery ? EMPTY_HAS_QUERY : 0) |
    (hasFilters ? EMPTY_HAS_FILTERS : 0) |
    (filters.hasDayWindow ? EMPTY_HAS_WINDOW : 0);

  return EMPTY_COPY_BY_MASK[mask]({
    what: describeFilters(filters),
    win,
    quoted,
    dayWindow: filters.dayWindow,
  });
}
