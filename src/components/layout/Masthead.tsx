"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { SITE_NAV_LINKS, isNavLinkActive } from "@/lib/site-nav";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { IntentLink } from "@/components/ui/IntentLink";

// Current page uses the same blue and gold as the landing page.
// The rest sit a step quieter so the marker reads at a glance. Links sit inline
// at every width (no menu button), each a 44px-tall touch target.
const NAV_LINK_CLASS =
  "interactive-focus inline-flex min-h-11 items-center px-1 underline-offset-[6px] transition-colors active:opacity-70";
const NAV_LINK_ACTIVE_CLASS = "text-highlander underline decoration-[#f4b336] decoration-[3px]";
const NAV_LINK_IDLE_CLASS = "text-ink/60 hover:text-ink";

const HIDE_THRESHOLD = 80;
const DELTA = 6;

type MastheadProps = {
  hideOnScroll?: boolean;
  position?: "sticky" | "static";
  variant?: "glass" | "solid";
  /**
   * Hide the inline nav links on desktop only. Used on /events where the
   * left rail owns site navigation; mobile still gets the inline links
   * because no rail exists below the lg breakpoint.
   */
  hideNavOnDesktop?: boolean;
  /** Mark the nav as if on this path. The /events skeleton shows before the
   *  URL changes, and should already read as the feed. */
  activePath?: string;
};

export function Masthead({
  hideOnScroll = false,
  position = "sticky",
  variant = "glass",
  hideNavOnDesktop = false,
  activePath,
}: MastheadProps) {
  const currentPath = usePathname();
  const pathname = activePath ?? currentPath;
  const [hidden, setHidden] = useState(false);
  const lastY = useRef(0);
  const canHide = position === "sticky" && hideOnScroll;
  const surfaceClass = variant === "solid" ? "bg-canvas" : "bg-canvas/90 backdrop-blur-xl";
  const positionClass = position === "sticky" ? "sticky top-0" : "relative";

  useEffect(() => {
    if (!canHide) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sticky/static is an external layout input
      setHidden(false);
      lastY.current = 0;
      return;
    }

    lastY.current = window.scrollY;

    const onScroll = () => {
      const y = window.scrollY;
      const dy = y - lastY.current;
      if (Math.abs(dy) < DELTA) return;
      if (dy > 0 && y > HIDE_THRESHOLD) {
        setHidden(true);
      } else {
        setHidden(false);
      }
      lastY.current = y;
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [canHide]);

  useEffect(() => {
    const root = document.documentElement;
    if (canHide && hidden) {
      root.style.setProperty("--masthead-h", "0px");
    } else {
      root.style.removeProperty("--masthead-h");
    }
    return () => {
      root.style.removeProperty("--masthead-h");
    };
  }, [canHide, hidden]);

  return (
    <header
      className={`brand-type ${positionClass} z-50 border-b border-ink/[0.12] ${surfaceClass} duration-200 ease-out motion-safe:transition-transform ${
        hidden ? "-translate-y-full" : "translate-y-0"
      }`}
    >
      <div className="mx-auto flex h-[var(--masthead-size)] max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
        <IntentLink href="/" aria-label="Highlander Hub home" className="interactive-focus flex min-h-11 items-center gap-2.5 active:opacity-70">
          <span className="font-display text-[1.125rem] font-semibold tracking-[-0.04em] leading-none text-ink sm:text-[1.375rem]">
            highlander<span className="text-muted">/</span>hub
          </span>
        </IntentLink>

        <nav
          aria-label="Site"
          className={`flex items-center gap-4 text-[0.8125rem] font-medium md:gap-5 md:text-sm ${
            hideNavOnDesktop ? "lg:hidden" : ""
          }`}
        >
          {SITE_NAV_LINKS.map((link) => {
            const active = isNavLinkActive(link.href, pathname);
            const NavLink = link.href === "/events" ? EventsFeedLink : IntentLink;
            return (
              <NavLink
                key={link.href}
                href={link.href}
                hasLoadingScreen={link.href === "/about"}
                aria-current={active ? "page" : undefined}
                className={`${NAV_LINK_CLASS} ${active ? NAV_LINK_ACTIVE_CLASS : NAV_LINK_IDLE_CLASS}`}
              >
                {link.label}
              </NavLink>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
