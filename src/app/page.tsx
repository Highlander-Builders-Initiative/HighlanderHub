import { LuArrowRight, LuArrowUpRight, LuCalendarDays } from "react-icons/lu";
import { FallbackImage } from "@/components/ui/FallbackImage";
import { Masthead } from "@/components/layout/Masthead";
import { Footer } from "@/components/layout/Footer";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { FlyerMarquee } from "@/components/home/FlyerMarquee";
import { CampusSkyline } from "@/components/home/CampusSkyline";
import { EventTopics } from "@/components/home/hero-highlights";
import { HbiLink } from "@/components/analytics/HbiLink";
import { HBI_INSTAGRAM_URL } from "@/lib/hbi";
import { TRACKED_ACCOUNT_COUNT } from "@/lib/clubs";
import { getEvents, getEventsUpcomingThisWeek } from "@/lib/events";
import { campusDaypart } from "@/lib/daylight";
import {
  formatPacificDayKey,
  formatPacificDayKeyShort,
  formatUpcomingWeekLabel,
  pacificTodayKey,
} from "@/lib/dates";

// Rendered per request: the Supabase client is hardwired to `cache: "no-store"`
// (see lib/supabase.ts), which bars static prerendering. The expensive reads are
// served from the Data Cache instead (see lib/events), so a visit avoids the
// Supabase round-trips; admin mutations bust it via updateTag("events").
export const dynamic = "force-dynamic";

export default async function HomePage() {
  // The count is a nice-to-have; never let it fail the page if events loaded.
  const [events, upcomingThisWeek] = await Promise.all([
    getEvents({ limit: 24 }),
    getEventsUpcomingThisWeek().catch(() => null),
  ]);

  const today = pacificTodayKey();
  // Which skyline the hero shows: day, golden hour or night over campus.
  const daypart = campusDaypart();
  const weekLabel = upcomingThisWeek ? formatUpcomingWeekLabel(upcomingThisWeek) : null;
  // The wall is a preview; this is the way on to the full week. The count is
  // the Week filter's own, so the number matches the list it opens.
  const weekCount = upcomingThisWeek ?? 0;
  const seeAll =
    weekCount > 1
      ? { href: "/events?when=week", label: `See all ${weekCount} this week` }
      : { href: "/events", label: "See all events" };

  return (
    <main className="home-page brand-type min-h-screen bg-canvas text-ink">
      <Masthead />

      <section className="skyline-hero relative overflow-clip" data-daypart={daypart}>
        <CampusSkyline daypart={daypart} />
        <div className="skyline-copy relative mx-auto max-w-7xl px-5 sm:px-6">
          <div className="flex flex-wrap items-center gap-2 text-[0.8125rem] font-medium text-ink/75 sm:gap-x-3 sm:text-sm">
            <time dateTime={today} className="inline-flex items-center gap-2">
              <LuCalendarDays aria-hidden className="h-4 w-4" />
              <span className="hidden sm:inline">{formatPacificDayKey(today)}</span>
              <span className="sm:hidden">{formatPacificDayKeyShort(today)}</span>
            </time>
            {weekLabel && (
              <EventsFeedLink
                href="/events?when=week"
                className="interactive-focus hit-area relative border-l border-ink/25 pl-3 text-highlander underline-offset-4 hover:underline"
              >
                {weekLabel}
              </EventsFeedLink>
            )}
          </div>

          <h1 className="skyline-heading mt-5 font-bold sm:mt-6">
            Every UCR event,
            <span className="relative block w-fit">
              one page.
              <svg
                aria-hidden
                className="absolute -bottom-[0.27em] -left-[1%] -z-10 w-[105%] fill-[#f4b336]"
                viewBox="0 0 320 18"
              >
                <path d="M2 13C49 2 210-6 308 7l10 4-18-1 12 3C208 5 96 9 6 18Z" />
              </svg>
            </span>
          </h1>

          <p className="mt-8 max-w-[25em] text-pretty text-[1.0625rem] leading-[1.5] text-ink/80 md:mt-10 md:text-lg lg:text-xl">
            See what&rsquo;s happening at UC Riverside without following{" "}
            {TRACKED_ACCOUNT_COUNT.toLocaleString("en-US")} Instagram accounts.
          </p>

          <EventsFeedLink
            href="/events"
            className="interactive-focus press group mt-6 inline-flex min-h-12 items-center gap-3 rounded-lg bg-highlander px-4 py-3 font-semibold text-canvas hover:opacity-90 sm:gap-5 md:mt-7 md:px-6 md:py-3.5"
          >
            Browse events
            <LuArrowRight aria-hidden className="h-5 w-5 motion-safe:transition-transform motion-safe:group-hover:translate-x-1" />
          </EventsFeedLink>
        </div>
      </section>

      <EventTopics />

      <FlyerMarquee events={events}>
        <EventsFeedLink
          href={seeAll.href}
          className="interactive-focus inline-flex min-h-11 items-center gap-1.5 text-[0.8125rem] font-semibold text-highlander underline-offset-4 hover:underline min-[360px]:text-sm sm:text-base"
        >
          {seeAll.label}
          <LuArrowRight aria-hidden className="h-4 w-4" />
        </EventsFeedLink>
      </FlyerMarquee>

      <section aria-labelledby="club-heading" className="border-y border-ink/10 bg-highlander/[0.04]">
        <div className="mx-auto flex max-w-7xl flex-col items-start gap-5 px-5 py-10 sm:px-6 md:flex-row md:items-center md:justify-between md:py-14">
          <div>
            <h2 id="club-heading" className="text-2xl font-semibold tracking-[-0.04em] sm:text-3xl">
              Run a club?
            </h2>
            <p className="mt-2 max-w-xl text-pretty leading-relaxed text-ink/75 sm:text-lg">
              We pick up events from public Instagram posts. If your club is
              missing, send us your handle.
            </p>
          </div>
          <HbiLink
            href={HBI_INSTAGRAM_URL}
            location="editors_note"
            channel="instagram"
            className="interactive-focus press inline-flex min-h-12 shrink-0 items-center gap-2 rounded-lg border border-ink/25 px-4 font-semibold hover:border-ink"
          >
            <FallbackImage
              src="/logo_icon_80.png"
              width={24}
              height={24}
              alt=""
              unoptimized
              className="rounded-md"
            />
            DM @hbi.ucr
            <LuArrowUpRight aria-hidden className="ml-2 h-4 w-4" />
          </HbiLink>
        </div>
      </section>

      <Footer />
    </main>
  );
}
