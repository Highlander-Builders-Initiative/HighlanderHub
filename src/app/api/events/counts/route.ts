import { NextResponse } from "next/server";
import { getEventFilterCountSource } from "@/lib/events";
import { eventsCacheControl, feedDataCache } from "@/lib/events/cache-control";

export const dynamic = "force-dynamic";

/** Every upcoming event, narrowed to what the feed searches and counts. */
export async function GET(request: Request) {
  const startedAt = new Date();
  const requested = new URL(request.url).searchParams.get("v");
  const { version, events } = await getEventFilterCountSource();

  return NextResponse.json(
    { version, events },
    { headers: { "Cache-Control": eventsCacheControl(feedDataCache(requested, version), new Date(), startedAt) } }
  );
}
