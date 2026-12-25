"use client";

import { SITE_NAME, absoluteUrl } from "@/lib/seo";
import { normalizeHttpUrl } from "@/lib/events/validation";
import type { CampusEvent } from "@/types/event";

function jsonLdHtml(data: Record<string, unknown>): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

function eventLocationJsonLd(location: string): Record<string, unknown> {
  const name = location.trim() || "UC Riverside";
  return {
    "@type": "Place",
    name,
    address: {
      "@type": "PostalAddress",
      addressLocality: "Riverside",
      addressRegion: "CA",
      addressCountry: "US",
    },
  };
}

function eventJsonLd(
  event: CampusEvent,
  registrationUrl: string | null
): Record<string, unknown> {
  const url = absoluteUrl(`/events/${event.id}`);
  const offers = registrationUrl
    ? { "@type": "Offer", url: registrationUrl }
    : undefined;

  return {
    "@context": "https://schema.org",
    "@type": "Event",
    "@id": `${url}#event`,
    name: event.title,
    description: event.description.trim() || event.title,
    url,
    startDate: event.startsAt,
    ...(event.endsAt ? { endDate: event.endsAt } : {}),
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    eventStatus: "https://schema.org/EventScheduled",
    location: eventLocationJsonLd(event.location),
    ...(event.imageUrl ? { image: [absoluteUrl(event.imageUrl)] } : {}),
    organizer: {
      "@type": "Organization",
      name: event.host || SITE_NAME,
      ...(event.sourceUrl ? { url: event.sourceUrl } : {}),
    },
    ...(offers ? { offers } : {}),
  };
}

/**
 * A client component so the page's data does not repeat it: the server still
 * writes the script into the HTML, and sends only the event it is built from,
 * which EventDetailView needs anyway.
 */
export function EventJsonLd({ event }: { event: CampusEvent }) {
  const primaryUrl =
    normalizeHttpUrl(event.rsvpUrl) ?? normalizeHttpUrl(event.sourceUrl);
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: jsonLdHtml(eventJsonLd(event, primaryUrl)) }}
    />
  );
}
