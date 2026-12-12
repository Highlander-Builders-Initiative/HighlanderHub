"use client";

import { useEffect } from "react";
import { Footer } from "@/components/layout/Footer";
import { Masthead } from "@/components/layout/Masthead";

type RouteErrorVariant = "home" | "events" | "event" | "about";

type RouteErrorPageProps = {
  error: Error & { digest?: string };
  reset: () => void;
  variant: RouteErrorVariant;
};

const copy: Record<
  RouteErrorVariant,
  {
    label: string;
    title: string;
    body: string;
  }
> = {
  home: {
    label: "Highlander Hub",
    title: "Something broke loading campus events.",
    body: "Try again, or come back in a minute if the event feed is still unavailable.",
  },
  events: {
    label: "Events",
    title: "Something broke loading events.",
    body: "Try again to reload the event feed and filters.",
  },
  event: {
    label: "Event",
    title: "Something broke loading this event.",
    body: "Try again to reload the event details, date, location, and links.",
  },
  about: {
    label: "About",
    title: "Something broke loading this page.",
    body: "Try again to reload the project details.",
  },
};

export function RouteErrorPage({ error, reset, variant }: RouteErrorPageProps) {
  const content = copy[variant];

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="brand-type min-h-screen bg-canvas text-ink">
      <Masthead />

      <section className="reading-column flex min-h-[62vh] flex-col items-start justify-center">
        <p className="text-[0.8125rem] text-muted">{content.label}</p>
        <h1 className="page-title mt-3">
          {content.title}
        </h1>
        <p aria-live="polite" className="mt-4 max-w-xl text-lg leading-relaxed text-ink/80">
          {content.body}
        </p>
        <button
          type="button"
          onClick={reset}
          className="interactive-focus press primary-action mt-8"
        >
          Try again
        </button>
      </section>

      <Footer />
    </main>
  );
}
