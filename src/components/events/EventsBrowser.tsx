"use client";

import {
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import type { CampusEvent } from "@/types/event";
import type { EventFeedCursor, InitialFeedCounts } from "@/types/events-feed";
import { EventsLeftRail } from "./EventsLeftRail";
import { EventsRightRail } from "./EventsRightRail";
import { EventsMobileFilterSheet } from "./EventsMobileFilterSheet";
import { EventsFeedColumn } from "./EventsFeedColumn";
import {
  pacificCalendarGridRange,
  pacificTodayKey,
  startOfPacificMonthKey,
} from "@/lib/dates";
import { track } from "@/lib/analytics";
import { getClubs } from "@/lib/clubs";
import { saveEventFeedSnapshot } from "@/lib/events/feed-session";
import { fetchEventsPage } from "@/lib/events/api";
import {
  DEFAULT_EVENT_FEED_QUERY,
  FEED_VIEW_COOKIE,
  NO_FEED_FACETS,
  eventFeedQueriesEqual,
  eventsFeedHref,
  readEventFeedQuery,
  type CategoryValue,
  type DayWindow,
  type EventFeedFacets,
  type EventFeedQuery,
  type FeedView,
} from "./events-filters";
import { useCalendarMonthEvents } from "./useCalendarMonthEvents";
import { useFilterCountSource } from "./useFilterCountSource";
import { useEventFeedFilters } from "./useEventFeedFilters";
import { useEventFeedRestore } from "./useEventFeedRestore";
import { useEventFeedNavigation } from "./useEventFeedNavigation";
import type { EventFeedRestorePatch } from "@/lib/events/feed-restore";

export type EventsBrowserInitialFilters = EventFeedQuery;

const DEFAULT_INITIAL_FILTERS: EventsBrowserInitialFilters = DEFAULT_EVENT_FEED_QUERY;

type EventsBrowserProps = {
  events: CampusEvent[];
  initialHasMore?: boolean;
  initialCursor?: EventFeedCursor | null;
  initialFilters?: EventsBrowserInitialFilters;
  /** Counted on the server for initialFilters; the lists load after. */
  initialCounts: InitialFeedCounts;
  /** Covered by an event's card: nobody can filter it, so the server's counts
   *  are enough and the two full lists are not loaded. */
  backdrop?: boolean;
  /** The reader's saved feed view, from the feed-view cookie. */
  initialView?: FeedView;
};

export function EventsBrowser({
  events,
  initialHasMore = false,
  initialCursor = null,
  initialFilters = DEFAULT_INITIAL_FILTERS,
  initialCounts,
  backdrop = false,
  initialView = "cards",
}: EventsBrowserProps) {
  const router = useRouter();
  const pathname = usePathname();
  const filterCountSource = useFilterCountSource(initialCounts.countsVersion, !backdrop);

  const [category, setCategory] = useState<CategoryValue>(
    initialFilters.category
  );
  const [query, setQuery] = useState(initialFilters.query);
  const [dayWindow, setDayWindow] = useState<DayWindow>(
    initialFilters.dayWindow
  );
  const [facets, setFacets] = useState<EventFeedFacets>(() => ({
    freeFood: initialFilters.freeFood,
    deadlines: initialFilters.deadlines,
    hostGroup: initialFilters.hostGroup,
  }));
  const [loadedEvents, setLoadedEvents] = useState(events);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [cursor, setCursor] = useState(initialCursor);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [view, setView] = useState<FeedView>(initialView);
  // The query the loaded pages were fetched with; their cursor belongs to it.
  const [pageFilters, setPageFilters] = useState<EventFeedQuery>(initialFilters);
  const pageFiltersRef = useRef(pageFilters);
  useLayoutEffect(() => {
    pageFiltersRef.current = pageFilters;
  }, [pageFilters]);
  // The first-page request for a newer query, if one is in flight. Each
  // request takes the next id; a response whose id is no longer current is
  // dropped.
  const firstPageRequestRef = useRef<EventFeedQuery | null>(null);
  const firstPageRequestIdRef = useRef(0);
  const clubs = useMemo(() => getClubs(filterCountSource ?? []), [filterCountSource]);

  const todayKey = useMemo(() => pacificTodayKey(), []);
  const [calendarCursor, setCalendarCursor] = useState<string>(() =>
    startOfPacificMonthKey(todayKey)
  );
  const calendarRange = useMemo(
    () => pacificCalendarGridRange(calendarCursor),
    [calendarCursor]
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- page data is an external input into local feed state
    setLoadedEvents(events);
    setHasMore(initialHasMore);
    setCursor(initialCursor);
  }, [events, initialHasMore, initialCursor]);

  // A new server render of the page (a link onto the feed) brings the first
  // page for its own query.
  const serverEventsRef = useRef(events);
  useEffect(() => {
    if (serverEventsRef.current === events) return;
    serverEventsRef.current = events;
    // It supersedes a first page still in flight, as a navigation would.
    firstPageRequestIdRef.current += 1;
    firstPageRequestRef.current = null;
    setPageFilters(initialFilters);
  }, [events, initialFilters]);

  const applyRestore = useCallback((patch: EventFeedRestorePatch) => {
    if (patch.category !== undefined) {
      setCategory(patch.category);
    }
    if (patch.query !== undefined) {
      setQuery(patch.query);
    }
    if (patch.dayWindow !== undefined) {
      setDayWindow(patch.dayWindow);
    }
    const { freeFood, deadlines, hostGroup } = patch;
    if (freeFood !== undefined || deadlines !== undefined || hostGroup !== undefined) {
      setFacets((current) => ({
        freeFood: freeFood ?? current.freeFood,
        deadlines: deadlines ?? current.deadlines,
        hostGroup: hostGroup ?? current.hostGroup,
      }));
    }
    if (patch.loadedEvents !== undefined) {
      setLoadedEvents(patch.loadedEvents);
    }
    // A snapshot's list comes with the query it was loaded for.
    if (patch.loadedEvents !== undefined && patch.category !== undefined) {
      const listFilters: EventFeedQuery = {
        category: patch.category,
        query: (patch.query ?? "").trim(),
        dayWindow: patch.dayWindow ?? "all",
        freeFood: patch.freeFood ?? false,
        deadlines: patch.deadlines ?? false,
        hostGroup: patch.hostGroup ?? "all",
      };
      setPageFilters(listFilters);
    }
    if (patch.hasMore !== undefined) {
      setHasMore(patch.hasMore);
    }
    if (patch.cursor !== undefined) {
      setCursor(patch.cursor);
    }
  }, []);

  const { calendarEvents, isCalendarLoading, calendarError, retryCalendar } = useCalendarMonthEvents({
    initialMonth: initialCounts.calendar,
    skipInitialMonth: backdrop,
    calendarRange,
  });

  const serverCounts = useMemo(
    () => ({ ...initialCounts, filters: initialFilters }),
    [initialCounts, initialFilters]
  );

  const isRestoring = useEventFeedRestore({
    events,
    initialHasMore,
    initialCursor,
    pageFilters: initialFilters,
    applyRestore,
  });

  useEffect(() => {
    // The feed stays mounted under intercepted event routes. Only the feed
    // URL owns its snapshot; background updates must not overwrite it.
    if (isRestoring || pathname !== "/events") return;
    // A restore labels the rows with the snapshot's filters and skips the
    // request for them, so a snapshot is only taken while the selected
    // filters are the ones the rows and cursor were loaded for: not while a
    // newer selection's first page is in flight. Its path is those filters'
    // URL, which is the address bar once the URL write lands.
    const selected: EventFeedQuery = { category, query, dayWindow, ...facets };
    if (!eventFeedQueriesEqual(selected, pageFilters)) return;
    saveEventFeedSnapshot({
      path: eventsFeedHref(pageFilters),
      scrollY: window.scrollY,
      events: loadedEvents,
      hasMore,
      cursor,
      category,
      query,
      dayWindow,
      ...facets,
      loadedCount: loadedEvents.length,
    }, true);
  }, [loadedEvents, hasMore, cursor, category, query, dayWindow, facets, pageFilters, isRestoring, pathname]);

  const {
    trimmedQuery,
    activeFilters,
    emptyCopy,
    filtered,
    counts,
    countsPending,
    hasDayCounts,
    feedTotal,
    matchingTotal,
    grouped,
    dayKeys,
    countsByDay,
    hasActiveFilters,
    resultsLabel,
    activeFilterCount,
  } = useEventFeedFilters({
    loadedEvents,
    filterCountSource,
    calendarEvents: isCalendarLoading ? null : calendarEvents,
    category,
    query,
    dayWindow,
    ...facets,
    todayKey,
    initial: serverCounts,
  });

  // The server's day counts cover the month it rendered, no other.
  const showsServerDays =
    hasDayCounts && calendarRange.start === initialCounts.calendar.start;
  const calendarWaits = isCalendarLoading && !showsServerDays;

  const feedFilters = useMemo<EventFeedQuery>(
    () => ({ category, query: trimmedQuery, dayWindow, ...facets }),
    [category, trimmedQuery, dayWindow, facets]
  );

  // Load the first page for a newly chosen query from /api/events, the same
  // JSON the feed pages through. A newer selection drops an older request's
  // response, and choosing the loaded query again needs no request at all.
  // If the JSON route fails, the server renders the page instead.
  const loadFirstPage = useCallback(
    (next: EventFeedQuery) => {
      const inFlight = firstPageRequestRef.current;
      if (inFlight && eventFeedQueriesEqual(inFlight, next)) return;
      const id = (firstPageRequestIdRef.current += 1);
      if (eventFeedQueriesEqual(pageFiltersRef.current, next)) {
        firstPageRequestRef.current = null;
        return;
      }
      firstPageRequestRef.current = next;
      const isCurrent = () => firstPageRequestIdRef.current === id;
      fetchEventsPage(null, undefined, next).then(
        (page) => {
          if (!isCurrent()) return;
          firstPageRequestRef.current = null;
          setLoadedEvents(page.events);
          setHasMore(page.hasMore);
          setCursor(page.cursor);
          setLoadError("");
          setPageFilters(next);
        },
        () => {
          if (!isCurrent()) return;
          firstPageRequestRef.current = null;
          if (window.location.pathname === "/events") {
            router.replace(eventsFeedHref(next), { scroll: false });
          }
        }
      );
    },
    [router]
  );

  // Mirror the active filter state to the URL via ?cat=&q=&when=&food=
  // &deadlines=&host=. Replaces the history entry in place, so each
  // keystroke / chip click does not push one; deep links survive, the back
  // button doesn't. Nothing renders on the server for it (loadFirstPage
  // fetches the list). Next folds the write into its router, so usePathname
  // and its history entry follow; a null state lets it copy its own state.
  const writeFiltersToUrl = useCallback(
    (next: EventFeedQuery) => {
      if (window.location.pathname !== "/events") return;
      const href = eventsFeedHref(next);
      if (href !== `${window.location.pathname}${window.location.search}`) {
        window.history.replaceState(null, "", href);
      }
      loadFirstPage(next);
    },
    [loadFirstPage]
  );

  // Category, day-window and the other rail filters are discrete clicks;
  // write the URL immediately so a chip toggle is shareable the same frame it
  // lands.
  useEffect(() => {
    if (isRestoring || pathname !== "/events") return;
    writeFiltersToUrl({ category, query: trimmedQuery, dayWindow, ...facets });
    // trimmedQuery is intentionally excluded: text input shares the 600ms
    // debouncer below, which writes the URL and fires analytics together.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, dayWindow, facets, isRestoring, writeFiltersToUrl, pathname]);

  // Search input piggybacks on the existing 600ms debouncer that gates the
  // events_search analytics ping; one timer writes the URL and fires the ping
  // together, so we never thrash the address bar mid-keystroke. The timer
  // writes the current filters: a chip clicked while it is pending restarts
  // it, so it can't put the pre-click filters back in the URL.
  const lastTrackedQuery = useRef(initialFilters.query.trim());
  useEffect(() => {
    if (isRestoring || pathname !== "/events") return;
    if (trimmedQuery === lastTrackedQuery.current) return;
    const t = setTimeout(() => {
      writeFiltersToUrl(feedFilters);
      if (trimmedQuery.length > 0) {
        track("events_search", { query_length: trimmedQuery.length });
      }
      lastTrackedQuery.current = trimmedQuery;
    }, 600);
    return () => clearTimeout(t);
  }, [feedFilters, trimmedQuery, isRestoring, writeFiltersToUrl, pathname]);

  // The router can bring back a feed rendered for other filters than its
  // URL's: the URL was replaced in place after that render. The URL wins.
  useLayoutEffect(() => {
    if (window.location.pathname !== "/events") return;
    const params = new URLSearchParams(window.location.search);
    const fromUrl = readEventFeedQuery((key) => params.get(key));
    if (eventFeedQueriesEqual(fromUrl, initialFilters)) return;
    lastTrackedQuery.current = fromUrl.query.trim();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address bar is an external input, read once after hydration
    setCategory(fromUrl.category);
    setQuery(fromUrl.query);
    setDayWindow(fromUrl.dayWindow);
    setFacets({
      freeFood: fromUrl.freeFood,
      deadlines: fromUrl.deadlines,
      hostGroup: fromUrl.hostGroup,
    });
    // Mount only: it reconciles the first render with the address bar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const clearFilters = useCallback(() => {
    setCategory("all");
    setQuery("");
    setDayWindow("all");
    setFacets(NO_FEED_FACETS);
    track("events_clear_filters", {});
  }, []);

  const closeMobileSheet = useCallback(() => {
    setMobileSheetOpen(false);
  }, []);

  const handleCategory = useCallback((next: CategoryValue) => {
    setCategory(next);
    track("events_filter", { category: next });
  }, []);

  const handleDayWindow = useCallback((next: DayWindow) => {
    setDayWindow(next);
    track("events_day_window", { window: next });
  }, []);

  const handleFacets = useCallback((next: Partial<EventFeedFacets>) => {
    setFacets((current) => ({ ...current, ...next }));
    if (next.freeFood !== undefined) track("events_free_food", { on: next.freeFood });
    if (next.deadlines !== undefined) track("events_deadlines", { on: next.deadlines });
    if (next.hostGroup !== undefined) track("events_host_group", { group: next.hostGroup });
  }, []);

  const clearCategory = useCallback(() => {
    handleCategory("all");
  }, [handleCategory]);

  const clearDayWindow = useCallback(() => {
    handleDayWindow("all");
  }, [handleDayWindow]);

  const clearQuery = useCallback(() => {
    setQuery("");
  }, []);

  const {
    loadMoreRef,
    dayHeaderRefs,
    daySectionRefs,
    observedDayKey,
    pastFirstDayHeading,
    hideLoadMoreHint,
    handleCalendarSelect,
    loadMore,
  } = useEventFeedNavigation({
    active: pathname === "/events",
    loadedEvents,
    setLoadedEvents,
    calendarEvents,
    calendarStart: calendarRange.start,
    dayKeys,
    todayKey,
    hasMore,
    setHasMore,
    cursor,
    setCursor,
    isLoadingMore,
    setIsLoadingMore,
    loadError,
    setLoadError,
    isRestoring,
    isCalendarLoading,
    setCalendarCursor,
    feedFilters,
    pageFilters,
  });

  const handleViewChange = useCallback((next: FeedView) => {
    setView(next);
    // A per-reader preference, read on the server so the next visit paints
    // straight into it. Scoped to the feed's path.
    document.cookie = `${FEED_VIEW_COOKIE}=${next}; path=/events; max-age=31536000; samesite=lax`;
    track("events_view", { view: next });
  }, []);

  const openMobileFilters = useCallback(() => {
    setMobileSheetOpen(true);
  }, []);

  return (
    <section id="events" className="mx-auto max-w-7xl px-4 pb-20 sm:px-6">
      <div className="lg:grid lg:grid-cols-[208px_minmax(0,1fr)_312px] lg:gap-6 xl:gap-10">
        <aside
          aria-label="Browse events"
          className="hidden lg:sticky lg:top-0 lg:block lg:max-h-screen lg:self-start lg:overflow-y-auto lg:py-8"
        >
          <EventsLeftRail
            category={category}
            onCategoryChange={handleCategory}
            facets={facets}
            onFacetsChange={handleFacets}
            counts={counts}
            countsPending={countsPending}
          />
        </aside>

        <EventsFeedColumn
          summary={initialCounts}
          upcomingTotal={feedTotal}
          query={query}
          clubs={clubs}
          onQueryChange={setQuery}
          onOpenMobileFilters={openMobileFilters}
          activeFilterCount={activeFilterCount}
          resultsLabel={resultsLabel}
          activeFilters={activeFilters}
          emptyCopy={emptyCopy}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={clearFilters}
          onClearCategory={clearCategory}
          onClearDayWindow={clearDayWindow}
          onClearQuery={clearQuery}
          onFacetsChange={handleFacets}
          todayKey={todayKey}
          observedDayKey={observedDayKey}
          showObservedDay={pastFirstDayHeading}
          view={view}
          onViewChange={handleViewChange}
          dayKeys={dayKeys}
          grouped={grouped}
          loadedCount={loadedEvents.length}
          loadMoreRef={loadMoreRef}
          hasMore={hasMore}
          hideLoadMoreHint={hideLoadMoreHint}
          loadError={loadError}
          isLoadingMore={isLoadingMore}
          onLoadMore={loadMore}
          dayHeaderRefs={dayHeaderRefs}
          daySectionRefs={daySectionRefs}
        />

        <aside
          aria-label="Calendar and time filter"
          className="hidden lg:sticky lg:top-0 lg:block lg:max-h-screen lg:self-start lg:overflow-y-auto lg:py-8"
        >
          <EventsRightRail
            cursor={calendarCursor}
            onCursorChange={setCalendarCursor}
            todayKey={todayKey}
            selectedKey={observedDayKey}
            onSelect={handleCalendarSelect}
            countsByDay={countsByDay}
            isLoading={calendarWaits}
            error={calendarError}
            onRetry={retryCalendar}
            dayWindow={dayWindow}
            onDayWindowChange={handleDayWindow}
          />
        </aside>
      </div>

      <EventsMobileFilterSheet
        open={mobileSheetOpen}
        onClose={closeMobileSheet}
        category={category}
        onCategoryChange={handleCategory}
        facets={facets}
        onFacetsChange={handleFacets}
        counts={counts}
        countsPending={countsPending}
        dayWindow={dayWindow}
        onDayWindowChange={handleDayWindow}
        cursor={calendarCursor}
        onCursorChange={setCalendarCursor}
        todayKey={todayKey}
        selectedKey={observedDayKey}
        onSelect={(dayKey) => {
          handleCalendarSelect(dayKey);
          setMobileSheetOpen(false);
        }}
        countsByDay={countsByDay}
        isLoading={calendarWaits}
        error={calendarError}
        onRetry={retryCalendar}
        onClear={clearFilters}
        hasActiveFilters={hasActiveFilters}
        resultCount={matchingTotal}
      />
    </section>
  );
}
