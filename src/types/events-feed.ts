import type { EventFacetCounts } from "@/components/events/events-filters";
import type { CampusEvent } from "./event";

export const DAY_WINDOWS = [
  // Short labels so the four windows sit side by side in the narrow rail. The
  // longer-form sentence copy lives in `phrase`, not `label`.
  { value: "all", label: "All", phrase: "" },
  { value: "today", label: "Today", phrase: "today" },
  { value: "week", label: "Week", phrase: "this week" },
  { value: "weekend", label: "Weekend", phrase: "this weekend" },
] as const;

export type DayWindow = (typeof DAY_WINDOWS)[number]["value"];

/**
 * Where a loaded feed ends: its last event, in the feed's (sortAt, id)
 * order. The next page starts after it. A position count would shift as
 * earlier events end and leave the upcoming list.
 */
export type EventFeedCursor = { sortAt: string; id: string };

export type EventFilterCountSource = Pick<
  CampusEvent,
  | "id"
  | "title"
  | "description"
  | "startsAt"
  | "endsAt"
  | "sortAt"
  | "location"
  | "host"
  | "hostHandle"
  | "hosts"
  | "category"
  | "contentKind"
  | "tags"
  | "hasFreeFood"
>;

/**
 * The numbers the server counted for the feed's first render, shown until the
 * browser has the lists they came from.
 */
export type InitialFeedCounts = {
  feedTotal: number;
  upcomingThisWeek: number;
  counts: EventFacetCounts;
  /** Matching events per Pacific day in the current month's grid. */
  countsByDay: Map<string, number>;
  /** Names the filter-count list in its URL (see feedDataCache). */
  countsVersion: string;
  /** The current month's grid, and the version that names it in its URL. */
  calendar: { start: string; end: string; version: string };
};
