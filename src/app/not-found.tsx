import type { Metadata } from "next";
import Link from "next/link";
import { Footer } from "@/components/layout/Footer";
import { Masthead } from "@/components/layout/Masthead";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { SITE_NAME } from "@/lib/seo";

// Absolute: the root layout's title template skips its own not-found.
export const metadata: Metadata = {
  title: { absolute: `Page not found · ${SITE_NAME}` },
};

// Catches every unmatched URL. A missing /events/[id] has its own not-found
// sheet, so this copy stays general.
export default function NotFound() {
  return (
    <main className="brand-type min-h-screen bg-canvas text-ink">
      <Masthead />

      <section className="reading-column flex min-h-[62vh] flex-col items-start justify-center">
        <p className="text-[0.8125rem] text-muted">Not found</p>
        <h1 className="page-title mt-3">
          There&rsquo;s no page at this address.
        </h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-ink/80">
          The link may be mistyped or out of date. Everything on the site
          starts from the events feed.
        </p>

        <div className="mt-8 flex flex-col gap-3 sm:flex-row">
          <EventsFeedLink
            href="/events"
            className="interactive-focus press primary-action"
          >
            Browse events
          </EventsFeedLink>
          <Link
            href="/"
            className="interactive-focus press inline-flex min-h-12 items-center justify-center rounded-lg border border-ink/15 px-6 py-3 font-semibold text-ink hover:border-ink"
          >
            Go home
          </Link>
        </div>
      </section>

      <Footer />
    </main>
  );
}
