import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
  return { state, stored, visit };
}

const NEXT_PAGE = "private, no-cache, no-store, max-age=0, must-revalidate";

test("admin pages, unknown pages and form posts are never stored at the edge", () => {
  for (const path of ["/admin", "/admin/login", "/events/a/b", "/nope"]) {
    assert.equal(edgeCacheKey(request(path), "v1"), null, path);
  }
  for (const path of ["/api/events", "/events"]) {
    assert.equal(edgeCacheKey(request(path, { method: "POST" }), "v1"), null, path);
  }
});

test("a public page is rendered once a minute, and browsers still ask every time", async () => {
  for (const path of ["/", "/events", "/events/abc", "/about", "/privacy", "/terms", "/developers"]) {
    const { state, visit, stored } = edge(() => answer(NEXT_PAGE));
    for (let i = 0; i < 2; i++) {
      const response = await visit(path);
      assert.equal(response.headers.get("cache-control"), NEXT_PAGE, path);
      assert.equal(await response.text(), "body");
    }
    assert.equal(state.renders, 1, path);
    assert.equal([...stored.values()][0].headers.get("cache-control"), "public, s-maxage=60");
    await visit(path, {}, "v2");
    assert.equal(state.renders, 2, "a deploy starts with no stored pages");
  }
});

test("visitors who get a different page never share a stored one", async () => {
  const { state, visit } = edge(() => answer(NEXT_PAGE));
  const variants = [
    ["/events", {}],
    ["/events?when=week", {}],
    ["/events?variant=x&when=today", {}],
    ["/events", { headers: { cookie: "a=b; hh_feed_view=compact" } }],
    ["/events", { headers: { "user-agent": "facebookexternalhit/1.1" } }],
    ["/events", { headers: { "user-agent": "Googlebot/2.1" } }],
    ["/events?_rsc=1", { headers: { rsc: "1" } }],
    ["/events?_rsc=1", { headers: { rsc: "1", "next-router-prefetch": "1" } }],
    ["/events?_rsc=1", { headers: { rsc: "1", "next-url": "/about" } }],
  ];
  for (const [path, init] of variants) await visit(path, init);
  assert.equal(state.renders, variants.length);
  for (const [path, init] of variants) await visit(path, init);
  assert.equal(state.renders, variants.length);
});

test("a signed-in admin always gets a fresh page and leaves no copy", async () => {
  const { state, visit, stored } = edge(() => answer(NEXT_PAGE));
  const admin = { headers: { cookie: "hh_feed_view=cards; hh_admin_session=1.a" } };
  await visit("/events", admin);
  await visit("/events", admin);
  assert.equal(state.renders, 2);
  assert.equal(stored.size, 0);
});

test("an error or a page that sets a cookie is not stored", async () => {
  for (const init of [{ status: 404 }, { status: 500 }, { headers: { "set-cookie": "a=b" } }]) {
    const { visit, stored } = edge(() => answer(NEXT_PAGE, init));
    await visit("/events/abc");
    assert.equal(stored.size, 0);
  }
});

test("no public page reads a cookie or header the stored copies do not tell apart", () => {
  const src = new URL("../src/", import.meta.url);
  const readers = readdirSync(src, { recursive: true })
    .filter((file) => /\.tsx?$/.test(file) && !/(^|\/)admin[/.]/.test(file))
    .filter((file) => /from "next\/headers"/.test(readFileSync(new URL(encodeURI(file), src), "utf8")));
  assert.deepEqual(
    readers,
    ["app/events/page.tsx"],
    "add what the page reads to pageVariant() in cloudflare/edge-cache.mjs, or visitors get each other's pages"
  );
  const page = readFileSync(new URL("app/events/page.tsx", src), "utf8");
  assert.equal(page.match(/cookies\(\)/g).length, 1);
  assert.match(
    readFileSync(new URL("components/events/events-filters.ts", src), "utf8"),
    /FEED_VIEW_COOKIE = "hh_feed_view"/
  );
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

test("main deploys itself only after every other CI job passes", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const jobs = [...ci.slice(ci.indexOf("\njobs:")).matchAll(/^ {2}([\w-]+):$/gm)].map(([, name]) => name);
  const deploy = ci.slice(ci.indexOf("\n  deploy:"));
  const needs = deploy.match(/needs: \[(.+)\]/)[1].split(", ");
  assert.deepEqual(needs, jobs.filter((name) => name !== "deploy"), "add the new job to deploy's `needs`");
  assert.match(deploy, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(deploy, /run: npm run deploy/);
});
