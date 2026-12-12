// Design rules a lint rule can't see: CSS and Tailwind tokens. The
// class-string rules live in eslint-rules/design.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const css = read("src/app/globals.css");
const tailwind = read("tailwind.config.ts");

// Strip comments so prose about a banned pattern doesn't trip the check.
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("Home and Events share the skyline and About keeps live flyers below the introduction", () => {
  assert.match(read("src/app/page.tsx"), /<CampusSkyline/);
  const rail = read("src/components/events/EventsRightRail.tsx");
  assert.match(rail, /campus-skyline-day\.webp/);
  assert.match(rail, /campus-skyline-night\.webp/);
  const intro = read("src/components/about/AboutIntro.tsx");
  const trace = read("src/components/about/FlyerTrace.tsx");
  assert.doesNotMatch(intro, /campus-sky|FlyerStack|EventsFeedLink|HowItWorksLink/,
    "Keep the About introduction a single column without hero artwork or calls to action");
  assert.match(trace, /campus-sky/);
  assert.match(trace, /<PostedFlyer event=\{event\}/, "Show the club's own flyer in the calendar example");
  assert.doesNotMatch(intro + trace + read("src/app/about/page.tsx"),
    /CampusSkyline|campus-skyline-|club-flyers\.webp|ribbon|<canvas/i);
});

test("CSS keeps gradient text out and backdrop blur to the search bar", () => {
  assert.doesNotMatch(cssCode, /background-clip:\s*text/);
  const glassRules = [...cssCode.matchAll(/([^{}]+)\{[^{}]*backdrop-filter/g)].map((match) =>
    match[1].trim()
  );
  assert.deepEqual([...new Set(glassRules)], [".event-search-bar"]);
});

test("CSS transitions animate paint and transform, not layout", () => {
  const layout = /\b(?:width|height|top|left|right|bottom|padding|margin)\b/;
  for (const match of cssCode.matchAll(/transition(?:-property)?\s*:([^;]+);/g)) {
    assert.doesNotMatch(match[1], layout, `layout transition in globals.css: ${match[1].trim()}`);
  }
});

test("motion eases out: no ease-in curves in CSS or classes", () => {
  assert.doesNotMatch(cssCode, /\bease-in(?:-out)?\b/);
  const src = readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((file) =>
    /\.tsx?$/.test(file)
  );
  for (const file of src) {
    assert.doesNotMatch(read(`src/${file}`), /["'`\s]ease-in(?:-out)?["'`\s]/, `ease-in in src/${file}`);
  }
});

test("shadows stay quiet: tonal and at most 0.08 opacity", () => {
  const block = tailwind.match(/boxShadow:\s*\{([\s\S]*?)\n\s*\},/);
  assert.ok(block, "boxShadow tokens not found in tailwind.config.ts");
  // Menus float over arbitrary content and need a stronger edge.
  const allowed = new Set(["menu"]);
  for (const [, name, value] of block[1].matchAll(/(\w+):\s*"([^"]+)"/g)) {
    assert.doesNotMatch(value, /rgba?\(0,\s*0,\s*0/, `${name} shadow is black, not ink-tinted`);
    if (allowed.has(name)) continue;
    for (const [, alpha] of value.matchAll(/\/\s*([\d.]+)\)/g)) {
      assert.ok(Number(alpha) <= 0.08, `${name} shadow opacity ${alpha} is above 0.08`);
    }
  }
});

test("two faces: only the display and body font variables", () => {
  const families = tailwind.match(/fontFamily:\s*\{([\s\S]*?)\}/)[1];
  const vars = new Set([...families.matchAll(/var\((--font-[\w-]+)\)/g)].map((match) => match[1]));
  assert.deepEqual([...vars].sort(), ["--font-body", "--font-display"]);
});
