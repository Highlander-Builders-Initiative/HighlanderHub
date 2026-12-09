/**
 * How long a browser (a minute) and the CDN (five minutes, then ten more
 * while it refetches in the background) may reuse a response built from
 * public event reads. The data behind it is re-checked every five minutes at
 * most (EVENTS_CACHE_TTL_SECONDS in lib/events), so a shorter CDN time would
 * buy freshness the data does not have. An admin edit busts the Data Cache,
 * not the CDN: it reaches these responses within that window.
 */
export const EVENTS_CACHE_CONTROL =
  "public, max-age=60, s-maxage=300, stale-while-revalidate=600";

/** For an error: the next request must ask again. */
export const NO_STORE_CACHE_CONTROL = "no-store";
