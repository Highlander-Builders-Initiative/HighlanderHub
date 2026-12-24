"use client";

import { useRef } from "react";
import { useDialogFocusTrap } from "@/components/ui/useDialogFocusTrap";
import { useSheetSwipeDismiss } from "@/components/ui/useSheetSwipeDismiss";
import { EventCategoryFilter } from "./EventCategoryFilter";
import { EventDayWindowFilter } from "./EventDayWindowFilter";
import { EventFeedSwitches } from "./EventFeedSwitches";
import { EventHostGroupFilter } from "./EventHostGroupFilter";
import { EventsMiniCalendar } from "./EventsMiniCalendar";
import {
  type CategoryValue,
  type DayWindow,
  type EventFacetCounts,
  type EventFeedFacets,
} from "./events-filters";

type Props = {
  open: boolean;
  onClose: () => void;
  category: CategoryValue;
  onCategoryChange: (cat: CategoryValue) => void;
  facets: EventFeedFacets;
  onFacetsChange: (next: Partial<EventFeedFacets>) => void;
  counts: EventFacetCounts;
  countsPending: boolean;
  dayWindow: DayWindow;
  onDayWindowChange: (next: DayWindow) => void;
  cursor: string;
  onCursorChange: (next: string) => void;
  todayKey: string;
  selectedKey: string;
  onSelect: (dayKey: string) => void;
  countsByDay: Map<string, number>;
  isLoading: boolean;
  error?: boolean;
  onRetry?: () => void;
  onClear: () => void;
  hasActiveFilters: boolean;
  resultCount: number;
};

export function EventsMobileFilterSheet({
  open,
  onClose,
  category,
  onCategoryChange,
  facets,
  onFacetsChange,
  counts,
  countsPending,
  dayWindow,
  onDayWindowChange,
  cursor,
  onCursorChange,
  todayKey,
  selectedKey,
  onSelect,
  countsByDay,
  isLoading,
  error,
  onRetry,
  onClear,
  hasActiveFilters,
  resultCount,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);

  useDialogFocusTrap({ active: open, panelRef, onClose });
  useSheetSwipeDismiss({
    active: open,
    panelRef,
    scrollerRef,
    backdropRef,
    onDismiss: onClose,
  });

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Filter events"
      className="fixed inset-0 z-50 flex flex-col justify-end lg:hidden"
    >
      {/* Backdrop */}
      <button
        ref={backdropRef}
        type="button"
        aria-label="Close filters"
        onClick={onClose}
        className="absolute inset-0 bg-scrim/40 transition-opacity dark:bg-scrim/60"
        tabIndex={-1}
      />

      {/* Sheet */}
      <div
        ref={panelRef}
        tabIndex={-1}
        className="filter-sheet relative flex max-h-[88dvh] flex-col rounded-t-2xl bg-canvas shadow-sheet"
      >
        <div className="flex items-center justify-between border-b border-ink/10 px-5 py-3">
          <h2 className="font-display text-xl font-semibold tracking-tight text-ink">
            Filter events
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close filters"
            className="interactive-focus press hit-area relative inline-flex h-9 w-9 items-center justify-center rounded-md text-muted hover:bg-ink/[0.04] hover:text-ink"
          >
            <svg
              aria-hidden
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-5 w-5"
            >
              <path d="M6 6l12 12M6 18 18 6" />
            </svg>
          </button>
        </div>

        <div
          ref={scrollerRef}
          className="flex-1 overflow-y-auto overscroll-contain px-5 py-5"
        >
          <div>
            <p className="pb-2 text-[0.9375rem] font-semibold text-ink">Topics</p>
            <EventCategoryFilter
              layout="grid"
              category={category}
              onCategoryChange={onCategoryChange}
              counts={counts.categories}
              countsPending={countsPending}
            />
            <div className="mt-1.5">
              <EventFeedSwitches
                layout="grid"
                facets={facets}
                onFacetsChange={onFacetsChange}
                counts={counts}
                countsPending={countsPending}
              />
            </div>
          </div>

          <div className="mt-6">
            <p className="pb-2 text-[0.9375rem] font-semibold text-ink">Hosted by</p>
            <EventHostGroupFilter
              layout="grid"
              hostGroup={facets.hostGroup}
              onHostGroupChange={(hostGroup) => onFacetsChange({ hostGroup })}
              counts={counts.hostGroups}
              countsPending={countsPending}
            />
          </div>

          <div className="mt-6">
            <p className="pb-2 text-[0.9375rem] font-semibold text-ink">When</p>
            <EventDayWindowFilter
              layout="sheet"
              dayWindow={dayWindow}
              onDayWindowChange={onDayWindowChange}
            />
          </div>

          <div className="mt-6">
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

        <div className="flex items-center justify-between gap-3 border-t border-ink/10 px-5 py-3">
          <button
            type="button"
            onClick={onClear}
            disabled={!hasActiveFilters}
            className="interactive-focus press inline-flex min-h-11 items-center text-[0.875rem] font-medium text-ink underline-offset-4 hover:underline disabled:opacity-40 disabled:no-underline"
          >
            Clear filters
          </button>
          <button
            type="button"
            onClick={onClose}
            className="interactive-focus press inline-flex min-h-11 items-center rounded-lg bg-highlander px-5 py-2 text-[0.875rem] font-medium tabular-nums text-canvas hover:opacity-85"
          >
            {countsPending
              ? "Show events"
              : `Show ${resultCount} ${resultCount === 1 ? "event" : "events"}`}
          </button>
        </div>
      </div>

      <style jsx>{`
        /* Fades in; where motion is welcome it slides up from the edge. */
        .filter-sheet {
          animation: sheet-fade 200ms var(--ease-out) both;
        }
        @media (prefers-reduced-motion: no-preference) {
          .filter-sheet {
            animation: sheet-up 280ms var(--ease-out) both;
          }
        }
        @keyframes sheet-fade {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }
        @keyframes sheet-up {
          from {
            transform: translateY(100%);
            opacity: 0.5;
          }
          to {
            transform: translateY(0);
            opacity: 1;
          }
        }
      `}</style>
    </div>
  );
}
