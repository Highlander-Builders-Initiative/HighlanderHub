"use client";

import { useMemo } from "react";
import { EventsLeftRail } from "./EventsLeftRail";
import { EventsRightRail } from "./EventsRightRail";
import { pacificTodayKey, startOfPacificMonthKey } from "@/lib/dates";
import { EMPTY_FACET_COUNTS, NO_FEED_FACETS } from "./events-filters";

/**
 * Placeholder for /events while an in-app link to it waits on its data
 * (EventsNavSkeleton). Direct loads never show it: they paint whole. The page
 * chrome that does not depend on data — masthead, Topics rail, mini calendar,
 * the day heading, the search bar — renders for real and in its final
 * position, so navigating to /events never shows a layout that then
 * rearranges itself. Only the feed
 * column's event rows are stubbed, because those are the part still in flight.
 *
 * Rails are inert (pointer-events-none) rather than absent: a control that
 * looks live but silently swallows a click is worse than one that is visibly
 * waiting. Bars and flyer slots shimmer (.skeleton in globals.css), the same
 * sweep a flyer's slot shows while its image loads.
 */

const noop = () => {};
const EMPTY_DAY_COUNTS = new Map<string, number>();

function Bar({ className }: { className: string }) {
  return <span aria-hidden className={`skeleton block rounded-full bg-ink/10 ${className}`} />;
}

/** One stubbed feed row, matched to EventCard's geometry. */
function EventRowSkeleton({ width }: { width: string }) {
  return (
    <div
      aria-hidden
      className="flex w-full min-w-0 gap-3 rounded-2xl border border-ink/10 bg-canvas p-4 sm:gap-5 sm:rounded-[20px] sm:py-3.5 sm:pl-[18px] sm:pr-3.5"
    >
      {/* Time, title, hosts, location, tags */}
      <div className="flex min-w-0 flex-1 flex-col">
        <Bar className="h-3.5 w-16" />
        <Bar className={`mt-3.5 h-5 sm:mt-2.5 ${width}`} />
        <div className="mt-3.5 flex items-center gap-2">
          <Bar className="h-4 w-4 shrink-0" />
          <Bar className="h-3.5 w-1/3" />
        </div>
        <Bar className="ml-6 mt-3 h-3.5 w-1/2" />
        <Bar className="mt-4 h-6 w-20 sm:mt-3 sm:h-5" />
      </div>

      {/* Flyer slot */}
      <span className="skeleton block aspect-[4/5] w-[clamp(80px,25vw,100px)] sm:w-[120px] shrink-0 rounded-lg bg-ink/[0.05]" />
    </div>
  );
}

const ROW_WIDTHS = ["w-3/4", "w-2/3", "w-5/6", "w-1/2"];

function DayGroupSkeleton({ rows }: { rows: number }) {
  return (
    <div className="mb-10 lg:mb-14">
      <div className="mb-3 flex h-9 items-center pb-2 lg:h-7 lg:pb-0">
        <Bar className="h-5 w-28" />
      </div>
      <div className="flex flex-col gap-3">
        {Array.from({ length: rows }).map((_, i) => (
          <EventRowSkeleton key={i} width={ROW_WIDTHS[i % ROW_WIDTHS.length]} />
        ))}
      </div>
    </div>
  );
}

export function EventsBrowserSkeleton() {
  const todayKey = useMemo(() => pacificTodayKey(), []);
  const monthCursor = useMemo(() => startOfPacificMonthKey(todayKey), [todayKey]);

  return (
    <section id="events" className="mx-auto max-w-7xl px-4 pb-20 sm:px-6">
      <div className="lg:grid lg:grid-cols-[208px_minmax(0,1fr)_312px] lg:gap-6 xl:gap-10">
        <aside
          aria-label="Browse events"
          className="hidden lg:sticky lg:top-0 lg:block lg:max-h-screen lg:self-start lg:overflow-y-auto lg:py-8"
        >
          <div className="pointer-events-none">
            <EventsLeftRail
              category="all"
              onCategoryChange={noop}
              facets={NO_FEED_FACETS}
              onFacetsChange={noop}
              counts={EMPTY_FACET_COUNTS}
              countsPending
            />
          </div>
        </aside>

        <div className="min-w-0 pt-4 sm:pt-7 lg:py-8" aria-busy="true">
          <header className="mb-3 lg:mb-5">
            <h1 className="font-display text-[2rem] font-bold leading-[1.05] tracking-[-0.04em] text-ink sm:text-[2.5rem]">
              Events
            </h1>
            <p className="mt-1 flex h-[21px] items-center">
              <Bar className="h-3 w-52" />
            </p>
          </header>

          {/* Filter bar: same sticky shell as the live feed, controls inert. */}
          <div className="sticky top-0 z-20 -mx-4 mb-2 lg:mb-5 bg-surface/80 px-4 py-2 backdrop-blur-xl sm:-mx-6 sm:px-6 lg:top-3 lg:mx-0 lg:bg-transparent lg:p-0 lg:backdrop-blur-none">
            <div className="event-search-bar pointer-events-none relative flex h-12 items-center gap-2 rounded-full p-1.5 lg:gap-3 lg:pl-4">
              <span className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-highlander/[0.09] px-3.5 text-[0.8125rem] font-semibold text-highlander/50 lg:hidden">
                <svg
                  aria-hidden
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-4 w-4"
                >
                  <path d="M3 6h18M6 12h12M10 18h4" />
                </svg>
                Filter
              </span>

              <div className="relative min-w-0 flex-1">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="pointer-events-none absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <div className="flex h-9 w-full items-center pl-7 text-base text-muted">
                  Search events or clubs
                </div>
              </div>
            </div>
          </div>

          {/* Like the live feed's count line: heard, not shown. */}
          <p className="sr-only" role="status">
            Loading events…
          </p>

          <div>
            <DayGroupSkeleton rows={3} />
            <DayGroupSkeleton rows={2} />
          </div>
        </div>

        <aside
          aria-label="Calendar and time filter"
          className="hidden lg:sticky lg:top-0 lg:block lg:max-h-screen lg:self-start lg:overflow-y-auto lg:py-8"
        >
          <div className="pointer-events-none">
            <EventsRightRail
              cursor={monthCursor}
              onCursorChange={noop}
              todayKey={todayKey}
              selectedKey={todayKey}
              onSelect={noop}
              countsByDay={EMPTY_DAY_COUNTS}
              isLoading
              dayWindow="all"
              onDayWindowChange={noop}
            />
          </div>
        </aside>
      </div>
    </section>
  );
}
