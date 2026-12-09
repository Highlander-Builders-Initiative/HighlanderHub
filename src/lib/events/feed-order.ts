import type { EventFeedCursor } from "@/types/events-feed";

const FRACTION = /(T\d{2}:\d{2}:\d{2})\.(\d+)/;

/**
 * Microseconds since the epoch, Postgres's timestamp precision. Date.parse
 * stops at milliseconds, and two rows a few microseconds apart would compare
 * equal and fall through to the id, out of the database's order.
 */
export function sortAtMicros(sortAt: string): number {
  const fraction = FRACTION.exec(sortAt);
  if (!fraction) return Date.parse(sortAt) * 1000;
  const whole = Date.parse(sortAt.replace(FRACTION, "$1"));
  return whole * 1000 + Number(fraction[2].slice(0, 6).padEnd(6, "0"));
}

/**
 * The feed's order, `order by sort_at, id`: ids tie-break with localeCompare,
 * which matches production's ICU collation.
 */
export function compareFeedOrder(a: EventFeedCursor, b: EventFeedCursor): number {
  const byTime = sortAtMicros(a.sortAt) - sortAtMicros(b.sortAt);
  return byTime === 0 ? a.id.localeCompare(b.id) : byTime;
}
