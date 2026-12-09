import type { Metadata } from "next";
import { cookies } from "next/headers";
import { EventsFeedPage } from "@/components/events/EventsFeedPage";
import {
  FEED_VIEW_COOKIE,
  coerceFeedView,
  readEventFeedQuery,
} from "@/components/events/events-filters";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Events",
  description:
    "Browse and filter campus and club events at UC Riverside.",
};

type SearchParam = string | string[] | undefined;
function firstParam(raw: SearchParam): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

type EventsPageProps = {
  searchParams: Promise<{ [key: string]: SearchParam }>;
};

export default async function EventsPage({ searchParams }: EventsPageProps) {
  const params = await searchParams;
  const initialView = coerceFeedView((await cookies()).get(FEED_VIEW_COOKIE)?.value);
  const initialFilters = readEventFeedQuery((key) => firstParam(params[key]));

  return <EventsFeedPage initialFilters={initialFilters} initialView={initialView} />;
}
