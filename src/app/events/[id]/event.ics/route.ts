import { getEventById } from "@/lib/events";
import { buildIcsContent } from "@/lib/events/actions";
import {
  NO_STORE_CACHE_CONTROL,
  SITE_EVENTS_CACHE,
  eventsCacheControl,
} from "@/lib/events/cache-control";

export const dynamic = "force-dynamic";

function slugify(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "event"
  );
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const startedAt = new Date();
  const { id } = await params;
  const event = await getEventById(id);
  if (!event) {
    return new Response("Event not found", {
      status: 404,
      headers: { "Cache-Control": NO_STORE_CACHE_CONTROL },
    });
  }

  return new Response(buildIcsContent(event), {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": `attachment; filename="${slugify(event.title)}.ics"`,
      "Cache-Control": eventsCacheControl(SITE_EVENTS_CACHE, new Date(), startedAt),
    },
  });
}
