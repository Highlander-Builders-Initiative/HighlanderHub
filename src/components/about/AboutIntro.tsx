import type { ReactNode } from "react";
import { TRACKED_ACCOUNT_COUNT } from "@/lib/clubs";

export function AboutIntro({ children }: { children: ReactNode }) {
  return (
    <>
      <header>
        <h1 className="page-title">
          About Highlander Hub
        </h1>
        <p className="mt-5 text-pretty text-xl leading-[1.5] tracking-[-0.015em] sm:text-2xl">
          We&rsquo;re UC Riverside students who wanted one place to see
          what&rsquo;s happening on campus.
        </p>
        <p className="mt-5">
          It&rsquo;s frustrating to find out about a club event from the photos
          the next morning. We built Highlander Hub so you can see what
          clubs are planning without following hundreds of Instagram
          accounts. The calendar is free and you don&rsquo;t need to sign in.
        </p>
      </header>

      <section id="how" aria-labelledby="how-heading" className="mt-10 scroll-mt-6 sm:mt-12">
        <h2 id="how-heading">How the calendar works</h2>
        <p className="mt-3">
          Three times a day, we check {TRACKED_ACCOUNT_COUNT.toLocaleString("en-US")} public
          Instagram accounts from UCR clubs and campus offices. Our software
          reads the flyers and captions for the time, place and host, then
          groups repeat posts into a single listing.
        </p>
        {children}
      </section>
    </>
  );
}
