import { EventsBrowser } from "@/components/events/EventsBrowser";
import { EventsFeedShell } from "@/components/events/EventsFeedShell";
import type { EventFeedQuery, FeedView } from "@/components/events/events-filters";
import { getEventsPage } from "@/lib/events";
import { getInitialFeedCounts } from "@/lib/events/initial-feed-counts";

/** The /events feed, in the view saved in the reader's cookie. */
export async function EventsFeedPage({
  initialFilters,
  initialView,
}: {
  initialFilters: EventFeedQuery;
  initialView: FeedView;
}) {
  const [initialPage, initialCounts] = await Promise.all([
    getEventsPage(initialFilters),
    getInitialFeedCounts(initialFilters),
  ]);

  return (
    <EventsFeedShell>
      <EventsBrowser
        events={initialPage.events}
        initialHasMore={initialPage.hasMore}
        initialCursor={initialPage.cursor}
        initialFilters={initialFilters}
        initialCounts={initialCounts}
        initialView={initialView}
      />
    </EventsFeedShell>
  );
}
