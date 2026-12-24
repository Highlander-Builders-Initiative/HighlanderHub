import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  optimizerAllows as allows,
  remotePatterns,
  supabaseOrigin,
} from "./helpers/next-remote-match.mjs";

test("next/image remote patterns do not allow arbitrary HTTPS hosts", () => {
  assert.ok(remotePatterns.length > 0);
  assert.equal(
    remotePatterns.some(
      (pattern) => pattern.protocol === "https" && pattern.hostname === "**"
    ),
    false
  );

  assert.equal(allows("https://evil.example/flyer.jpg"), false);
});

test("next/image remote patterns allow scraper-produced image hosts", () => {
  assert.equal(
    allows(
      "https://scontent-lax7-1.cdninstagram.com/v/t51.82787-15/flyer.jpg"
    ),
    true
  );
  assert.equal(
    allows(
      `${supabaseOrigin}/storage/v1/object/public/submission-flyers/829c3a3b-93fc-47b4-9c16-ee00fa356710.jpg`
    ),
    false
  );
  assert.equal(
    allows(
      `${supabaseOrigin}/storage/v1/object/public/event-flyers/instagram/acm_ucr/3894795737410658767.jpg`
    ),
    true
  );
});

test("optimized flyers stay cached long enough not to re-spend transformations", async () => {
  const { default: nextConfig } = await import("../next.config.js");
  // Supabase answers `cache-control: no-cache`, so this TTL alone decides how
  // often Vercel re-optimizes each flyer variant.
  assert.ok(nextConfig.images.minimumCacheTTL >= 30 * 24 * 60 * 60);
});

test("the optimizer's width ladder stays short", async () => {
  const { default: nextConfig } = await import("../next.config.js");
  const { imageSizes, deviceSizes } = nextConfig.images;
  // Each width is its own transformation and cache entry per flyer; Next's
  // default ladder has 15. Keep the shared ladder small.
  assert.ok(Array.isArray(imageSizes) && Array.isArray(deviceSizes));
  assert.ok(imageSizes.length + deviceSizes.length <= 8);
  // imageSizes must all sit below the smallest device size (Next's contract).
  assert.ok(Math.max(...imageSizes) < Math.min(...deviceSizes));
  // The largest width still covers a 2x desktop flyer without upscaling past it.
  assert.ok(Math.max(...deviceSizes) <= 2048);
});

test("a flyer is only ever made into two files", async () => {
  const { default: nextConfig } = await import("../next.config.js");
  const source = readFileSync(new URL("../src/components/events/EventFlyerImage.tsx", import.meta.url), "utf8");
  const widths = [...source.matchAll(/_FLYER_WIDTH = (\d+);/g)].map((match) => Number(match[1]));
  // Vercel bills each width of each flyer as a transformation, 5,000 a month.
  assert.equal(widths.length, 2);
  const allowed = [...nextConfig.images.imageSizes, ...nextConfig.images.deviceSizes];
  for (const width of widths) assert.ok(allowed.includes(width), `next.config.js must list ${width}`);
  assert.match(source, /loader=\{flyerLoader\}/);
});
