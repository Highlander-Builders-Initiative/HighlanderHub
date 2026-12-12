"use client";

import { LuChevronLeft, LuChevronRight } from "react-icons/lu";
import { useMemo } from "react";
import {
  addPacificDays,
  addPacificMonths,
  formatPacificMonth,
  pacificCalendarGridRange,
  pacificDayOfMonth,
  startOfPacificMonthKey,
} from "@/lib/dates";

const DAY_INITIALS = ["S", "M", "T", "W", "T", "F", "S"];

// Heat map: event count buckets to a single iris wash that deepens with the
// day's load. No category hue here, so a busy day reads as one calm signal
// instead of a row of competing dots. Empty days get no wash and fade to
// faint, so "nothing on" reads at a glance too.
function heatClass(count: number): string {
  if (count >= 6) return "bg-highlander/[0.2]";
  if (count >= 3) return "bg-highlander/[0.13]";
  if (count >= 1) return "bg-highlander/[0.07]";
  return "";
}

type Props = {
  cursor: string;
  onCursorChange: (next: string) => void;
  todayKey: string;
  selectedKey: string;
  onSelect: (dayKey: string) => void;
  countsByDay: Map<string, number>;
  isLoading: boolean;
  error?: boolean;
  onRetry?: () => void;
};

export function EventsMiniCalendar({
  cursor,
  onCursorChange,
  todayKey,
  selectedKey,
  onSelect,
  countsByDay,
  isLoading,
  error,
  onRetry,
}: Props) {
  const monthKey = cursor.slice(0, 7);

  const cells = useMemo(() => {
    const { start } = pacificCalendarGridRange(cursor);
    const all = Array.from({ length: 42 }, (_, i) => addPacificDays(start, i));
    // Render only as many weeks as the month needs. A fixed 6-row grid leaves a
    // fat gap of next-month days for short months (e.g. Feb 2026 starts on a
    // Sunday and ends in 4 rows); trim any trailing week with no in-month day.
    let lastInMonth = 0;
    for (let i = 0; i < all.length; i++) {
      if (all[i].slice(0, 7) === monthKey) lastInMonth = i;
    }
    const weeks = Math.ceil((lastInMonth + 1) / 7);
    return all.slice(0, weeks * 7);
  }, [cursor, monthKey]);

  const monthLabel = formatPacificMonth(cursor);

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="min-w-0 text-base font-semibold leading-tight text-ink">
          {monthLabel}
        </h2>
        <div className="flex items-center gap-0.5">
          {/* No slide between the nav buttons; the wash just appears under
              whichever is hovered (the sliding version read as janky here). */}
          <button
            type="button"
            onClick={() => onCursorChange(startOfPacificMonthKey(todayKey))}
            className="interactive-focus press inline-flex h-8 items-center rounded-md px-2 text-[0.8125rem] font-medium text-muted hover:bg-ink/[0.06] hover:text-ink coarse:h-11"
          >
            Today
          </button>
          <button
            type="button"
            onClick={() => onCursorChange(addPacificMonths(cursor, -1))}
            aria-label="Previous month"
            className="interactive-focus press inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-ink/[0.06] hover:text-ink coarse:h-11 coarse:w-11"
          >
            <LuChevronLeft aria-hidden className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => onCursorChange(addPacificMonths(cursor, 1))}
            aria-label="Next month"
            className="interactive-focus press inline-flex h-8 w-8 items-center justify-center rounded-md text-muted hover:bg-ink/[0.06] hover:text-ink coarse:h-11 coarse:w-11"
          >
            <LuChevronRight aria-hidden className="h-4 w-4" />
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mb-3 text-sm text-muted">
          Couldn’t load this month.{' '}
          <button type="button" onClick={onRetry} className="interactive-focus underline active:opacity-70">
            Retry calendar
          </button>
        </p>
      )}
      <div
        aria-busy={isLoading}
        className={`transition-opacity duration-[250ms] ease-out-expo ${
          isLoading ? "opacity-60" : "opacity-100"
        }`}
      >
        <div className="grid grid-cols-7 text-center">
          {DAY_INITIALS.map((d, i) => (
            <span
              key={i}
              aria-hidden
              className="pb-2 text-xs font-medium text-muted"
            >
              {d}
            </span>
          ))}
        </div>

        <div className="grid grid-cols-7 gap-y-1">
          {cells.map((key) => {
            const inMonth = key.slice(0, 7) === monthKey;
            const isToday = key === todayKey;
            const isSelected = key === selectedKey;
            const count = countsByDay.get(key) ?? 0;
            // Heat only paints the focused month; adjacent-month days stay
            // quiet so the eye holds on the current grid. While the month
            // loads its counts are unknown, so its days sit neutral.
            const heat = !isLoading && !error && inMonth ? heatClass(count) : "";
            const dayText = !isLoading && !error && count === 0 ? "text-faint" : "text-ink";

            return (
              <button
                type="button"
                key={key}
                onClick={() => onSelect(key)}
                aria-label={`Jump to ${key}, ${
                  isLoading || error ? "event count unavailable" : count === 0 ? "no events" : `${count} ${count === 1 ? "event" : "events"}`
                }`}
                aria-pressed={isSelected}
                className={[
                  "interactive-focus press relative mx-auto flex h-9 w-9 items-center justify-center rounded-lg text-[0.8125rem] coarse:h-11 coarse:w-full coarse:max-w-11",
                  isSelected
                    ? "bg-highlander font-semibold text-canvas"
                    : inMonth
                      ? `${dayText} ${heat ? `${heat} hover:bg-highlander/[0.28]` : "hover:bg-ink/[0.04]"}`
                      : "text-muted/45 hover:bg-ink/[0.04]",
                ].join(" ")}
              >
                <span
                  className={[
                    "leading-none tabular-nums",
                    isToday && !isSelected ? "font-semibold underline underline-offset-[3px] decoration-1" : "",
                  ].join(" ")}
                >
                  {pacificDayOfMonth(key)}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
