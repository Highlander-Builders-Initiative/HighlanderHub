import { isDeadlineKind } from "@/lib/events/content-kind";
import type { CampusEvent } from "@/types/event";

// UCR is Pacific. ISO timestamps in the DB are UTC, but the UI must group,
// filter, and display campus-facing dates in Pacific time — otherwise
// late-evening events drift into the next day's bucket depending on runtime TZ.
const CAMPUS_TZ = "America/Los_Angeles";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const dayKeyFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: CAMPUS_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const fullDayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  weekday: "long",
  month: "long",
  day: "numeric",
});
const shortDayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  weekday: "short",
  month: "short",
  day: "numeric",
});
const monthDayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  month: "short",
  day: "numeric",
});
const monthDayYearFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  month: "short",
  day: "numeric",
  year: "numeric",
});
const monthYearFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  month: "long",
  year: "numeric",
});
const weekdayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  weekday: "long",
});
const timeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  hour: "numeric",
  minute: "2-digit",
});
const wallTimeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});
const pacificDateTimePartsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: CAMPUS_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const dateTimeInputRe =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

// Filtering, grouping and the calendar ask for the same events' day keys on
// every pass, and formatting is the expensive part. Bounded: cleared whole
// once full, which a feed's worth of timestamps never reaches.
const DAY_KEY_CACHE_LIMIT = 4096;
const dayKeyCache = new Map<string, string>();

/** YYYY-MM-DD in campus (Pacific) local time, derived from an ISO instant. */
export function pacificDayKey(iso: string): string {
  const cached = dayKeyCache.get(iso);
  if (cached !== undefined) return cached;
  const key = dayKeyFmt.format(new Date(iso));
  if (dayKeyCache.size >= DAY_KEY_CACHE_LIMIT) dayKeyCache.clear();
  dayKeyCache.set(iso, key);
  return key;
}

function parseDayKey(dayKey: string): { year: number; month: number; day: number } {
  const [year, month, day] = dayKey.split("-").map(Number);
  return { year, month, day };
}

function dayKeyToNoonUtc(dayKey: string): Date {
  const { year, month, day } = parseDayKey(dayKey);
  return new Date(Date.UTC(year, month - 1, day, 12));
}

function pacificMidnightMs(iso: string): number {
  return Date.parse(`${pacificDayKey(iso)}T00:00:00Z`);
}

// Not through the cache: the current instant never repeats.
export function pacificTodayKey(now = new Date()): string {
  return dayKeyFmt.format(now);
}

export function startOfPacificMonthKey(dayKey: string): string {
  const { year, month } = parseDayKey(dayKey);
  return `${year}-${String(month).padStart(2, "0")}-01`;
}

export function addPacificDays(dayKey: string, days: number): string {
  const date = dayKeyToNoonUtc(dayKey);
  date.setUTCDate(date.getUTCDate() + days);
  return dayKeyFmt.format(date);
}

export function addPacificMonths(monthKey: string, months: number): string {
  const { year, month } = parseDayKey(monthKey);
  return dayKeyFmt.format(new Date(Date.UTC(year, month - 1 + months, 1, 12)));
}

export function pacificWeekdayIndex(dayKey: string): number {
  return dayKeyToNoonUtc(dayKey).getUTCDay();
}

export function pacificDayOfMonth(dayKey: string): number {
  return parseDayKey(dayKey).day;
}

/** Days in a month's calendar grid: six weeks. */
export const CALENDAR_GRID_DAYS = 42;

export function pacificCalendarGridRange(monthKey: string): {
  start: string;
  end: string;
} {
  const start = addPacificDays(monthKey, -pacificWeekdayIndex(monthKey));
  return { start, end: addPacificDays(start, CALENDAR_GRID_DAYS - 1) };
}

export function formatPacificDayKey(dayKey: string): string {
  return fullDayFmt.format(dayKeyToNoonUtc(dayKey));
}

export function formatPacificDayKeyShort(dayKey: string): string {
  return shortDayFmt.format(dayKeyToNoonUtc(dayKey));
}

export function formatPacificMonthDay(dayKey: string): string {
  return monthDayFmt.format(dayKeyToNoonUtc(dayKey));
}

/**
 * Feed day heading, Luma-style: "Today" / "Tomorrow" / "Sep 24" (with the
 * year when it isn't this year's), followed by the weekday.
 */
export function pacificDayHeading(
  dayKey: string,
  todayKey: string
): { label: string; weekday: string } {
  const date = dayKeyToNoonUtc(dayKey);
  const weekday = weekdayFmt.format(date);
  if (dayKey === todayKey) return { label: "Today", weekday };
  if (dayKey === addPacificDays(todayKey, 1)) return { label: "Tomorrow", weekday };
  const sameYear = parseDayKey(dayKey).year === parseDayKey(todayKey).year;
  return { label: (sameYear ? monthDayFmt : monthDayYearFmt).format(date), weekday };
}

export function formatPacificMonth(dayKey: string): string {
  return monthYearFmt.format(dayKeyToNoonUtc(dayKey));
}

export function formatWallClockTime(timeInput: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(timeInput);
  if (!match) return "";

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return "";

  return wallTimeFmt.format(new Date(Date.UTC(2000, 0, 1, hour, minute)));
}

function pacificParts(date: Date) {
  const parts = pacificDateTimePartsFmt.formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? NaN);

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

function partsAsUtcMs(parts: ReturnType<typeof pacificParts>): number {
  return Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
}

function sameParts(
  left: ReturnType<typeof pacificParts>,
  right: ReturnType<typeof pacificParts>
): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second
  );
}

/** `datetime-local` value in campus Pacific time (inverse of `parsePacificDateTimeInput`). */
export function formatPacificDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const parts = pacificParts(new Date(iso));
    if (
      !Number.isFinite(parts.year) ||
      !Number.isFinite(parts.month) ||
      !Number.isFinite(parts.day) ||
      !Number.isFinite(parts.hour) ||
      !Number.isFinite(parts.minute)
    ) {
      return "";
    }
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
  } catch {
    return "";
  }
}

export function parsePacificDateTimeInput(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const match = dateTimeInputRe.exec(value.trim());
  if (!match) return null;

  const target = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  };

  if (
    target.month < 1 ||
    target.month > 12 ||
    target.day < 1 ||
    target.day > 31 ||
    target.hour > 23 ||
    target.minute > 59 ||
    target.second > 59
  ) {
    return null;
  }

  const targetAsUtc = partsAsUtcMs(target);
  let utcMs = targetAsUtc;

  for (let i = 0; i < 3; i += 1) {
    const renderedAsUtc = partsAsUtcMs(pacificParts(new Date(utcMs)));
    const diff = targetAsUtc - renderedAsUtc;
    if (diff === 0) break;
    utcMs += diff;
  }

  const instant = new Date(utcMs);
  return sameParts(pacificParts(instant), target) ? instant.toISOString() : null;
}

/**
 * The instant the next Pacific day begins. Read from the calendar, not by
 * adding a day's milliseconds, so a DST change (a 23- or 25-hour day) moves it.
 * Midnight always exists in Pacific time: the clocks change at 2 AM.
 */
export function startOfNextPacificDay(now = new Date()): Date {
  return new Date(
    parsePacificDateTimeInput(`${addPacificDays(pacificTodayKey(now), 1)}T00:00`)!
  );
}

export function formatDay(iso: string): string {
  return fullDayFmt.format(new Date(iso));
}

export function formatDayShort(iso: string): string {
  return shortDayFmt.format(new Date(iso));
}

export function formatTime(iso: string): string {
  return timeFmt.format(new Date(iso)).toLowerCase().replace(/\s+/g, "");
}

export function formatTimeParts(iso: string): { time: string; period: string } {
  const formatted = timeFmt.format(new Date(iso));
  const [time, period = ""] = formatted.split(" ");
  return { time, period };
}

function isPacificMidnight(iso: string): boolean {
  const { hour, minute, second } = pacificParts(new Date(iso));
  return hour === 0 && minute === 0 && second === 0;
}

/**
 * "All day", or "All day through Oct 3" when the span covers several days;
 * null for an event with clock times. The pipeline stores an all-day
 * occurrence as Pacific midnight to the midnight after its last day.
 */
export function formatAllDay(startIso: string, endIso?: string): string | null {
  if (!endIso || Date.parse(endIso) <= Date.parse(startIso)) return null;
  if (!isPacificMidnight(startIso) || !isPacificMidnight(endIso)) return null;
  const lastDay = addPacificDays(pacificDayKey(endIso), -1);
  return lastDay === pacificDayKey(startIso)
    ? "All day"
    : `All day through ${formatPacificMonthDay(lastDay)}`;
}

export function formatTimeRange(startIso: string, endIso?: string): string {
  const allDay = formatAllDay(startIso, endIso);
  if (allDay) return allDay;
  const start = formatTime(startIso);
  if (!endIso) return start;
  return `${start} – ${formatTime(endIso)}`;
}

/**
 * An event's time line. "start" is the feed card's start time ("7:00 PM");
 * "span" is the whole span ("7:00pm – 9:00pm") for detail, share and
 * featured. Both read "All day" for an event without clock times. A deadline
 * reads as when it is due (sortAt), never as all day or as a span: a
 * date-only one ("apply by Sep 27") is due 11:59 PM that day.
 */
export function eventTimeLabel(
  event: Pick<CampusEvent, "contentKind" | "startsAt" | "endsAt" | "sortAt">,
  style: "start" | "span"
): string {
  const isDeadline = isDeadlineKind(event.contentKind);
  const startsAt = isDeadline ? event.sortAt : event.startsAt;
  const endsAt = isDeadline ? undefined : event.endsAt;
  if (style === "span") return formatTimeRange(startsAt, endsAt);
  const { time, period } = formatTimeParts(startsAt);
  return formatAllDay(startsAt, endsAt) ?? `${time} ${period}`;
}

export function formatUpcomingWeekLabel(count: number | null): string | null {
  if (count === null) return null;
  if (count === 0) return "nothing posted yet this week";
  if (count === 1) return "1 event this week";
  return `${count} events this week`;
}

export function relativeDay(iso: string): string {
  const today = Date.parse(`${pacificTodayKey()}T00:00:00Z`);
  const target = pacificMidnightMs(iso);
  const diffDays = Math.round((target - today) / MS_PER_DAY);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Tomorrow";
  if (diffDays > 1 && diffDays < 7) {
    return weekdayFmt.format(new Date(iso));
  }
  return formatDayShort(iso);
}
