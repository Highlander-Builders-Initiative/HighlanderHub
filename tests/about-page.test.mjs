import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { importTsModule } from "./helpers/import-ts-module.mjs";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("About introduces the students before explaining the calendar", () => {
  const source = read("src/app/about/page.tsx");
  const intro = read("src/components/about/AboutIntro.tsx");
  assert.match(source, /<AboutIntro>\s*<FlyerTrace/);
  assert.match(intro, /<h1[^>]*>\s*About Highlander Hub\s*<\/h1>/);
  assert.match(intro, /UC Riverside students[\s\S]+How the calendar works/);
  assert.match(intro, /TRACKED_ACCOUNT_COUNT\.toLocaleString/);
});

test("About links to HBI and describes both technical and creative members", () => {
  const section = read("src/app/about/page.tsx").match(/<section aria-labelledby="hbi-heading"[\s\S]*?<\/section>/)?.[0];
  assert.ok(section, "Keep the HBI section on About");
  assert.match(section, /href=\{HBI_ABOUT_URL\}[^>]*>\s*Highlander Builders Initiative/);
  assert.match(section, /engineers|developers/i, "Describe HBI’s technical members");
  assert.match(section, /creatives|designers/i, "Include HBI’s creative members");
});

test("About keeps shared typography and visible answers", () => {
  const source = read("src/app/about/page.tsx");
  const css = read("src/app/globals.css");
  assert.match(source, /<main className="brand-type/);
  assert.match(source, /className="reading-column about-story"/);
  assert.match(css, /\.reading-column h2\s*\{/);
  assert.doesNotMatch(source, /FlyerWall|Reveal|uppercase|bg-ink text-canvas/);
  assert.doesNotMatch(css, /flyer-wall/);
  assert.match(source, /<dl[\s\S]*<dt>[\s\S]*<dd>/);
  assert.match(source, /campusRunTimes\(\)/);
  assert.match(source, /@hbi\.ucr/);
  assert.doesNotMatch(source, /Accordion|AboutFaq|<details/);
});

test("the flyer trace keeps product data in the feed's UI face, flat", () => {
  const trace = read("src/components/about/FlyerTrace.tsx");

  assert.match(trace, /<EventCard event=\{event\}/);
  assert.match(trace, /\[--font-body:var\(--font-ui\)\]/);
  assert.doesNotMatch(trace, /shadow-cardHover/);
});

test("run times follow campus time across daylight saving", async () => {
  const { campusRunTimes } = await importTsModule("src/lib/run-schedule.ts");
  // Intl puts a narrow no-break space before AM/PM.
  const times = (iso) => campusRunTimes(new Date(iso)).map((t) => t.replace(/\s/g, " "));

  assert.deepEqual(times("2026-09-27T12:00:00Z"), ["1 AM", "9 AM", "5 PM"]);
  assert.deepEqual(times("2026-12-01T12:00:00Z"), ["12 AM", "8 AM", "4 PM"]);
});
