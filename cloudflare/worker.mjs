// The Worker Cloudflare runs: the site as OpenNext builds it, behind the edge
// cache. `npm run build:cloudflare` writes .open-next/.
import site from "../.open-next/worker.js";
import { withEdgeCache } from "./edge-cache.mjs";

const worker = {
  fetch(request, env, ctx) {
    return withEdgeCache(
      request,
      {
        cache: caches.default,
        version: env.VERSION.id,
        waitUntil: (work) => ctx.waitUntil(work),
      },
      (original) => site.fetch(original, env, ctx)
    );
  },
};

export default worker;
