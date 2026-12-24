"use client";

import { useEffect, useState } from "react";
import type { EventFilterCountSource } from "@/types/events-feed";
import { fetchFilterCountSource } from "@/lib/events/api";

const RETRY_DELAY_MS = 3000;

/** The list the rail counts and club search reads; null until it arrives. */
export function useFilterCountSource(
  version: string,
  enabled: boolean
): EventFilterCountSource[] | null {
  const [source, setSource] = useState<EventFilterCountSource[] | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = (attemptsLeft: number) => {
      fetchFilterCountSource(version).then(
        (events) => {
          if (!cancelled) setSource(events);
        },
        () => {
          // The server's counts stay up meanwhile, so failing is quiet.
          if (cancelled || attemptsLeft === 0) return;
          retry = setTimeout(() => load(attemptsLeft - 1), RETRY_DELAY_MS);
        }
      );
    };
    load(2);
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [version, enabled]);

  return source;
}
