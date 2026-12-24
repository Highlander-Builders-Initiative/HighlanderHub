import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  EventDetailView,
} from "@/components/events/EventDetailView";
import { getEventById } from "@/lib/events";
import { SITE_NAME, SITE_SOCIAL_CARD, absoluteUrl } from "@/lib/seo";
import { normalizeHttpUrl } from "@/lib/events/validation";
import { isPublicContentKind } from "@/lib/events/content-kind";
import type { CampusEvent } from "@/types/event";

// Rendered per request, not cached (ISR). An event is visited hours apart,
// mostly by crawlers, so a cached copy had nearly always expired: each visit
// still ran the function and also paid to store the page again, which used
// seven times Vercel's monthly ISR writes. The event itself comes from the
// Data Cache (see lib/events), and admin edits bust that via updateTag.
export const dynamic = "force-dynamic";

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

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const event = await getEventById(id);
  if (!event) return { title: "Event not found" };
  const title = event.title;
  const description = event.description.slice(0, 160);
  const url = `/events/${event.id}`;
  // No flyer: the site card stands in, at the same large size.
  const image = event.imageUrl ?? SITE_SOCIAL_CARD.url;

  return {
    title,
    description,
    alternates: {
      canonical: url,
    },
    openGraph: {
      type: "article",
      siteName: SITE_NAME,
      title,
      description,
      url,
      images: [
        {
          url: image,
          alt: `${event.title} event preview`,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [absoluteUrl(image)],
    },
  };
}

export default async function EventDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const event = await getEventById(id);
  if (!event) notFound();

  const primaryUrl =
    normalizeHttpUrl(event.rsvpUrl) ?? normalizeHttpUrl(event.sourceUrl);
  const structuredData = isPublicContentKind(event.contentKind)
    ? eventJsonLd(event, primaryUrl)
    : null;

  return (
    <>
      {structuredData && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLdHtml(structuredData) }}
        />
      )}
      <EventDetailView event={event} variant="modal" />
    </>
  );
}
