"use client";

import Link from "next/link";
import { PiCalendarBlankDuotone, PiClockDuotone, PiHourglassDuotone } from "react-icons/pi";
import { memo, type MouseEvent, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { CampusEvent } from "@/types/event";
import { FlyerPoster } from "@/components/events/FlyerPoster";
import { HostAvatars, eventHosts } from "@/components/events/HostAvatars";
import { useNearViewport } from "@/components/events/useNearViewport";
import { eventFlyerAlt, eventListLinkLabel } from "@/lib/events/a11y";
import { isDeadlineKind } from "@/lib/events/content-kind";
import { isOnlineLocation } from "@/lib/events/location";
import { hostHandlesByline, hostNamesByline } from "@/lib/events/host-byline";
import { eventTimeLabel } from "@/lib/dates";
import { DEADLINE_PILL, eventTags } from "@/lib/category-colors";
import { track } from "@/lib/analytics";
import { saveEventFeedReturn } from "@/lib/events/feed-session";
import { stashEventForDetail } from "@/lib/events/detail-handoff";

type EventCardProps = {
  event: CampusEvent;
  loadedCount?: number;
};

/**
 * Width of the icon column that leads the hosts and where rows: one avatar
 * fills it and the where-row icon is centered in it, so both rows' text
 * starts at the same x. 16px is Luma's proportion, an avatar about the
 * body text's size.
 */
const LEAD_COLUMN_PX = 16;
const PILL = "rounded-md px-2 py-0.5 text-xs font-medium";

/**
 * Pin or camera for the where-row, drawn to sit in the text like a glyph. Each
 * viewBox hugs its ink, so the icon nearly fills the lead column (a 1em pin is
 * as tall as the avatar at 16px) and the space before the text stays close to
 * the avatar's. Sizes are in em so the icon follows the 14→16px text step, and
 * strokes render at ~0.09em, the body face's regular stem.
 */
function LocationIcon({ online }: { online: boolean }) {
  return online ? (
    <svg
      aria-hidden
      viewBox="1.55 5.05 20.7 13.9"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[0.68em] w-[1.01em] shrink-0"
    >
      <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" />
      <path d="m16 10.5 4.4-2.9a.6.6 0 0 1 .9.5v7.8a.6.6 0 0 1-.9.5L16 13.5" />
    </svg>
  ) : (
    <svg
      aria-hidden
      viewBox="3 1 18 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[1em] w-[0.818em] shrink-0"
    >
      <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
      <circle cx="12" cy="10" r="3" />
    </svg>
  );
}

/**
 * What both feed shapes do on open: hand the event to the detail view,
 * remember where the reader was in the feed, and prefetch on intent. Also
 * starts the flyer once the card comes near (see useNearViewport).
 *
 * Cards never prefetch on entering the viewport: each is a dynamic route, so
 * that was one server render per card scrolled past. Hover, focus and touch
 * still fetch the overlay's loading shell ahead of the click, which is what
 * lets the handed-off event paint at once; an unprefetched dynamic route
 * paints nothing until the server answers.
 */
function useEventLink(
  event: CampusEvent,
  loadedCount: number | undefined,
  surface: "list_card" | "list_row"
) {
  const router = useRouter();
  const ref = useRef<HTMLAnchorElement>(null);
  const flyerLoading: "eager" | "lazy" = useNearViewport(ref) ? "eager" : "lazy";
  const href = `/events/${event.id}`;
  const prefetch = () => router.prefetch(href);
  const onOpen = (clickEvent: MouseEvent<HTMLAnchorElement>) => {
    stashEventForDetail(event);
    saveEventFeedReturn(href, {
      eventId: event.id,
      eventTop: clickEvent.currentTarget.getBoundingClientRect().top,
      loadedCount,
    });
    track("event_open", { id: event.id, category: event.category, surface });
  };
  return { ref, href, onOpen, prefetch, flyerLoading };
}

/**
 * Feed listing row: start time, title, hosts with their club pictures, where,
 * and a row of tags, with the flyer pinned at the right edge.
 */
function EventCardComponent({ event, loadedCount }: EventCardProps) {
  const { ref, href, onOpen, prefetch, flyerLoading } = useEventLink(event, loadedCount, "list_card");
  const [imageBroken, setImageBroken] = useState(false);
  const showImage = !!event.imageUrl && !imageBroken;
  const isDeadline = isDeadlineKind(event.contentKind);
  const TimeIcon = isDeadline ? PiHourglassDuotone : PiClockDuotone;
  const hosts = eventHosts(event);
  const location = event.location?.trim();

  // Intrinsic height estimates the content box. The measured median card
  // heights (165px on phones and 180px with a 150px flyer slot) include
  // padding and borders. Subtract those until auto learns the actual size.

  // The time line already says "Due". Keep the remaining space for
  // information the reader hasn't seen, such as free food or RSVP.
  const tags = eventTags(event).filter((tag) => tag.kind !== "deadline");
  return (
    <Link
      ref={ref}
      href={href}
      // Opens as an overlay (@modal intercepted route); the list keeps its place.
      scroll={false}
      prefetch={false}
      onClick={onOpen}
      onMouseEnter={prefetch}
      onFocus={prefetch}
      onTouchStart={prefetch}
      aria-label={eventListLinkLabel(event)}
      data-event-id={event.id}
      className="interactive-focus card-hover group flex w-full min-w-0 gap-3 rounded-2xl border border-ink/10 bg-canvas p-4 [contain-intrinsic-height:auto_131px] [content-visibility:auto] hover:border-highlander/35 hover:shadow-card sm:gap-5 sm:[contain-intrinsic-height:auto_150px] sm:rounded-[20px] sm:py-3.5 sm:pl-[18px] sm:pr-3.5"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Only a deadline's time carries colour and weight; an ordinary
            time stays grey so the title leads the card. */}
        <p className={`flex items-center gap-1.5 text-sm tabular-nums sm:text-[0.9375rem] sm:leading-5 ${
          isDeadline ? `font-semibold ${DEADLINE_PILL.text}` : "text-muted"
        }`}>
          <TimeIcon aria-hidden className="h-4 w-4 shrink-0" />
          <span>{isDeadline && "Due "}{eventTimeLabel(event, "start")}</span>
        </p>

        <h3 className="mt-1.5 line-clamp-3 break-words text-pretty text-[1.0625rem] font-semibold leading-[1.25] tracking-[-0.015em] text-ink sm:mt-1 sm:text-[1.25rem] sm:font-medium sm:tracking-[-0.01em]">
          {event.title}
        </h3>

        {hosts.length > 0 && (
          <div className="mt-2.5 flex min-w-0 items-center gap-2 text-sm text-muted sm:text-[1rem] sm:leading-[1.55]">
            <HostAvatars hosts={hosts} size={LEAD_COLUMN_PX} />
            {/* Phones name hosts by handle; full club names truncate there. */}
            <span className="min-w-0 truncate">
              By <span className="sm:hidden">{hostHandlesByline(hosts)}</span>
              <span className="hidden sm:inline">{hostNamesByline(hosts)}</span>
            </span>
          </div>
        )}

        {location ? (
          <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-muted sm:mt-1.5 sm:text-[1rem] sm:leading-[1.55]">
            <span className="flex shrink-0 justify-center" style={{ width: LEAD_COLUMN_PX }}>
              <LocationIcon online={isOnlineLocation(location)} />
            </span>
            <span className="min-w-0 truncate">{location}</span>
          </div>
        ) : null}

        {tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <span key={tag.label} className={`${PILL} sm:rounded-full sm:leading-[1.55] ${tag.highlight} ${tag.text}`}>
                {tag.label}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Keep the whole flyer visible while leaving more room for titles on phones. */}
      {showImage && (
        <div className="flex h-[var(--flyer-max-h)] w-[var(--flyer-max-w)] shrink-0 items-start justify-end [--flyer-anchor:right_top] [--flyer-max-h:calc(var(--flyer-max-w)*1.25)] [--flyer-max-w:clamp(80px,25vw,100px)] sm:[--flyer-max-w:120px]">
          <FlyerPoster
            src={event.imageUrl!}
            alt={eventFlyerAlt(event)}
            width={120}
            loading={flyerLoading}
            className="rounded-lg bg-ink/[0.05] ring-1 ring-ink/10"
            onError={() => setImageBroken(true)}
          />
        </div>
      )}
    </Link>
  );
}

export const EventCard = memo(EventCardComponent);
EventCard.displayName = "EventCard";

/**
 * Compact rows share one surface per day with hairline dividers. They
 * measure about 71px on desktop and 81px on phones, including padding.
 *
 * From lg, four columns: a 40x50 flyer thumbnail, the start time, the title
 * over its hosts, and the where over the tags, right-aligned. Phones stack
 * three lines beside the thumbnail: time and where, the title, then the hosts
 * with the tags at the end. The two groups are `display: contents` there, so
 * their children take the phone grid's areas directly.
 */
function EventCompactRowComponent({ event, loadedCount }: EventCardProps) {
  const { ref, href, onOpen, prefetch, flyerLoading } = useEventLink(event, loadedCount, "list_row");
  const [imageBroken, setImageBroken] = useState(false);
  const showImage = !!event.imageUrl && !imageBroken;
  const isDeadline = isDeadlineKind(event.contentKind);
  const hosts = eventHosts(event);
  const location = event.location?.trim();
  const tags = eventTags(event).filter(
    (tag) => tag.kind !== "category" && tag.kind !== "deadline"
  );

  // The focus ring is drawn inside the row: an outside ring would run under
  // the rows around it. First and last rows round with the day's surface so
  // the hover wash and the ring follow its corners.
  return (
    <Link
      ref={ref}
      href={href}
      // Opens as an overlay (@modal intercepted route); the list keeps its place.
      scroll={false}
      prefetch={false}
      onClick={onOpen}
      onMouseEnter={prefetch}
      onFocus={prefetch}
      onTouchStart={prefetch}
      aria-label={eventListLinkLabel(event)}
      data-event-id={event.id}
      className="interactive-focus grid w-full min-w-0 grid-cols-[40px_auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 py-2.5 pl-2.5 pr-3.5 transition-colors duration-150 [contain-intrinsic-height:auto_60px] [content-visibility:auto] [grid-template-areas:'thumb_time_loc_loc'_'thumb_title_title_title'_'thumb_host_host_tags'] first:rounded-t-2xl last:rounded-b-2xl hover:bg-ink/[0.03] focus-visible:!shadow-none focus-visible:!outline-offset-[-3px] lg:grid-cols-[40px_72px_minmax(0,1fr)_fit-content(32%)] lg:gap-x-3.5 lg:gap-y-0 lg:pr-4 lg:[contain-intrinsic-height:auto_50px] lg:[grid-template-areas:'thumb_time_main_aside'] active:bg-ink/[0.06]"
    >
      <span className="flex h-[50px] w-10 items-center justify-center [--flyer-max-h:50px] [--flyer-max-w:40px] [grid-area:thumb]">
        {showImage ? (
          <FlyerPoster
            src={event.imageUrl!}
            alt={eventFlyerAlt(event)}
            width={40}
            loading={flyerLoading}
            className="rounded-md bg-ink/[0.05] ring-1 ring-ink/10"
            onError={() => setImageBroken(true)}
          />
        ) : (
          <span aria-hidden className="grid h-[50px] w-10 place-items-center rounded-md bg-highlander/[0.08] text-highlander">
            <PiCalendarBlankDuotone className="h-5 w-5" />
          </span>
        )}
      </span>

      {/* Deadlines read "Due 11:59 PM" inline on phones, stacked from lg. */}
      <p className={`whitespace-nowrap text-[0.8125rem] leading-[1.125rem] tabular-nums [grid-area:time] lg:text-sm ${
        isDeadline ? `font-semibold ${DEADLINE_PILL.text}` : "text-muted"
      }`}>
        {isDeadline && <span className="lg:block">Due </span>}
        {eventTimeLabel(event, "start")}
      </p>

      <div className="contents lg:block lg:min-w-0 lg:[grid-area:main]">
        <h3 className="truncate text-base font-semibold leading-5 tracking-[-0.01em] text-ink [grid-area:title] lg:leading-[1.35]">
          {event.title}
        </h3>
        {hosts.length > 0 && (
          <div className="flex min-w-0 items-center gap-2 text-[0.8125rem] leading-[1.125rem] text-muted [grid-area:host] lg:mt-0.5 lg:text-[0.875rem] lg:leading-5">
            <HostAvatars hosts={hosts} size={LEAD_COLUMN_PX} />
            {/* Phones name hosts by handle, as the cards do. */}
            <span className="min-w-0 truncate">
              By <span className="sm:hidden">{hostHandlesByline(hosts)}</span>
              <span className="hidden sm:inline">{hostNamesByline(hosts)}</span>
            </span>
          </div>
        )}
      </div>

      {(location || tags.length > 0) && (
        <div className="contents lg:flex lg:min-w-0 lg:max-w-[200px] lg:flex-col lg:items-end lg:gap-1 lg:[grid-area:aside]">
          {location && (
            <div className="flex min-w-0 items-center gap-1.5 text-[0.8125rem] leading-[1.125rem] text-muted [grid-area:loc] lg:max-w-full lg:text-[0.875rem] lg:leading-5">
              <LocationIcon online={isOnlineLocation(location)} />
              <span className="min-w-0 truncate">{location}</span>
            </div>
          )}
          {tags.length > 0 && (
            <div className="flex gap-1 justify-self-end [grid-area:tags] lg:gap-1.5">
              {tags.map((tag) => (
                <span key={tag.label} className={`${PILL} ${tag.highlight} ${tag.text}`}>
                  {tag.label}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </Link>
  );
}

export const EventCompactRow = memo(EventCompactRowComponent);
EventCompactRow.displayName = "EventCompactRow";
