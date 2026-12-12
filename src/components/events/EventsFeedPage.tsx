import { Masthead } from "@/components/layout/Masthead";
import { EventsBrowser } from "@/components/events/EventsBrowser";
import type { EventFeedQuery, FeedView } from "@/components/events/events-filters";
import { DesktopMoreMenu } from "@/components/layout/DesktopMoreMenu";
import { Footer } from "@/components/layout/Footer";
import { getEventsPage } from "@/lib/events";

/**
 * The /events feed. /events passes the view saved in its cookie; the
 * /events/[id] layout renders this under its card without reading cookies,
 * so the detail route can be cached and served to everyone.
 */
export async function EventsFeedPage({
  initialFilters,
  initialView,
}: {
  initialFilters: EventFeedQuery;
  initialView: FeedView;
}) {
  // The calendar and filter counts come from the events layout, which a
  // filter change does not re-render.
  const initialPage = await getEventsPage(initialFilters);

  return (
    <main className="events-page min-h-screen bg-surface">
      <Masthead position="static" variant="solid" />

      <EventsBrowser
        events={initialPage.events}
        initialHasMore={initialPage.hasMore}
        initialCursor={initialPage.cursor}
        initialFilters={initialFilters}
        initialView={initialView}
      />

      {/* Page-edge softener: a quiet fade at the very bottom of the
          viewport so the long-scroll feed never ends on a hard line.
          Page-edge structural treatment, not decorative chrome; scoped
          to /events where the long scroll warrants it. */}
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 bottom-0 z-10 h-10 bg-gradient-to-t from-surface via-surface/30 to-transparent sm:h-12"
        style={{
          backdropFilter: "blur(1.25px)",
          WebkitBackdropFilter: "blur(1.25px)",
          maskImage:
            "linear-gradient(to top, black 40%, transparent 100%)",
          WebkitMaskImage:
            "linear-gradient(to top, black 40%, transparent 100%)",
        }}
      />

      {/* The footer's links, for the one page whose footer is out of reach:
          the feed loads more as you scroll. Every other page's footer is a
          short scroll away, so they don't get this. */}
      <DesktopMoreMenu />

      <Footer />
    </main>
  );
}
