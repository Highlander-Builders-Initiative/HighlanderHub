"use client";

import { FallbackImage } from "@/components/ui/FallbackImage";
import day from "@/components/home/campus-skyline-day.webp";
import night from "@/components/home/campus-skyline-night.webp";
import { EventDayWindowFilter } from "./EventDayWindowFilter";
import { EventsMiniCalendar } from "./EventsMiniCalendar";
import type { DayWindow } from "./events-filters";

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
  dayWindow: DayWindow;
  onDayWindowChange: (next: DayWindow) => void;
};

export function EventsRightRail({
  cursor,
  onCursorChange,
  todayKey,
  selectedKey,
  onSelect,
  countsByDay,
  isLoading,
  error,
  onRetry,
  dayWindow,
  onDayWindowChange,
}: Props) {
  return (
    <div>
      <div className="rounded-2xl border border-ink/10 bg-canvas">
        <div aria-hidden className="overflow-clip rounded-t-2xl bg-gradient-to-b from-[#d9ebf8] to-[#fff4da] dark:from-[#18233f] dark:to-[#576789]">
          <FallbackImage src={day} alt="" width={310} height={115} className="h-auto w-full dark:hidden" />
          <FallbackImage src={night} alt="" width={310} height={115} className="hidden h-auto w-full dark:block dark:brightness-75" />
        </div>
        <div className="p-4">
          <EventsMiniCalendar
            cursor={cursor}
            onCursorChange={onCursorChange}
            todayKey={todayKey}
            selectedKey={selectedKey}
            onSelect={onSelect}
            countsByDay={countsByDay}
            isLoading={isLoading}
            error={error}
            onRetry={onRetry}
          />
        </div>
      </div>

      <p className="mt-5 pb-3 text-[0.9375rem] font-semibold text-ink">When</p>
      <EventDayWindowFilter
        layout="rail"
        dayWindow={dayWindow}
        onDayWindowChange={onDayWindowChange}
      />
    </div>
  );
}
