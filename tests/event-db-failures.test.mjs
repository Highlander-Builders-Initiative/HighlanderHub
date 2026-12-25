import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(
  new URL("../src/lib/events/index.ts", import.meta.url),
  "utf8"
);

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("event queries do not turn Supabase errors into empty UI states", () => {
  assert.doesNotMatch(source, /if \(error\) \{\s*console\.error\("getEvents failed:"[\s\S]*?return \[\];\s*\}/);
  assert.doesNotMatch(source, /if \(error\) \{\s*console\.error\("getEventById failed:"[\s\S]*?return null;\s*\}/);
  assert.match(source, /throw new Error\(`Unable to load \$\{operation\}/);
  assert.match(source, /console\.error\(`\[events-db\] \$\{operation\} failed`/);
  assert.match(source, /console\.warn\(`\[events-db\] \$\{operation\} attempt \$\{attempt\} failed`/);
});

test("missing detail rows still use the not-found path", () => {
  assert.match(source, /const row = data\?\.\[0\];/);
  assert.match(source, /if \(!row\) return null;/);
});

test("unknown routes render the app-level not-found page", () => {
  const notFound = read("src/app/not-found.tsx") + read("src/components/ui/NotFoundPage.tsx");

  assert.match(notFound, /function NotFound/);
  assert.match(notFound, /<Masthead \/>/);
  assert.match(notFound, /<Footer \/>/);
  assert.match(notFound, /href="\/events"/);
});

test("admin dashboard lists active events with the same filter as the feed", () => {
  const adminPage = read("src/app/admin/(dashboard)/page.tsx");
  assert.doesNotMatch(adminPage, /sevenDaysAgo/);
  assert.match(adminPage, /\.or\(activeEventFilter\(nowIso\)\)/);
});

test("Supabase-backed event routes are request-time rendered", () => {
  // The Supabase client is hardwired to no-store. Cross-request caching is
  // done at the data layer (see event-guardrails), and these routes render
  // per request: the feed reads its view cookie and its search params.
  for (const path of [
    "src/app/page.tsx",
    "src/app/events/page.tsx",
    "src/app/api/events/route.ts",
    "src/app/api/events/counts/route.ts",
    // Not ISR: each event is visited hours apart, so its stored copy had
    // expired by the next visit and every visit paid to write it again.
    "src/app/events/[id]/page.tsx",
  ]) {
    const source = read(path);
    assert.match(source, /export const dynamic = "force-dynamic"/, path);
    assert.doesNotMatch(source, /export const revalidate|generateStaticParams/, path);
  }
});
