"use client";

import Link from "next/link";
import { PiCalendarBlankDuotone } from "react-icons/pi";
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

/**
 * Shared <symbol> definitions for icons repeated across every feed card
 * (clock, hourglass, location pin, video camera). Rendered once per list so
 * 24 cards don't repeat ~18 KB of identical SVG paths in the HTML.
 */
export function EventCardIconDefs() {
  return (
    <svg aria-hidden="true" className="hidden">
      <defs>
        <symbol id="hh-clock" viewBox="0 0 256 256">
          <path d="M224,128a96,96,0,1,1-96-96A96,96,0,0,1,224,128Z" opacity="0.2" />
          <path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm64-88a8,8,0,0,1-8,8H128a8,8,0,0,1-8-8V72a8,8,0,0,1,16,0v48h48A8,8,0,0,1,192,128Z" />
        </symbol>
        <symbol id="hh-hourglass" viewBox="0 0 256 256">
          <path d="M188.82,82,128,128,67.2,82.4A8,8,0,0,1,64,76V40a8,8,0,0,1,8-8H184a8,8,0,0,1,8,8V75.64A8,8,0,0,1,188.82,82ZM64,180v36a8,8,0,0,0,8,8H184a8,8,0,0,0,8-8V180.36a8,8,0,0,0-3.18-6.38L128,128,67.2,173.6A8,8,0,0,0,64,180Z" opacity="0.2" />
          <path d="M200,75.64V40a16,16,0,0,0-16-16H72A16,16,0,0,0,56,40V76a16.07,16.07,0,0,0,6.4,12.8L114.67,128,62.4,167.2A16.07,16.07,0,0,0,56,180v36a16,16,0,0,0,16,16H184a16,16,0,0,0,16-16V180.36a16.09,16.09,0,0,0-6.35-12.77L141.27,128l52.38-39.59A16.09,16.09,0,0,0,200,75.64ZM184,216H72V180l56-42,56,42.35Zm0-140.36L128,118,72,76V40H184Z" />
        </symbol>
        <symbol id="hh-pin" viewBox="3 1 18 22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
          <circle cx="12" cy="10" r="3" />
        </symbol>
        <symbol id="hh-video" viewBox="1.55 5.05 20.7 13.9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="6" width="13.5" height="12" rx="2.5" />
          <path d="m16 10.5 4.4-2.9a.6.6 0 0 1 .9.5v7.8a.6.6 0 0 1-.9.5L16 13.5" />
        </symbol>
      </defs>
    </svg>
  );
}

function TimeIcon({ isDeadline }: { isDeadline: boolean }) {
  return (
    <svg aria-hidden className="h-4 w-4 shrink-0" fill="currentColor">
      <use href={isDeadline ? "#hh-hourglass" : "#hh-clock"} />
    </svg>
  );
}

/**
 * Pin or camera for the where-row, drawn to sit in the text like a glyph. Each
 * viewBox hugs its ink, so the icon nearly fills the lead column (a 1em pin is
 * as tall as the avatar at 16px) and the space before the text stays close to
 * the avatar's. Sizes are in em so the icon follows the 14→16px text step, and
 * strokes render at ~0.09em, the body face's regular stem.
 */
function LocationIcon({ online }: { online: boolean }) {
  return (
    <svg
      aria-hidden
      className={online ? "h-[0.68em] w-[1.01em] shrink-0" : "h-[1em] w-[0.818em] shrink-0"}
    >
      <use href={online ? "#hh-video" : "#hh-pin"} />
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
      className="interactive-focus card-hover group ev-card hover:border-highlander/35 hover:shadow-card"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Only a deadline's time carries colour and weight; an ordinary
            time stays grey so the title leads the card. */}
        <p className={`ev-card-time ${
          isDeadline ? `font-semibold ${DEADLINE_PILL.text}` : "text-muted"
        }`}>
          <TimeIcon isDeadline={isDeadline} />
          <span>{isDeadline && "Due "}{eventTimeLabel(event, "start")}</span>
        </p>

        <h3 className="ev-card-title">
          {event.title}
        </h3>

        {hosts.length > 0 && (
          <div className="ev-card-meta mt-2.5">
            <HostAvatars hosts={hosts} size={LEAD_COLUMN_PX} />
            {/* Phones name hosts by handle; full club names truncate there. */}
            <span className="min-w-0 truncate">
              By <span className="sm:hidden">{hostHandlesByline(hosts)}</span>
              <span className="hidden sm:inline">{hostNamesByline(hosts)}</span>
            </span>
          </div>
        )}

        {location ? (
          <div className="ev-card-meta mt-1 sm:mt-1.5">
            <span className="flex shrink-0 justify-center" style={{ width: LEAD_COLUMN_PX }}>
              <LocationIcon online={isOnlineLocation(location)} />
            </span>
            <span className="min-w-0 truncate">{location}</span>
          </div>
        ) : null}

        {tags.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <span key={tag.label} className={`ev-card-pill ${tag.highlight} ${tag.text}`}>
                {tag.label}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Keep the whole flyer visible while leaving more room for titles on phones. */}
      {showImage && (
        <div className="ev-card-flyer [--flyer-anchor:right_top]">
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
      className="interactive-focus ev-compact [grid-template-areas:'thumb_time_loc_loc'_'thumb_title_title_title'_'thumb_host_host_tags'] focus-visible:!outline-offset-[-3px] lg:[grid-template-areas:'thumb_time_main_aside']"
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
                <span key={tag.label} className={`ev-pill ${tag.highlight} ${tag.text}`}>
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
