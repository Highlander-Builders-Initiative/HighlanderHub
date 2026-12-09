import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { importTsModule } from "./helpers/import-ts-module.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const { AnimatedBackground } = await importTsModule("src/components/core/animated-background.tsx");

function render(props) {
  return renderToStaticMarkup(
    React.createElement(
      AnimatedBackground,
      props,
      ["cards", "compact"].map((id) =>
        React.createElement("button", { key: id, "data-id": id, className: "pill" }, id)
      )
    )
  );
}

test("the selected item carries the one highlight, with its classes", () => {
  const html = render({ defaultValue: "compact", className: "rounded-full bg-ink/[0.06]", transition: { duration: 0 } });
  assert.match(html, /<button data-id="cards" class="relative inline-flex pill" data-checked="false">/);
  assert.match(html, /<button data-id="compact" class="relative inline-flex pill" data-checked="true">/);
  assert.equal(html.match(/class="absolute inset-0 rounded-full bg-ink\/\[0\.06\]"/g)?.length, 1);
  assert.ok(html.indexOf('data-checked="true"') < html.indexOf("absolute inset-0"));
  assert.match(html, /<span class="relative z-10 flex w-full items-center justify-center">compact<\/span>/);
});

test("a class function tints the highlight for the active item, and none shows with no selection", () => {
  const tinted = render({ defaultValue: "cards", className: (id) => `tint-${id}` });
  assert.match(tinted, /class="absolute inset-0 tint-cards"/);
  const none = render({ className: "wash" });
  assert.doesNotMatch(none, /absolute inset-0/);
  assert.doesNotMatch(none, /data-checked="true"/);
});

test("the feed ships no animation library: the highlight slides with the platform", () => {
  const source = read("src/components/core/animated-background.tsx");
  assert.doesNotMatch(source, /from "motion/);
  assert.match(source, /prefers-reduced-motion: reduce/);
  assert.match(source, /if \(duration <= 0\)/);
  const feedFiles = readdirSync(new URL("../src/components/events", import.meta.url))
    .filter((file) => /\.tsx?$/.test(file));
  for (const file of feedFiles) {
    assert.doesNotMatch(read(`src/components/events/${file}`), /from "motion/, file);
  }
  // The calendar's nav buttons wash on hover with CSS alone.
  const calendar = read("src/components/events/EventsMiniCalendar.tsx");
  assert.doesNotMatch(calendar, /AnimatedBackground/);
  assert.equal(calendar.match(/hover:bg-ink\/\[0\.06\]/g)?.length, 3);
});
