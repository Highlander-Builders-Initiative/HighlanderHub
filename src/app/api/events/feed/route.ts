import { NextResponse } from "next/server";
import { DEFAULT_EVENT_FEED_QUERY } from "@/components/events/events-filters";
import { getEventsPage } from "@/lib/events";
import { SITE_EVENTS_CACHE, eventsCacheControl } from "@/lib/events/cache-control";
import { feedStartToJson } from "@/lib/events/feed-start";
import { getInitialFeedCounts } from "@/lib/events/initial-feed-counts";

export const dynamic = "force-dynamic";

/** How the unfiltered feed starts, for the feed behind an event's card. */
export async function GET() {
  const startedAt = new Date();
  const [page, initialCounts] = await Promise.all([
    getEventsPage(DEFAULT_EVENT_FEED_QUERY),
    getInitialFeedCounts(DEFAULT_EVENT_FEED_QUERY),
  ]);

  return NextResponse.json(feedStartToJson({ page, initialCounts }), {
    headers: { "Cache-Control": eventsCacheControl(SITE_EVENTS_CACHE, new Date(), startedAt) },
  });
}
