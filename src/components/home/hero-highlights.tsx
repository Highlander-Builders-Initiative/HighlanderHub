import {
  PiBookOpenTextDuotone,
  PiBriefcaseDuotone,
  PiPaletteDuotone,
  PiPizzaDuotone,
  PiUsersThreeDuotone,
  PiVolleyballDuotone,
} from "react-icons/pi";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { eventsFeedHref } from "@/components/events/events-filters";

const TOPICS = [
  { label: "Free food", href: eventsFeedHref({ freeFood: true }), Icon: PiPizzaDuotone },
  { label: "Hangouts", href: eventsFeedHref({ category: "hangout" }), Icon: PiUsersThreeDuotone },
  { label: "Sports", href: eventsFeedHref({ category: "sports" }), Icon: PiVolleyballDuotone },
  { label: "Arts", href: eventsFeedHref({ category: "arts" }), Icon: PiPaletteDuotone },
  { label: "Learning", href: eventsFeedHref({ category: "academic" }), Icon: PiBookOpenTextDuotone },
  { label: "Career", href: eventsFeedHref({ category: "career" }), Icon: PiBriefcaseDuotone },
];

export function EventTopics() {
  return (
    <nav aria-label="Browse by topic" className="border-b border-ink/15">
      <div className="mx-auto grid max-w-7xl grid-cols-3 gap-y-1 px-2 py-3 md:grid-cols-6 md:px-6 md:py-4">
        {TOPICS.map(({ Icon, ...item }) => (
          <EventsFeedLink
            key={item.label}
            href={item.href}
            className="interactive-focus flex min-h-11 flex-col items-center justify-center gap-1 rounded-md py-2 text-sm font-medium transition-colors hover:bg-highlander/[0.06] hover:text-highlander sm:text-base lg:flex-row lg:gap-2.5"
          >
            <Icon aria-hidden className="h-6 w-6 text-highlander lg:h-7 lg:w-7" />
            {item.label}
          </EventsFeedLink>
        ))}
      </div>
    </nav>
  );
}
