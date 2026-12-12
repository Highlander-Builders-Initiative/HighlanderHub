"use client";

import { AnimatedBackground } from "@/components/core/animated-background";
import { DAY_WINDOWS, type DayWindow } from "./events-filters";

type EventDayWindowFilterProps = {
  layout: "rail" | "sheet";
  dayWindow: DayWindow;
  onDayWindowChange: (next: DayWindow) => void;
};

const TEXT_SIZE_CLASS = {
  rail: "text-[0.75rem]",
  sheet: "text-[0.8125rem]",
} as const;

export function EventDayWindowFilter({
  layout,
  dayWindow,
  onDayWindowChange,
}: EventDayWindowFilterProps) {
  return (
    <div
      className="flex w-full rounded-xl border border-ink/10 bg-canvas p-1"
      role="group"
      aria-label="Filter events by time window"
    >
      <AnimatedBackground
        defaultValue={dayWindow}
        onValueChange={(id) => {
          if (id) onDayWindowChange(id as DayWindow);
        }}
        // Selection only (no hover-follow): the thumb sits on the chosen window.
        className="rounded-lg bg-ink/10"
      >
        {DAY_WINDOWS.map((w) => {
          const active = dayWindow === w.value;
          return (
            <button
              key={w.value}
              data-id={w.value}
              type="button"
              aria-pressed={active}
              className={`interactive-focus press flex-1 rounded-lg py-2 font-medium coarse:min-h-11 ${
                TEXT_SIZE_CLASS[layout]
              } ${active ? "text-ink" : "text-muted hover:text-ink"}`}
            >
              {w.label}
            </button>
          );
        })}
      </AnimatedBackground>
    </div>
  );
}
