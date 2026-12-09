import { EVENT_CATEGORIES, type CampusEvent, type EventCategory } from "@/types/event";
import type { EventFeedCursor } from "@/types/events-feed";
import { formatAllDay, pacificDayKey, parsePacificDateTimeInput } from "@/lib/dates";
import {
  NO_STORE_CACHE_CONTROL,
  PUBLIC_API_CACHE,
  eventsCacheControl,
} from "@/lib/events/cache-control";
import { isDeadlineKind } from "@/lib/events/content-kind";
import { storedFlyerPath } from "@/lib/events/flyer-hosts";
import { absoluteUrl } from "@/lib/seo";

/**
 * The public API's contract (documented at /developers). Other people's apps
 * are built against these names and meanings, so a change here that is not
 * purely additive needs a /api/v2. It is deliberately not CampusEvent: the
 * app's own shape can keep changing underneath it.
 */
export type ApiEvent = {
  id: string;
  /** The listing's page on Highlander Hub. */
  url: string;
  kind: ApiEventKind;
  title: string;
  description: string;
  /** When it starts or, for a deadline, is due. ISO 8601. */
  startsAt: string;
  /** Null for a deadline. For an all-day event, the midnight after its last day. */
  endsAt: string | null;
  allDay: boolean;
  location: string;
  hosts: { name: string; instagram: string | null }[];
  category: EventCategory;
  tags: string[];
  freeFood: boolean;
  rsvpRequired: boolean;
  rsvpUrl: string | null;
  /** The post the listing was read from. */
  sourceUrl: string | null;
  imageUrl: string | null;
};

export const API_EVENT_KINDS = ["event", "deadline"] as const;
export type ApiEventKind = (typeof API_EVENT_KINDS)[number];

export const API_PAGE_SIZE = 50;
export const API_MAX_PAGE_SIZE = 100;

export type ApiEventsQuery = {
  limit: number;
  /** The last event of the page before; null for the first page. */
  after: EventFeedCursor | null;
  category: EventCategory | null;
  kind: ApiEventKind | null;
  freeFood: boolean;
  /** An Instagram handle, lowercase without the @. */
  host: string | null;
  /** Campus (Pacific) dates, YYYY-MM-DD, both inclusive. */
  from: string | null;
  to: string | null;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** CDN-cached for five minutes, as /developers documents; see PUBLIC_API_CACHE. */
export function apiJson(body: unknown, builtAt?: Date): Response {
  const now = new Date();
  return Response.json(body, {
    headers: {
      "Cache-Control": eventsCacheControl(PUBLIC_API_CACHE, now, builtAt ?? now),
    },
  });
}

export function apiErrorResponse(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { "Cache-Control": NO_STORE_CACHE_CONTROL } }
  );
}

/** Every failure leaves as the documented JSON error, never Next's HTML page. */
export function apiRoute<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (error instanceof ApiError) {
        return apiErrorResponse(error.status, error.code, error.message);
      }
      console.error("[api-v1] request failed", error);
      return apiErrorResponse(
        500,
        "internal_error",
        "Something went wrong on our side. Try again in a minute."
      );
    }
  };
}

function normalizeHandle(handle: string | undefined | null): string {
  return (handle ?? "").trim().replace(/^@/, "").toLowerCase();
}

/**
 * Flyers in our storage bucket are handed out as /api/v1/flyers URLs, which
 * the CDN keeps. Storage sends every view of its own URL from the origin
 * (`cache-control: private, no-cache`, about half a megabyte each), and
 * another app's traffic would spend the egress quota the site runs on.
 */
function apiImageUrl(imageUrl: string | undefined): string | null {
  if (!imageUrl) return null;
  const path = storedFlyerPath(imageUrl);
  return path ? absoluteUrl(`/api/v1/flyers/${path}`) : imageUrl;
}

export function toApiEvent(event: CampusEvent): ApiEvent {
  const deadline = isDeadlineKind(event.contentKind);
  const hosts =
    event.hosts ??
    (event.host ? [{ host: event.host, hostHandle: event.hostHandle }] : []);
  return {
    id: event.id,
    url: absoluteUrl(`/events/${encodeURIComponent(event.id)}`),
    kind: deadline ? "deadline" : "event",
    title: event.title,
    description: event.description,
    // A deadline has one time, when it is due (see eventTimeLabel).
    startsAt: deadline ? event.sortAt : event.startsAt,
    endsAt: deadline ? null : event.endsAt ?? null,
    allDay: !deadline && formatAllDay(event.startsAt, event.endsAt) !== null,
    location: event.location,
    hosts: hosts.map((host) => {
      const instagram = normalizeHandle(host.hostHandle) || null;
      return { name: host.host.trim() || instagram || "", instagram };
    }),
    category: event.category,
    tags: event.tags,
    freeFood: event.hasFreeFood,
    rsvpRequired: event.rsvpRequired,
    rsvpUrl: event.rsvpUrl ?? null,
    sourceUrl: event.sourceUrl ?? null,
    imageUrl: apiImageUrl(event.imageUrl),
  };
}

/** Opaque to callers, so the feed's order can change without breaking them. */
export function encodeCursor(cursor: EventFeedCursor): string {
  return Buffer.from(JSON.stringify([cursor.sortAt, cursor.id])).toString("base64url");
}

function decodeCursor(value: string): EventFeedCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      Number.isFinite(Date.parse(parsed[0]))
    ) {
      return { sortAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // Not one of ours.
  }
  throw new ApiError(
    400,
    "invalid_cursor",
    "cursor must be a nextCursor value from an earlier response."
  );
}

function invalid(parameter: string, expected: string): ApiError {
  return new ApiError(400, "invalid_parameter", `${parameter} must be ${expected}.`);
}

function readOneOf<T extends string>(
  searchParams: URLSearchParams,
  parameter: string,
  values: readonly T[]
): T | null {
  const value = searchParams.get(parameter);
  if (value === null) return null;
  if ((values as readonly string[]).includes(value)) return value as T;
  throw invalid(parameter, `one of ${values.join(", ")}`);
}

function readDay(searchParams: URLSearchParams, parameter: string): string | null {
  const value = searchParams.get(parameter);
  if (value === null) return null;
  // A well-formed but impossible date (month 13) is as unusable as a malformed one.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && parsePacificDateTimeInput(`${value}T00:00`)) {
    return value;
  }
  throw invalid(parameter, "a date like 2027-01-15");
}

/**
 * A misspelled filter is an error, not an unfiltered list: a caller who asks
 * for `category=carer` should not be handed every event.
 */
export function readEventsQuery(searchParams: URLSearchParams): ApiEventsQuery {
  const limitParam = searchParams.get("limit");
  const limit = limitParam === null ? API_PAGE_SIZE : Number(limitParam);
  if (!/^\d+$/.test(limitParam ?? "1") || limit < 1 || limit > API_MAX_PAGE_SIZE) {
    throw invalid("limit", `a whole number from 1 to ${API_MAX_PAGE_SIZE}`);
  }

  const freeFood = searchParams.get("freeFood");
  if (freeFood !== null && freeFood !== "true") throw invalid("freeFood", "true");

  const hostParam = searchParams.get("host");
  const host = hostParam === null ? null : normalizeHandle(hostParam);
  if (host === "") throw invalid("host", "an Instagram handle");

  const from = readDay(searchParams, "from");
  const to = readDay(searchParams, "to");
  if (from && to && from > to) throw invalid("from", "on or before to");

  const cursor = searchParams.get("cursor");
  return {
    limit,
    after: cursor === null ? null : decodeCursor(cursor),
    category: readOneOf(searchParams, "category", EVENT_CATEGORIES),
    kind: readOneOf(searchParams, "kind", API_EVENT_KINDS),
    freeFood: freeFood === "true",
    host,
    from,
    to,
  };
}

export function matchesEventsQuery(event: CampusEvent, query: ApiEventsQuery): boolean {
  if (query.category && event.category !== query.category) return false;
  if (query.kind && isDeadlineKind(event.contentKind) !== (query.kind === "deadline")) {
    return false;
  }
  if (query.freeFood && !event.hasFreeFood) return false;
  if (query.host) {
    const handles = event.hosts?.length
      ? event.hosts.map((host) => host.hostHandle)
      : [event.hostHandle];
    if (!handles.some((handle) => normalizeHandle(handle) === query.host)) return false;
  }
  if (query.from || query.to) {
    // The day a listing starts or is due, as the feed's day headings group it.
    const day = pacificDayKey(event.startsAt);
    if (query.from && day < query.from) return false;
    if (query.to && day > query.to) return false;
  }
  return true;
}
