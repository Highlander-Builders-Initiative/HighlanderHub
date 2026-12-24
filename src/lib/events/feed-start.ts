import type { EventsApiPage } from "@/lib/events/api";
import type { InitialFeedCounts } from "@/types/events-feed";

/** The feed's first page and the numbers around it: all a first render needs. */
export type FeedStart = { page: EventsApiPage; initialCounts: InitialFeedCounts };

/** JSON has no Map, so the counts travel as their entries. */
export function feedStartToJson({ page, initialCounts }: FeedStart) {
  const { counts, countsByDay, ...rest } = initialCounts;
  return {
    page,
    initialCounts: {
      ...rest,
      countsByDay: [...countsByDay],
      counts: {
        ...counts,
        categories: [...counts.categories],
        hostGroups: [...counts.hostGroups],
      },
    },
  };
}

export function feedStartFromJson({
  page,
  initialCounts,
}: ReturnType<typeof feedStartToJson>): FeedStart {
  const { counts, countsByDay, ...rest } = initialCounts;
  return {
    page,
    initialCounts: {
      ...rest,
      countsByDay: new Map(countsByDay),
      counts: {
        ...counts,
        categories: new Map(counts.categories),
        hostGroups: new Map(counts.hostGroups),
      },
    },
  };
}
