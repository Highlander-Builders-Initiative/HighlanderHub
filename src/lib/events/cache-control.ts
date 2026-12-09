import { startOfNextPacificDay } from "@/lib/dates";

type CachePolicy = {
  /** Seconds a browser may reuse the response. */
  browser: number;
  /** Seconds the CDN serves it fresh. */
  cdn: number;
  /** Seconds more the CDN may serve it while it refetches. */
  stale: number;
};

/**
 * JSON and calendar files our own pages read (/api/events, its calendar and
 * event.ics). An admin edit expires the Data Cache, not the CDN, so these stay
 * short: an edit reaches them within two minutes, as it reaches the pages at
 * once. Bursts of the same request still share one function run.
 */
export const SITE_EVENTS_CACHE: CachePolicy = { browser: 0, cdn: 60, stale: 60 };

/** /api/v1, documented on /developers as cached for about five minutes. */
export const PUBLIC_API_CACHE: CachePolicy = { browser: 60, cdn: 300, stale: 0 };

/**
 * The Cache-Control for a response built from public event reads. Nothing is
 * kept past the next Pacific midnight: a feed read by day (Today, This week)
 * or that drops events once they end must not be served on the next day.
 */
export function eventsCacheControl(policy: CachePolicy, now = new Date()): string {
  const left = Math.max(
    0,
    Math.floor((startOfNextPacificDay(now).getTime() - now.getTime()) / 1000)
  );
  const cdn = Math.min(policy.cdn, left);
  const stale = Math.min(policy.stale, left - cdn);
  return `public, max-age=${Math.min(policy.browser, left)}, s-maxage=${cdn}${
    stale > 0 ? `, stale-while-revalidate=${stale}` : ""
  }`;
}

/** For an error: the next request must ask again. */
export const NO_STORE_CACHE_CONTROL = "no-store";
