import type { ReactNode } from "react";
import { EventModal } from "@/components/events/EventModal";
import { EventsFeedPage } from "@/components/events/EventsFeedPage";
import { DEFAULT_EVENT_FEED_QUERY } from "@/components/events/events-filters";

/**
 * Refreshes and shared links use the same card shell as in-app navigation.
 * No loading fallback here or in the route: a direct load waits for the feed
 * and the event, then paints both whole, so a refresh keeps the page as it
 * was instead of flashing placeholders. In-app opens never reach this route;
 * the @modal overlay intercepts them and has its own loading state.
 *
 * The feed behind the card is the unfiltered one in the default view. It
 * reads no cookie, so one cached render of this route serves every visitor.
 */
export default function EventDetailLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <EventsFeedPage initialFilters={DEFAULT_EVENT_FEED_QUERY} initialView="cards" />
      <EventModal standalone>{children}</EventModal>
    </>
  );
}
