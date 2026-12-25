"use client";

import { Footer } from "@/components/layout/Footer";
import { Masthead } from "@/components/layout/Masthead";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { IntentLink } from "@/components/ui/IntentLink";

/**
 * The app's not-found page. A client component because Next puts the root
 * not-found in the data of every page: this way each one carries a reference
 * to it instead of its whole markup.
 */
export function NotFoundPage() {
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
          <IntentLink
            href="/"
            className="interactive-focus press inline-flex min-h-12 items-center justify-center rounded-lg border border-ink/15 px-6 py-3 font-semibold text-ink hover:border-ink"
          >
            Go home
          </IntentLink>
        </div>
      </section>

      <Footer />
    </main>
  );
}
