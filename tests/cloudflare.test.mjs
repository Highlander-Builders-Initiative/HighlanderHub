import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import nextConfig from "../next.config.js";
import {
  edgeCacheKey,
  IMAGE_CACHE_CONTROL,
  isStorable,
  withEdgeCache,
} from "../cloudflare/edge-cache.mjs";

const SITE = "https://highlanderhub.app";
const request = (path, init) => new Request(`${SITE}${path}`, init);
const answer = (cacheControl, init = {}) =>
  new Response("body", { ...init, headers: { "cache-control": cacheControl, ...init.headers } });

/** withEdgeCache over a Map, counting how often the site itself answers. */
function edge(render, version = "v1") {
  const stored = new Map();
  const cache = {
    match: async (key) => stored.get(key)?.clone(),
    put: async (key, response) => void stored.set(key, response),
  };
  const state = { renders: 0 };
  const visit = async (path, init, on = version) => {
    const pending = [];
    const response = await withEdgeCache(
      request(path, init),
      { cache, version: on, waitUntil: (work) => pending.push(work) },
      async () => {
        state.renders += 1;
        return render();
      }
    );
    await Promise.all(pending);
    return response;
  };
  return { state, visit };
}

test("pages are never stored at the edge", () => {
  for (const path of ["/", "/events", "/events/abc", "/admin", "/admin/login"]) {
    assert.equal(edgeCacheKey(request(path), "v1"), null, path);
  }
  assert.equal(edgeCacheKey(request("/api/events", { method: "POST" }), "v1"), null);
});

test("only responses a shared cache may keep are stored", () => {
  assert.ok(isStorable(answer("public, max-age=0, s-maxage=60")));
  assert.ok(isStorable(answer("public, max-age=2678400")));
  for (const policy of ["no-store", "private, max-age=60", "public, max-age=0", "public, max-age=60, s-maxage=0"]) {
    assert.equal(isStorable(answer(policy)), false, policy);
  }
  assert.equal(isStorable(answer("public, s-maxage=60", { status: 404 })), false);
  assert.equal(isStorable(answer("public, s-maxage=60", { headers: { "set-cookie": "a=b" } })), false);
});

test("feed JSON is rendered once until the next deploy", async () => {
  const { state, visit } = edge(() => answer("public, max-age=0, s-maxage=60"));
  await visit("/api/events/counts?v=1");
  assert.equal(await (await visit("/api/events/counts?v=1")).text(), "body");
  assert.equal(state.renders, 1);
  await visit("/api/events/counts?v=2");
  await visit("/api/events/counts?v=1", {}, "v2");
  assert.equal(state.renders, 3);
});

test("a flyer is optimized once per format and kept for a month", async () => {
  const { state, visit } = edge(() => new Response("image"));
  const flyer = "/_next/image?url=x&w=384&q=75";
  const webp = { headers: { accept: "image/avif,image/webp,*/*" } };
  const first = await visit(flyer, webp);
  assert.equal(first.headers.get("cache-control"), IMAGE_CACHE_CONTROL);
  await visit(flyer, webp);
  assert.equal(state.renders, 1);
  // Never WebP to a browser that did not ask for it.
  await visit(flyer);
  assert.equal(state.renders, 2);
  assert.match(IMAGE_CACHE_CONTROL, new RegExp(`max-age=${nextConfig.images.minimumCacheTTL}$`));
});

test("a refused or failed image is asked for again", async () => {
  const { state, visit } = edge(() => new Response("no", { status: 504 }));
  await visit("/_next/image?url=x&w=384&q=75");
  const again = await visit("/_next/image?url=x&w=384&q=75");
  assert.equal(again.headers.get("cache-control"), null);
  assert.equal(state.renders, 2);
});

test("public/_headers repeats next.config.js for files Cloudflare serves itself", async () => {
  const rules = {};
  let path;
  for (const line of readFileSync(new URL("../public/_headers", import.meta.url), "utf8").split("\n")) {
    if (line.startsWith("/")) rules[(path = line)] = {};
    const header = line.match(/^ {2}([\w-]+): (.+)$/);
    if (header) rules[path][header[1]] = header[2];
  }

  const configured = await nextConfig.headers();
  const everywhere = configured.find(({ source }) => source === "/:path*").headers;
  const files = configured.find(({ source }) => source.includes("club-avatars"));
  const cacheControl = files.headers.find(({ key }) => key === "Cache-Control").value;

  assert.equal(
    rules["/*"]["X-Content-Type-Options"],
    everywhere.find(({ key }) => key === "X-Content-Type-Options").value
  );
  for (const file of ["/club-avatars/*", "/favicon.ico", "/icon-:size.png", "/apple-touch-icon.png", "/logo_icon_80.png", "/manifest.json"]) {
    assert.equal(rules[file]?.["Cache-Control"], cacheControl, `public/_headers must list ${file}`);
  }
  assert.match(rules["/_next/static/*"]["Cache-Control"], /immutable/);
});

test("a deploy strips local .env values from the bundle and checks migrations", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(scripts["build:cloudflare"], /strip-bundled-env\.mjs$/);
  assert.match(scripts.deploy, /^PRODUCTION_DEPLOY=1 npm run build:cloudflare && /);
});
