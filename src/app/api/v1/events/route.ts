import { getUpcomingEvents, paginateEvents } from "@/lib/events";
import {
  apiJson,
  apiRoute,
  encodeCursor,
  matchesEventsQuery,
  readEventsQuery,
  toApiEvent,
} from "@/lib/api/v1";

export const dynamic = "force-dynamic";

export const GET = apiRoute(async (request: Request) => {
  const startedAt = new Date();
  const query = readEventsQuery(new URL(request.url).searchParams);
  const matches = (await getUpcomingEvents()).filter((event) =>
    matchesEventsQuery(event, query)
  );
  const page = paginateEvents(matches, query.limit, query.after);

  return apiJson(
    {
      events: page.events.map(toApiEvent),
      nextCursor: page.hasMore && page.cursor ? encodeCursor(page.cursor) : null,
    },
    startedAt
  );
});
