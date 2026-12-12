import type { Metadata } from "next";
import { FallbackImage } from "@/components/ui/FallbackImage";
import { AboutIntro } from "@/components/about/AboutIntro";
import { Masthead } from "@/components/layout/Masthead";
import { Footer } from "@/components/layout/Footer";
import { HbiLink } from "@/components/analytics/HbiLink";
import { FlyerTrace } from "@/components/about/FlyerTrace";
import { HBI_ABOUT_URL, HBI_INSTAGRAM_URL } from "@/lib/hbi";
import { getEvents } from "@/lib/events";
import { isDeadlineKind } from "@/lib/events/content-kind";
import { campusRunTimes } from "@/lib/run-schedule";
import { campusDaypart } from "@/lib/daylight";
import { formatAllDay, pacificDayHeading, pacificDayKey, pacificTodayKey } from "@/lib/dates";
import type { CampusEvent } from "@/types/event";

export const metadata: Metadata = {
  title: "About",
  description:
    "Meet the UC Riverside students behind Highlander Hub and learn how club flyers become calendar listings.",
};

export const dynamic = "force-dynamic";

const HBI_DISCORD = "https://discord.com/invite/QYCQwTTvfS";

// Prefer upcoming timed events with a complete flyer. Never show the same
// poster twice, even when a club announced several events on one slide.
function pickExamples(events: readonly CampusEvent[]) {
  const now = Date.now();
  const posters = events.filter((event) => event.imageUrl && !isDeadlineKind(event.contentKind));
  const timed = posters.filter((event) =>
    event.hostHandle && event.location?.trim() && Date.parse(event.startsAt) > now &&
    !formatAllDay(event.startsAt, event.endsAt)
  );
  const picks = new Map<string, CampusEvent>();
  for (const event of (posters.length ? [...timed, ...posters] : events)) {
    const key = event.imageUrl || event.id;
    if (!picks.has(key)) picks.set(key, event);
    if (picks.size === 3) break;
  }
  const today = pacificTodayKey();
  return [...picks.values()].map((event) => ({
    event,
    day: pacificDayHeading(pacificDayKey(event.startsAt), today),
  }));
}

export default async function AboutPage() {
  const events = await getEvents({ limit: 24 }).catch(() => []);
  const runs = campusRunTimes().map((time) => time.replace(/\s/g, "\u00a0"));

  return (
    <main className="brand-type min-h-screen bg-canvas text-ink">
      <Masthead />
      <article className="reading-column about-story">
        <AboutIntro>
          <FlyerTrace examples={pickExamples(events)} daypart={campusDaypart()} />
        </AboutIntro>

        <section aria-labelledby="hbi-heading" className="mt-10 sm:mt-12">
          <h2 id="hbi-heading" className="flex items-center gap-3">
            <FallbackImage src="/logo_icon_80.png" alt="" width={32} height={32} unoptimized className="rounded-lg" />
            Who we are
          </h2>
          <p className="mt-3">
            We&rsquo;re members of the{" "}
            <HbiLink href={HBI_ABOUT_URL} location="about_page" channel="website">
              Highlander Builders Initiative
            </HbiLink>{" "}
            (HBI), a selective student organization at UC Riverside.
            At HBI, engineers, designers and other creatives form small teams
            around projects like Highlander Hub. Some projects span several
            quarters.
          </p>
          <p className="mt-4">
            Highlander Hub is an independent student project and isn&rsquo;t
            affiliated with UC Riverside. You can reach our team on{" "}
            <HbiLink href={HBI_DISCORD} location="about_page" channel="discord">
              Discord
            </HbiLink>.
          </p>
        </section>

        <section id="faq" aria-labelledby="faq-heading" className="mt-10 scroll-mt-6 sm:mt-12">
          <h2 id="faq-heading">Common questions</h2>
          <dl className="mt-5 divide-y divide-ink/10 border-t border-ink/10">
            <div className="py-5">
              <dt>How is this different from HighlanderLink?</dt>
              <dd>
                We use HighlanderLink&rsquo;s directory to find club accounts.
                A club can announce a meeting on Instagram without listing it
                on HighlanderLink, and it can still show up here.
              </dd>
            </div>
            <div className="py-5">
              <dt>When does the calendar update?</dt>
              <dd>
                We check for new posts around {runs.slice(0, -1).join(", ")} and{" "}
                {runs.at(-1)} Pacific time. Listings go up automatically, so
                check the original post for last-minute changes.
              </dd>
            </div>
            <div className="py-5">
              <dt>How do I add my club or correct a listing?</dt>
              <dd>
                Message{" "}
                <HbiLink href={HBI_INSTAGRAM_URL} location="about_page" channel="instagram">
                  @hbi.ucr
                </HbiLink>{" "}
                on Instagram. To add a club, send its public handle. For
                corrections, include the event link and what needs to change.
                We fix mistakes by hand.
              </dd>
            </div>
          </dl>
        </section>
      </article>
      <Footer />
    </main>
  );
}
