import { expect, test } from "@playwright/test";
import path from "node:path";
import { E2E_FIXTURE_EVENT } from "../../src/lib/events/fixtures";

test("a stored flyer falls back from the optimizer to our route to storage", async ({ page }) => {
  const storage = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "https://placeholder.supabase.co");
  const imageUrl = `${storage.origin}/storage/v1/object/public/event-flyers/instagram/club/posts/1/a.jpg`;
  const event = { ...E2E_FIXTURE_EVENT, imageUrl };
  await page.addInitScript((event) => {
    sessionStorage.setItem("highlanderhub.eventFeed", JSON.stringify({
      path: "/events", scrollY: 0, events: [event], hasMore: false,
      cursor: { sortAt: event.sortAt, id: event.id },
      category: "all", query: "", dayWindow: "all", loadedCount: 1,
      eventId: event.id, eventTop: 100, savedAt: Date.now(),
    }));
    sessionStorage.setItem("highlanderhub.returnScroll", JSON.stringify({
      path: "/events", detailPath: `/events/${event.id}`, scrollY: 0,
      eventId: event.id, eventTop: 100, loadedCount: 1,
    }));
  }, event);

  const tried: string[] = [];
  // Out of transformations, then our route cannot reach storage either.
  await page.route("**/_next/image?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("url") !== imageUrl) return route.continue();
    tried.push("optimizer");
    await route.fulfill({ status: 402, body: "" });
  });
  await page.route("**/api/v1/flyers/**", async (route) => {
    tried.push("route");
    await route.fulfill({ status: 503, body: "" });
  });
  await page.route(imageUrl, async (route) => {
    tried.push("storage");
    await route.fulfill({ path: path.resolve("public/logo_icon.png"), contentType: "image/png" });
  });

  await page.goto("/events");
  const flyer = page.locator(`[data-event-id="${event.id}"] img`).first();
  await expect.poll(() => flyer.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await flyer.getAttribute("src")).toBe(imageUrl);
  expect(tried).toEqual(["optimizer", "route", "storage"]);
});

test("switching flyer sources resets prior failure markers so A -> B -> A retries the optimizer", async ({ page }) => {
  const storage = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "https://placeholder.supabase.co");
  const srcA = `${storage.origin}/storage/v1/object/public/event-flyers/instagram/club/posts/1/a.jpg`;
  const srcB = `${storage.origin}/storage/v1/object/public/event-flyers/instagram/club/posts/1/b.jpg`;
  const eventA = { ...E2E_FIXTURE_EVENT, category: "career" as const, imageUrl: srcA };
  const eventB = { ...eventA, imageUrl: srcB };

  await page.addInitScript((event) => {
    sessionStorage.setItem("highlanderhub.eventFeed", JSON.stringify({
      path: "/events", scrollY: 0, events: [event], hasMore: false,
      cursor: { sortAt: event.sortAt, id: event.id },
      category: "all", query: "", dayWindow: "all", loadedCount: 1,
      eventId: event.id, eventTop: 100, savedAt: Date.now(),
    }));
    sessionStorage.setItem("highlanderhub.returnScroll", JSON.stringify({
      path: "/events", detailPath: `/events/${event.id}`, scrollY: 0,
      eventId: event.id, eventTop: 100, loadedCount: 1,
    }));
  }, eventA);

  let optimizerRecoversForA = false;
  const attemptsForA: string[] = [];

  await page.route((url) => url.pathname === "/api/events", async (route) => {
    const url = new URL(route.request().url());
    const nextEvent = url.searchParams.get("cat") === "career" ? eventB : eventA;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        events: [nextEvent],
        count: 1,
        hasMore: false,
        cursor: { sortAt: nextEvent.sortAt, id: nextEvent.id },
      }),
    });
  });

  await page.route("**/_next/image?*", async (route) => {
    const target = new URL(route.request().url()).searchParams.get("url");
    if (target === srcA) {
      attemptsForA.push("optimizer");
      if (!optimizerRecoversForA) {
        return route.fulfill({ status: 402, body: "" });
      }
      return route.fulfill({ path: path.resolve("public/logo_icon.png"), contentType: "image/png" });
    }
    if (target === srcB) {
      return route.fulfill({ path: path.resolve("public/logo_icon.png"), contentType: "image/png" });
    }
    return route.continue();
  });
  await page.route("**/api/v1/flyers/**", async (route) => {
    attemptsForA.push("route");
    await route.fulfill({ status: 503, body: "" });
  });
  await page.route(srcA, async (route) => {
    attemptsForA.push("storage");
    await route.fulfill({ path: path.resolve("public/logo_icon.png"), contentType: "image/png" });
  });

  await page.goto("/events");
  const flyer = page.locator(`[data-event-id="${eventA.id}"] img`).first();
  // 1) Start on A: optimizer (402) -> route (503) -> storage (200).
  await expect.poll(() => flyer.getAttribute("src")).toBe(srcA);
  await expect.poll(() => flyer.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(attemptsForA).toEqual(["optimizer", "route", "storage"]);

  // 2) Switch the same mounted card to B via filter fetch: B loads via optimizer.
  const careerResponse = page.waitForResponse((res) => new URL(res.url()).searchParams.get("cat") === "career");
  await page.getByRole("button", { name: /^Career\b/ }).click();
  await careerResponse;
  await expect.poll(() => flyer.getAttribute("src")).toContain(encodeURIComponent(srcB));

  // 3) Return to A with optimizer recovered: must retry optimizer instead of skipping straight to storage.
  optimizerRecoversForA = true;
  attemptsForA.length = 0;
  const allResponse = page.waitForResponse((res) => {
    const u = new URL(res.url());
    return u.pathname === "/api/events" && !u.searchParams.has("cat");
  });
  await page.getByRole("complementary", { name: "Browse events" }).getByRole("button", { name: /^All\b/ }).click();
  await allResponse;
  await expect.poll(() => flyer.getAttribute("src")).toContain(encodeURIComponent(srcA));
  await expect.poll(() => flyer.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(attemptsForA).toEqual(["optimizer"]);
});
