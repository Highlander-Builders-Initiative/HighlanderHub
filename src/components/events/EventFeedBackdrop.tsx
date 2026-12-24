"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { EventsBrowser } from "@/components/events/EventsBrowser";
import { EventsBrowserSkeleton } from "@/components/events/EventsBrowserSkeleton";
import { EventsFeedShell } from "@/components/events/EventsFeedShell";
import { feedStartFromJson, type FeedStart } from "@/lib/events/feed-start";

const subscribe = () => () => {};

/**
 * The feed behind a directly opened event. On the server only the page
 * surface and masthead render (crawlers never see or use the covered feed).
 * In the browser, hydration immediately shows the feed's outline and loads the
 * feed from one CDN-cached response shared across all events.
 */
export function EventFeedBackdrop() {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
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

  return (
    <EventsFeedShell bare={!mounted}>
      {mounted ? (
        start ? (
          <EventsBrowser
            backdrop
            events={start.page.events}
            initialHasMore={start.page.hasMore}
            initialCursor={start.page.cursor}
            initialCounts={start.initialCounts}
          />
        ) : (
          <div className="[&_.skeleton]:before:hidden">
            <EventsBrowserSkeleton />
          </div>
        )
      ) : null}
    </EventsFeedShell>
  );
}
