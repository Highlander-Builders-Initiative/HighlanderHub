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
