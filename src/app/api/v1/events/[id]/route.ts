import { getUpcomingEvents } from "@/lib/events";
import { ApiError, apiJson, apiRoute, toApiEvent } from "@/lib/api/v1";

export const dynamic = "force-dynamic";

export const GET = apiRoute(
  async (_request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const startedAt = new Date();
    const { id } = await params;
    // From the list the API serves, so an id answers here exactly as long as
    // it is listed, and a made-up id costs no database read.
    const event = (await getUpcomingEvents()).find((entry) => entry.id === id);
    if (!event) {
      throw new ApiError(
        404,
        "not_found",
        "No upcoming event has this id. It may have ended or been removed."
      );
    }
    return apiJson({ event: toApiEvent(event) }, startedAt);
  }
);
