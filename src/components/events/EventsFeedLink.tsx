"use client";

import Link, { useLinkStatus } from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  type ComponentProps,
  type FocusEvent,
  type MouseEvent,
  type TouchEvent,
  useLayoutEffect,
} from "react";
import { holdEventsNavSkeleton } from "./events-nav-pending";

type EventsFeedLinkProps = Omit<ComponentProps<typeof Link>, "href" | "prefetch"> & {
  href: string;
};

/** While this link's navigation is in flight, hold the feed's skeleton up. */
function ReportPending() {
  const { pending } = useLinkStatus();
  // A layout effect, so the skeleton lifts in the same commit as the page.
  useLayoutEffect(() => {
    if (pending) return holdEventsNavSkeleton();
  }, [pending]);
  return null;
}

/**
 * An in-app link to /events that opens it the way Luma opens a page: the feed
 * is prefetched once the reader shows intent (hover, focus or touch), so the
 * click usually lands at once, and when it is not ready yet the click shows
 * the feed's skeleton straight away (EventsNavSkeleton) instead of leaving the
 * old page up with no sign anything happened. Direct loads never show it:
 * they paint whole.
 *
 * Not on page load: the feed is a dynamic render, and prefetching it from
 * every page view cost a server render per view whether or not the reader
 * went there. Only the bare /events is prefetched in full; filtered links
 * (?when=week) still get the skeleton. On the feed itself (and an event over
 * it) neither applies.
 */
export function EventsFeedLink({
  href,
  children,
  onMouseEnter,
  onFocus,
  onTouchStart,
  ...props
}: EventsFeedLinkProps) {
  const router = useRouter();
  const pathname = usePathname();
  const onFeed = pathname === "/events" || !!pathname?.startsWith("/events/");
  const prefetchOnIntent = !onFeed && href === "/events";
  const prefetch = () => {
    if (prefetchOnIntent) router.prefetch(href, { kind: "full" });
  };

  return (
    <Link
      href={href}
      prefetch={false}
      onMouseEnter={(event: MouseEvent<HTMLAnchorElement>) => {
        prefetch();
        onMouseEnter?.(event);
      }}
      onFocus={(event: FocusEvent<HTMLAnchorElement>) => {
        prefetch();
        onFocus?.(event);
      }}
      onTouchStart={(event: TouchEvent<HTMLAnchorElement>) => {
        prefetch();
        onTouchStart?.(event);
      }}
      {...props}
    >
      {children}
      {!onFeed && <ReportPending />}
    </Link>
  );
}
