"use client";

import { useEffect, useState } from "react";
import { EventsBrowser } from "@/components/events/EventsBrowser";
import { EventsBrowserSkeleton } from "@/components/events/EventsBrowserSkeleton";
import { feedStartFromJson, type FeedStart } from "@/lib/events/feed-start";

/**
 * The feed behind a directly opened event. The browser loads it, from one
 * response the CDN shares between all events, so the event's own page stays
 * small for the crawlers that make up most of its visits. Until it arrives,
 * and if it never does, the feed's outline holds the same layout.
 */
export function EventFeedBackdrop() {
  const [start, setStart] = useState<FeedStart | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/events/feed", { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((json) => setStart(feedStartFromJson(json)))
      // A covered feed is not worth an error; closing the card loads /events.
      .catch(() => {});
    return () => controller.abort();
  }, []);

  if (!start) {
    return (
      <div className="[&_.skeleton]:before:hidden">
        <EventsBrowserSkeleton />
      </div>
    );
  }
  return (
    <EventsBrowser
      backdrop
      events={start.page.events}
      initialHasMore={start.page.hasMore}
      initialCursor={start.page.cursor}
      initialCounts={start.initialCounts}
    />
  );
}
