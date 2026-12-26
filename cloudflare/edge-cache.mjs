// Cloudflare keeps no copy of what a Worker answers, so without this every
// flyer view would be optimized again and every feed JSON rendered again. This
// stores the responses that say a CDN may (`s-maxage`), in the data center
// that served them.

// Flyer paths never change (they carry the post id) and the site's own images
// have hashed names, so a finished image is good for as long as
// images.minimumCacheTTL in next.config.js, which the adapter does not read.
export const IMAGE_CACHE_CONTROL = "public, max-age=2678400";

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

/** `render(request)`, answered from `cache` when it holds the response. */
export async function withEdgeCache(request, { cache, version, waitUntil }, render) {
  const key = edgeCacheKey(request, version);
  if (!key) return render(request);

  const held = await cache.match(key);
  if (held) return held;

  let response = await render(request);
  if (
    response.status === 200 &&
    isImage(new URL(request.url)) &&
    !response.headers.has("cache-control")
  ) {
    response = new Response(response.body, response);
    response.headers.set("cache-control", IMAGE_CACHE_CONTROL);
  }
  if (isStorable(response)) waitUntil(cache.put(key, response.clone()));
  return response;
}
