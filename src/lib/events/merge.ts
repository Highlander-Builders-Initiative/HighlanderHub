import type { CampusEvent } from "@/types/event";
import { compareFeedOrder } from "./feed-order";

/** Adds the events not already loaded, keeping the feed's (sortAt, id) order. */
export function mergeUniqueEventsInFeedOrder(
  current: CampusEvent[],
  incoming: CampusEvent[]
): CampusEvent[] {
  const merged = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) {
    if (!merged.has(event.id)) merged.set(event.id, event);
  }
  return Array.from(merged.values()).sort(compareFeedOrder);
}
