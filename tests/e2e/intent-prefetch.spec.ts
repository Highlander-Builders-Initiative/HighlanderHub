import { expect, test } from "@playwright/test";
import { E2E_FIXTURE_EVENT } from "../../src/lib/events/fixtures";

// Route prefetching is disabled by Next in development.
test.skip(process.env.PLAYWRIGHT_PRODUCTION !== "1", "Requires production prefetching");

test("the site nav prefetches on intent, not on every page view", async ({ page }) => {
  const prefetches: string[] = [];
  page.on("request", (request) => {
    if (request.headers()["next-router-prefetch"] === "1") {
      prefetches.push(new URL(request.url()).pathname);
    }
  });
  for (const path of ["/", "/about", "/events", `/events/${E2E_FIXTURE_EVENT.id}`]) {
    await page.goto(path);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(800);
    expect(prefetches, path).toEqual([]);
  }
  await page.goto("/");
  await page.getByRole("link", { name: "About", exact: true }).first().hover();
  await expect.poll(() => prefetches).toContain("/about");
});

test("a phone fetches About's loading screen ahead of the tap, and nothing else", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const prefetches = new Set<string>();
  page.on("request", (request) => {
    if (request.headers()["next-router-prefetch"] === "1") {
      prefetches.add(new URL(request.url()).pathname);
    }
  });
  await page.goto("/events");
  await expect.poll(() => [...prefetches]).toEqual(["/about"]);
  await page.waitForTimeout(800);
  expect([...prefetches]).toEqual(["/about"]);
  await context.close();
});

test("the feed and its cards prefetch on intent, not on sight", async ({ page }) => {
  const prefetches: string[] = [];
  page.on("request", (request) => {
    if (request.headers()["next-router-prefetch"] === "1") {
      prefetches.push(new URL(request.url()).pathname);
    }
  });
  const count = (match: (path: string) => boolean) => prefetches.filter(match).length;

  // Each is a dynamic server render: a page view alone must not start one.
  await page.goto("/about");
  await page.waitForTimeout(1500);
  expect(count((path) => path === "/events")).toBe(0);
  await page.getByRole("link", { name: "Events", exact: true }).first().hover();
  await expect.poll(() => count((path) => path === "/events")).toBeGreaterThan(0);

  await page.goto("/events");
  await page.waitForTimeout(1500);
  expect(count((path) => path.startsWith("/events/"))).toBe(0);
  await page.locator(`[data-event-id="${E2E_FIXTURE_EVENT.id}"]`).hover();
  await expect.poll(() => count((path) => path === `/events/${E2E_FIXTURE_EVENT.id}`)).toBeGreaterThan(0);
});
