"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ComponentProps,
  type FocusEvent,
  type MouseEvent,
  type TouchEvent,
  useSyncExternalStore,
} from "react";

type IntentLinkProps = Omit<ComponentProps<typeof Link>, "href" | "prefetch"> & {
  href: string;
  /** What to prefetch on hover, focus or touch: the page's shell unless set. */
  onIntent?: () => void;
  /**
   * The page has a loading screen, which a prefetch puts up the moment the
   * link is tapped. A finger gives no hover to prefetch on, so touch screens
   * fetch it on sight.
   */
  hasLoadingScreen?: boolean;
};

const TOUCH_ONLY = "(hover: none)";
function subscribeTouch(onChange: () => void) {
  const query = window.matchMedia(TOUCH_ONLY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * An in-app link that prefetches once the reader shows intent, not on sight.
 * next/link prefetches what scrolls into view, and the site nav is on every
 * page: each view started two server renders per nav link, clicked or not.
 */
export function IntentLink({
  href,
  onIntent,
  hasLoadingScreen = false,
  onMouseEnter,
  onFocus,
  onTouchStart,
  ...props
}: IntentLinkProps) {
  const router = useRouter();
  const prefetch = onIntent ?? (() => router.prefetch(href));
  const touchOnly = useSyncExternalStore(
    subscribeTouch,
    () => window.matchMedia(TOUCH_ONLY).matches,
    () => false
  );

  return (
    <Link
      href={href}
      prefetch={hasLoadingScreen && touchOnly ? null : false}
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
    />
  );
}
