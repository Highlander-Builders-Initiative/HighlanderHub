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
  // No lastModified on these pages: nothing records when one changed, and
  // stamping "now" on every fetch asked crawlers, most of this site's
  // traffic, to come back for nothing.
  const staticRoutes = routes.map((route) => ({
    url: `${SITE_URL}${route}`,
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
