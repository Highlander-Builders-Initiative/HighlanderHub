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
  const notFound = read("src/app/not-found.tsx");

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

test("Supabase-backed event routes are request-time rendered, except event detail", () => {
  // The Supabase client is hardwired to no-store. Cross-request caching is
  // done at the data layer (see event-guardrails), and these routes render
  // per request: the feed reads its view cookie and its search params.
  assert.match(read("src/app/page.tsx"), /export const dynamic = "force-dynamic"/);
  assert.match(read("src/app/events/page.tsx"), /export const dynamic = "force-dynamic"/);
  assert.match(read("src/app/api/events/route.ts"), /export const dynamic = "force-dynamic"/);

  // Event detail is ISR: built on a path's first visit, none at deploy, so a
  // build with placeholder Supabase keys reads nothing. Its reads all run
  // inside the Data Cache, where a no-store fetch does not make a page dynamic.
  const detail = read("src/app/events/[id]/page.tsx");
  assert.doesNotMatch(detail, /force-dynamic/);
  assert.match(detail, /export const revalidate = 300;/);
  assert.match(detail, /export async function generateStaticParams\(\): Promise<\{ id: string \}\[\]> \{\s*return \[\];\s*\}/);
  // A cookie or header read on the way to it would make it dynamic again.
  for (const path of [
    "src/app/layout.tsx",
    "src/app/@modal/default.tsx",
    "src/app/events/layout.tsx",
    "src/app/events/[id]/layout.tsx",
    "src/app/events/[id]/page.tsx",
    "src/components/events/EventsFeedPage.tsx",
  ]) {
    assert.doesNotMatch(read(path), /\b(cookies|headers|draftMode|connection)\(/, path);
  }
});
