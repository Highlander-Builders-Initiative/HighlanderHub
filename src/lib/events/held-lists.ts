import type { CampusEvent } from "@/types/event";

/**
 * The event lists this server process has already read, so a page view reuses
 * them instead of fetching and parsing them out of the Data Cache again.
 * Vercel meters that cache in 8 KB units (1M reads a month on Hobby, after
 * which it is paused), and one /events view reads two lists of up to a few
 * hundred units.
 *
 * A key must name the list's version, so a changed list is a new key. The hour
 * bounds a write the version cannot see (getCalendarVersionUncached).
 */
const HOLD_MS = 60 * 60 * 1000;
/** Upcoming plus a few months; the calendar route accepts any range. */
const MAX_HELD = 6;

type EventList = readonly CampusEvent[];

const held = new Map<string, { events: EventList; until: number }>();

export async function holdList(
  key: string,
  read: () => Promise<CampusEvent[]>
): Promise<EventList> {
  const known = held.get(key);
  if (known && known.until > Date.now()) {
    // Last in the map is last to go.
    held.delete(key);
    held.set(key, known);
    return known.events;
  }

  // Only a finished read is held: a failed one must be tried again. Every
  // request shares the array, so freeze it against an in-place sort.
  const events = Object.freeze(await read());
  held.delete(key);
  held.set(key, { events, until: Date.now() + HOLD_MS });
  for (const oldest of held.keys()) {
    if (held.size <= MAX_HELD) break;
    held.delete(oldest);
  }
  return events;
}

export function clearHeldLists(): void {
  held.clear();
}
