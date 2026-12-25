import type { MetadataRoute } from "next";
import { getSitemapEvents } from "@/lib/events";
import { SITE_URL, absoluteUrl } from "@/lib/seo";

const routes = ["", "/events", "/about", "/developers", "/privacy", "/terms"];

export const dynamic = "force-dynamic";

function safeDate(value: string): Date | undefined {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const events = await getSitemapEvents();
  // Only what is known: a page stamped "modified now" on every fetch, or an
  // event marked as changing daily, asks crawlers to come back for nothing,
  // and they are most of this site's traffic. The two lists change when an
  // event does.
  const newestEvent = events
    .map((event) => safeDate(event.lastModified)?.getTime() ?? 0)
    .reduce((newest, time) => Math.max(newest, time), 0);
  const staticRoutes = routes.map((route) => ({
    url: `${SITE_URL}${route}`,
    ...((route === "" || route === "/events") && newestEvent
      ? { lastModified: new Date(newestEvent) }
      : {}),
    changeFrequency:
      route === "" || route === "/events"
        ? ("daily" as const)
        : ("monthly" as const),
    priority: route === "" ? 1 : route === "/events" ? 0.9 : 0.6,
  }));

  const eventRoutes = events.map((event) => ({
    url: absoluteUrl(`/events/${event.id}`),
    lastModified: safeDate(event.lastModified),
    changeFrequency: "weekly" as const,
    priority: 0.7,
  }));

  return [...staticRoutes, ...eventRoutes];
}
