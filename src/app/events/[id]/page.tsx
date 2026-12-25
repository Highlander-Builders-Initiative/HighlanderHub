import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EventDetailView, EventJsonLd } from "@/components/events/EventDetailView";
import { getEventById } from "@/lib/events";
import { SITE_NAME, SITE_SOCIAL_CARD, absoluteUrl } from "@/lib/seo";
import { isPublicContentKind } from "@/lib/events/content-kind";

// Rendered per request, not cached (ISR). An event is visited hours apart,
// mostly by crawlers, so a cached copy had nearly always expired: each visit
// still ran the function and also paid to store the page again, which used
// seven times Vercel's monthly ISR writes. The event itself is one small read
// (getEventById).
export const dynamic = "force-dynamic";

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

  return (
    <>
      {isPublicContentKind(event.contentKind) && <EventJsonLd event={event} />}
      <EventDetailView event={event} variant="modal" />
    </>
  );
}
