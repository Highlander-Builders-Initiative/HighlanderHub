import type { ReactNode } from "react";
import { EventFeedBackdrop } from "@/components/events/EventFeedBackdrop";
import { EventModal } from "@/components/events/EventModal";
import { EventsFeedShell } from "@/components/events/EventsFeedShell";

/**
 * Refreshes and shared links use the same card shell as in-app navigation.
 * In-app opens never reach this route; the @modal overlay intercepts them.
 *
 * The feed behind the card is loaded by the browser. Never render it here:
 * most requests are crawlers visiting each event in turn, and a whole feed
 * under every one of them took this site past four of Vercel's monthly limits.
 */
export default function EventDetailLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <div inert data-event-backdrop>
        <EventsFeedShell>
          <EventFeedBackdrop />
        </EventsFeedShell>
      </div>
      <EventModal standalone>{children}</EventModal>
    </>
  );
}
