"use client";

import { useCallback, useEffect, useState } from "react";
import type { CampusEvent } from "@/types/event";
import type { InitialFeedCounts } from "@/types/events-feed";
import { fetchCalendarEvents } from "@/lib/events/api";

type CalendarRange = { start: string; end: string };
type UseCalendarMonthEventsArgs = {
  /** The month the page was rendered for; its request names the version. */
  initialMonth: InitialFeedCounts["calendar"];
  /** The server's day counts are enough for that month (a covered feed). */
  skipInitialMonth?: boolean;
  calendarRange: CalendarRange;
};
const EMPTY_EVENTS: CampusEvent[] = [];

type MonthState = {
  key: string;
  status: "loading" | "success" | "error";
  events: CampusEvent[];
};

export function useCalendarMonthEvents({
  initialMonth,
  skipInitialMonth = false,
  calendarRange,
}: UseCalendarMonthEventsArgs) {
  const key = `${calendarRange.start}:${calendarRange.end}`;
  const onInitialMonth = key === `${initialMonth.start}:${initialMonth.end}`;
  const version = onInitialMonth ? initialMonth.version : "";
  const skip = skipInitialMonth && onInitialMonth;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MonthState>({ key, status: "loading", events: [] });
  const retryCalendar = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (skip) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starting an external range request
    setState({ key, status: "loading", events: [] });
    fetchCalendarEvents(calendarRange.start, calendarRange.end, version)
      .then((events) => {
        if (!cancelled) setState({ key, status: "success", events });
      })
      .catch(() => {
        if (!cancelled) setState({ key, status: "error", events: [] });
      });
    return () => { cancelled = true; };
  }, [key, calendarRange.start, calendarRange.end, version, skip, attempt]);

  const current = state.key === key;
  return {
    calendarEvents: current && state.status === "success" ? state.events : EMPTY_EVENTS,
    isCalendarLoading: !current || state.status === "loading",
    calendarError: current && state.status === "error",
    retryCalendar,
  };
}
