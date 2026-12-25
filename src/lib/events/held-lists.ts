import type { CampusEvent } from "@/types/event";

/**
 * The event lists this server process has already read, so a page view reuses
 * them instead of fetching and parsing them out of the Data Cache again.
 * Vercel meters that cache in 8 KB units (1M reads a month on Hobby, after
 * which it is paused), and one /events view reads two lists of up to a few
 * hundred units.
 *
 * A key must name the list's version and the edit token (getEditToken), so a
 * changed list is a new key in every process. The hour bounds a pipeline write
 * the version cannot see (getCalendarVersionUncached).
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

/** Events this process has shown, for when Supabase cannot answer. */
const MAX_SHOWN = 500;
const shown = new Map<string, CampusEvent>();

export function rememberEvent(id: string, event: CampusEvent | null): void {
  shown.delete(id);
  if (!event) return;
  shown.set(id, event);
  if (shown.size > MAX_SHOWN) shown.delete(shown.keys().next().value!);
}

export function recallEvent(id: string): CampusEvent | undefined {
  return shown.get(id);
}
