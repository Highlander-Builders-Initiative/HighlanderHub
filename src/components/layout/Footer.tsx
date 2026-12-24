"use client";

import Link from "next/link";
import { HbiLink } from "@/components/analytics/HbiLink";
import { EventsFeedLink } from "@/components/events/EventsFeedLink";
import { pacificTodayKey } from "@/lib/dates";
import { HBI_ABOUT_URL, HBI_INSTAGRAM_URL } from "@/lib/hbi";

const socialLinks = [
  {
    label: "Instagram",
    channel: "instagram",
    href: HBI_INSTAGRAM_URL,
    iconId: "social-instagram",
  },
  {
    label: "Discord",
    channel: "discord",
    href: "https://discord.com/invite/QYCQwTTvfS",
    iconId: "social-discord",
  },
  {
    label: "LinkedIn",
    channel: "linkedin",
    href: "https://www.linkedin.com/company/hbi/",
    iconId: "social-linkedin",
  },
];

const siteLinks = [
  { label: "Events", href: "/events" },
  { label: "About", href: "/about" },
  { label: "API", href: "/developers" },
];

export function Footer() {
  const year = pacificTodayKey().slice(0, 4);
  return (
    <footer className="brand-type border-t border-ink/10 bg-canvas text-ink">
      <div className="mx-auto grid max-w-7xl grid-cols-[1fr_2fr] gap-x-4 gap-y-7 px-4 py-8 sm:px-6 md:grid-cols-12 md:gap-8 md:py-14">
        {/* Brand */}
        <div className="col-span-full md:col-span-5">
          <p aria-label="Highlander Hub" className="font-display text-xl font-semibold tracking-[-0.04em] text-ink">
            highlander<span className="text-muted">/</span>hub
          </p>
          <p className="mt-3 max-w-md text-sm text-muted">
            Campus and club events at UC Riverside, all on one page.
          </p>
        </div>

        {/* Site */}
        <nav aria-labelledby="footer-site" className="md:col-span-3">
          <p id="footer-site" className="text-[0.8125rem] font-medium text-muted">
            Site
          </p>
          <ul className="mt-4 space-y-2 text-sm coarse:mt-1.5 coarse:space-y-0">
            {siteLinks.map((l) => {
              const SiteLink = l.href === "/events" ? EventsFeedLink : Link;
              return (
                <li key={l.href}>
                  <SiteLink
                    href={l.href}
                    className="interactive-focus text-ink/80 transition-colors hover:text-ink coarse:inline-flex coarse:min-h-11 coarse:items-center"
                  >
                    {l.label}
                  </SiteLink>
                </li>
              );
            })}
          </ul>
        </nav>

        {/* Connect */}
        <div className="md:col-span-4">
          <p id="footer-connect" className="text-[0.8125rem] font-medium text-muted">
            Connect
          </p>
          <div
            aria-labelledby="footer-connect"
            className="mt-3 flex items-center gap-2 text-ink"
          >
            {socialLinks.map(({ iconId, href, label, channel }) => (
              <HbiLink
                key={label}
                href={href}
                ariaLabel={label}
                location="footer_social"
                channel={channel}
                className="interactive-focus press flex h-11 w-11 items-center justify-center rounded-lg border border-ink/15 text-ink hover:border-ink hover:bg-ink hover:text-canvas"
              >
                <svg aria-hidden="true" className="h-5 w-5" fill="currentColor">
                  <use href={`/icons/ui-v1.svg#${iconId}`} />
                </svg>
              </HbiLink>
            ))}
          </div>
          <p className="mt-4 text-sm text-muted">
            Built by{" "}
            <HbiLink
              href={HBI_ABOUT_URL}
              location="footer_credit"
              channel="website"
              className="interactive-focus font-medium text-ink underline-offset-4 hover:underline active:opacity-70"
            >
              Highlander Builders Initiative
            </HbiLink>
            .
          </p>
        </div>
      </div>

      <div className="border-t border-ink/10">
        <div className="mx-auto flex max-w-7xl flex-col items-start gap-2 px-4 py-5 text-xs text-muted sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <p>© {year} Highlander Hub</p>
            <span className="hidden sm:inline text-ink/20" aria-hidden="true">·</span>
            <Link
              href="/privacy"
              className="interactive-focus font-medium hover:text-ink transition-colors hover:underline underline-offset-4 coarse:inline-flex coarse:min-h-11 coarse:items-center active:opacity-70"
            >
              Privacy Policy
            </Link>
            <span className="hidden sm:inline text-ink/20" aria-hidden="true">·</span>
            <Link
              href="/terms"
              className="interactive-focus font-medium hover:text-ink transition-colors hover:underline underline-offset-4 coarse:inline-flex coarse:min-h-11 coarse:items-center active:opacity-70"
            >
              Terms of Service
            </Link>
          </div>
          <p>Not affiliated with UC Riverside.</p>
        </div>
      </div>
    </footer>
  );
}
