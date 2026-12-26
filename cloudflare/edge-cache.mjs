// Cloudflare keeps no copy of what a Worker answers, so without this every
// flyer view would be optimized again and every page and feed JSON rendered
// again. This stores public pages for a minute, and the other responses that
// say a CDN may (`s-maxage`), in the data center that served them.
import { createHash } from "node:crypto";
import isBotModule from "next/dist/shared/lib/router/utils/is-bot.js";

// Flyer paths never change (they carry the post id) and the site's own images
// have hashed names, so a finished image is good for as long as
// images.minimumCacheTTL in next.config.js, which the adapter does not read.
export const IMAGE_CACHE_CONTROL = "public, max-age=2678400";

// How long a public page is served as it was rendered. Rendering one costs
// several times the 10 ms of CPU Workers Free allows a request.
const PAGE_SECONDS = 60;
// What Next sends for these pages: browsers still ask on every visit.
const PAGE_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate";

// The public pages. A page listed here must look the same to every visitor,
// except for what pageVariant() tells apart.
const isPage = (url) =>
  /^\/(about|privacy|terms|developers|events|events\/[^/]+)?$/.test(url.pathname);

const cookie = (request, name) =>
  (request.headers.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1];

/** Everything besides the address that changes how a public page renders. */
function pageVariant(request, version) {
  const variant = [
    version,
    // The feed's saved view (FEED_VIEW_COOKIE), read by /events.
    cookie(request, "hh_feed_view") === "compact",
    // Next streams a page's title and preview tags into the body, except for
    // the bots that only look for them in the head.
    isBotModule.getBotType(request.headers.get("user-agent") ?? "") ?? null,
    // A click inside the site fetches the part of the page that changes. These
    // are the headers in Next's `vary`.
    ...["rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch", "next-url"].map(
      (name) => request.headers.get(name)
    ),
  ];
  return createHash("sha256").update(JSON.stringify(variant)).digest("hex");
}

const isImage = (url) => url.pathname === "/_next/image";

/** The URL a response is stored under, or null when it must not be. */
export function edgeCacheKey(request, version) {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (isImage(url)) {
    // The optimizer answers with WebP only to browsers that accept it.
    url.searchParams.set("webp", String(/image\/webp/.test(request.headers.get("accept") ?? "")));
    return url.href;
  }
  if (url.pathname.startsWith("/api/") || url.pathname.endsWith("/event.ics")) {
    // A deploy may change the JSON's shape; it starts with an empty cache.
    url.searchParams.set("deploy", version);
    return url.href;
  }
  // An admin sees an edit at once, not a copy from before it.
  if (isPage(url) && cookie(request, "hh_admin_session") === undefined) {
    url.searchParams.set("variant", pageVariant(request, version));
    return url.href;
  }
  return null;
}

/** Whether a shared cache may keep this response. */
export function isStorable(response) {
  const policy = response.headers.get("cache-control") ?? "";
  return (
    response.status === 200 &&
    !response.headers.has("set-cookie") &&
    /\bpublic\b/.test(policy) &&
    /\b(s-maxage|max-age)=[1-9]/.test(policy) &&
    !/\bs-maxage=0\b/.test(policy)
  );
}

function withCacheControl(response, value) {
  const copy = new Response(response.body, response);
  copy.headers.set("cache-control", value);
  return copy;
}

/** `render(request)`, answered from `cache` when it holds the response. */
export async function withEdgeCache(request, { cache, version, waitUntil }, render) {
  const key = edgeCacheKey(request, version);
  if (!key) return render(request);

  const url = new URL(request.url);
  const page = isPage(url);
  const held = await cache.match(key);
  if (held) return page ? withCacheControl(held, PAGE_CACHE_CONTROL) : held;

  const response = await render(request);
  if (page) {
    if (response.status === 200 && !response.headers.has("set-cookie")) {
      waitUntil(cache.put(key, withCacheControl(response.clone(), `public, s-maxage=${PAGE_SECONDS}`)));
    }
    return response;
  }

  const answer =
    response.status === 200 && isImage(url) && !response.headers.has("cache-control")
      ? withCacheControl(response, IMAGE_CACHE_CONTROL)
      : response;
  if (isStorable(answer)) waitUntil(cache.put(key, answer.clone()));
  return answer;
}
