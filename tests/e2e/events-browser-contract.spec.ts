import { expect, test } from "@playwright/test";
import { categoryFilterButton, waitForEventsBrowserHydration } from "./events-browser-helpers";

test("a newer filter selection drops an in-flight first page for an older one", async ({ page }) => {
  await page.goto("/events");
  await waitForEventsBrowserHydration(page);

  let releaseHangoutResponse!: () => void;
  const hangoutResponse = new Promise<void>((resolve) => {
    releaseHangoutResponse = resolve;
  });
  let hangoutRequests = 0;
  let hangoutResponded = false;
  let pageRenders = 0;
  // Filter clicks fetch the list as JSON; the page is never re-rendered on
  // the server for them.
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/events" && request.headers().rsc === "1") pageRenders += 1;
  });
  await page.route(/\/api\/events\?/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("cat") === "hangout") {
      hangoutRequests += 1;
      await hangoutResponse;
      await route.continue();
      hangoutResponded = true;
      return;
    }
    await route.continue();
  });

  try {
    await categoryFilterButton(page, "Hang out").click();
    await expect(page).toHaveURL(/\/events\?cat=hangout$/);
    await expect.poll(() => hangoutRequests).toBeGreaterThan(0);
    await categoryFilterButton(page, "All").click();
    await expect(categoryFilterButton(page, "All")).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL(/\/events$/);
  } finally {
    releaseHangoutResponse();
  }
  // The late Hang out page lands, and must not leave the feed filtered.
  await expect.poll(() => hangoutResponded).toBe(true);
  await expect(page).toHaveURL(/\/events$/);
  await expect(page.locator("[data-event-id]")).toHaveCount(2);
  await expect(page.locator("#event-filter-summary")).toHaveText("2 events loaded");
  expect(pageRenders).toBe(0);
});

test("a filter replaced into the URL survives leaving the feed and coming back", async ({ page }) => {
  await page.goto("/events");
  await waitForEventsBrowserHydration(page);
  await categoryFilterButton(page, "Hang out").click();
  await expect(page).toHaveURL(/\/events\?cat=hangout$/);
  await expect(page.locator("#event-filter-summary")).toHaveText("1 matching event");
  await page.getByRole("link", { name: "About" }).first().click();
  await expect(page).toHaveURL(/\/about$/);
  // The router brings back the feed as first rendered, before the filter:
  // the address bar wins.
  await page.goBack();
  await expect(page).toHaveURL(/\/events\?cat=hangout$/);
  await expect(categoryFilterButton(page, "Hang out")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#event-filter-summary")).toHaveText("1 matching event");
  await page.waitForTimeout(800);
  await expect(page).toHaveURL(/\/events\?cat=hangout$/);
});

test("a filter clicked while search is debouncing stays in the URL", async ({ page }) => {
  await page.goto("/events");
  await waitForEventsBrowserHydration(page);

  await page.getByLabel("Search events").fill("Showcase");
  // Well inside the 600ms search debounce.
  await categoryFilterButton(page, "Hang out").click();
  await expect(page).toHaveURL(/cat=hangout&q=Showcase/);
  // Outlast the debounce: its write must carry the click, not the
  // pre-click filters.
  await page.waitForTimeout(1200);
  await expect(page).toHaveURL(/cat=hangout&q=Showcase/);
  await expect(categoryFilterButton(page, "Hang out")).toHaveAttribute("aria-pressed", "true");
});

test("event filters expose accessible state and recovery actions", async ({
  page,
}) => {
  await page.goto("/events");

  const search = page.getByLabel("Search events");
  const summary = page.locator("#event-filter-summary");

  await expect(search).toHaveAttribute(
    "aria-describedby",
    "event-filter-summary"
  );
  await expect(summary).toHaveAttribute("aria-live", "polite");
  await expect(summary).toHaveText("2 events loaded");

  const hangoutFilter = categoryFilterButton(page, "Hang out");
  await hangoutFilter.click();
  await expect(hangoutFilter).toHaveAttribute("aria-pressed", "true");
  await expect(summary).toHaveText("1 matching event");
  await expect(page.getByRole("button", { name: "Clear" })).toBeVisible();

  await search.fill("does-not-match");
  await expect(summary).toHaveText("0 matching events");
  await expect(page.getByText(/No Hang out events match/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Clear filters" })).toBeVisible();

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(summary).toHaveText("2 events loaded");
});

test("club suggestion highlight survives narrowed search results", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/events");

  const search = page.getByLabel("Search events");
  await search.fill("ucr");
  await expect(page.getByRole("listbox", { name: "Clubs" })).toBeVisible();

  for (let i = 0; i < 6; i += 1) {
    await search.press("ArrowDown");
  }

  await search.fill("mcvb");

  await expect(page.getByRole("option", { name: /ucr_mcvb/i })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("calendar shows loading state while month events refresh", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/events");

  const calendarRail = page.getByRole("complementary", {
    name: "Calendar and time filter",
  });
  const calendarHeading = calendarRail.getByRole("heading", { level: 2 });
  await expect(calendarRail).toBeVisible();
  // The calendar follows the feed's first visible day, so it settles on the
  // observed month (May 2026) shortly after load. Wait for that initial sync to
  // finish before testing a navigation fetch — otherwise the stray sync request
  // races the click and the displayed month reads as already-loaded on slow CI.
  await expect(calendarHeading).toHaveText(/may 2026/i);

  let releaseCalendarResponse!: () => void;
  const calendarResponse = new Promise<void>((resolve) => {
    releaseCalendarResponse = resolve;
  });

  // Installed only after the initial sync settled, so the single request it holds
  // open is the one triggered by the Next-month click below.
  await page.route("**/api/events/calendar**", async (route) => {
    await calendarResponse;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ events: [] }),
    });
  });

  const calendarGrid = calendarRail.locator("[aria-busy]").first();
  await calendarRail.getByRole("button", { name: "Next month" }).click();
  await expect(calendarHeading).toHaveText(/june 2026/i);
  await expect(calendarGrid).toHaveAttribute("aria-busy", "true");

  releaseCalendarResponse();
  await expect(calendarGrid).toHaveAttribute("aria-busy", "false");
});

test("calendar trailing next-month days load that month before jumping", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/events");

  const calendarRail = page.getByRole("complementary", {
    name: "Calendar and time filter",
  });
  const calendarHeading = calendarRail.getByRole("heading", { level: 2 });
  await expect(calendarRail).toBeVisible();
  await expect(calendarHeading).toHaveText(/may 2026/i);

  const nextMonthEvent = {
    id: "e2e-next-month-jump",
    title: "E2E Test: Next Month Jump",
    description:
      "A deterministic event used to verify out-of-month calendar jumps.",
    startsAt: "2026-06-01T18:30:00.000-07:00",
    sortAt: "2026-06-01T18:30:00.000-07:00",
    endsAt: "2026-06-01T20:00:00.000-07:00",
    location: "HUB 260",
    host: "Highlander Hub QA",
    hostHandle: "@highlanderhub",
    category: "hangout",
    tags: ["e2e", "calendar"],
    source: "manual",
    sourceUrl: "https://example.com/e2e-next-month-jump",
    hasFreeFood: false,
    rsvpRequired: false,
    scrapedAt: "2026-05-18T12:00:00.000Z",
  };
  let nextMonthRequestCount = 0;

  await page.route("**/api/events/calendar**", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.searchParams.get("start") === "2026-05-31" &&
      url.searchParams.get("end") === "2026-07-11"
    ) {
      nextMonthRequestCount += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ events: [nextMonthEvent] }),
      });
      return;
    }

    await route.continue();
  });

  await calendarRail
    .getByRole("button", { name: "Jump to 2026-06-01" })
    .click();

  // Cursor flips on click; the mocked month fetch can finish later on slow CI runners.
  await expect
    .poll(async () => calendarHeading.textContent(), { timeout: 15_000 })
    .toMatch(/june 2026/i);
  await expect.poll(() => nextMonthRequestCount).toBeGreaterThan(0);
  await expect(calendarRail.locator('[aria-busy="true"]')).toHaveCount(0);
  await expect(page.locator('[data-day-key="2026-06-01"]')).toBeAttached();
  await expect(page.getByText(nextMonthEvent.title)).toBeVisible();
});

test("empty adjacent-month calendar days release the pending jump", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/events");

  const calendarRail = page.getByRole("complementary", {
    name: "Calendar and time filter",
  });
  const calendarHeading = calendarRail.getByRole("heading", { level: 2 });
  await expect(calendarRail).toBeVisible();
  await expect(calendarHeading).toHaveText(/may 2026/i);

  let nextMonthRequestCount = 0;
  await page.route("**/api/events/calendar**", async (route) => {
    const url = new URL(route.request().url());
    if (
      url.searchParams.get("start") === "2026-05-31" &&
      url.searchParams.get("end") === "2026-07-11"
    ) {
      nextMonthRequestCount += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ events: [] }),
      });
      return;
    }

    await route.continue();
  });

  await calendarRail
    .getByRole("button", { name: "Jump to 2026-06-02, no events" })
    .click();

  await expect
    .poll(async () => calendarHeading.textContent(), { timeout: 15_000 })
    .toMatch(/june 2026/i);
  await expect.poll(() => nextMonthRequestCount).toBeGreaterThan(0);
  await expect(calendarRail.locator('[aria-busy="true"]')).toHaveCount(0);

  await page.waitForTimeout(700);
  await page.mouse.wheel(0, 160);

  await expect
    .poll(async () => calendarHeading.textContent(), { timeout: 15_000 })
    .toMatch(/may 2026/i);
});

test("calendar jumps leave the selected day below the sticky search bar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/events");

  const dayKey = "2026-05-20";
  const dayButton = page.getByRole("button", { name: `Jump to ${dayKey}` });
  const dayHeader = page.locator(`[data-day-key="${dayKey}"]`);
  const search = page.getByLabel("Search events");

  await dayButton.click();

  await expect.poll(async () => {
    const searchBox = await search.boundingBox();
    const headerBox = await dayHeader.boundingBox();
    if (!searchBox || !headerBox) return -1;
    return headerBox.y - (searchBox.y + searchBox.height + 8);
  }).toBeGreaterThan(0);
});

test("calendar jumps back to a day that is already loaded", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/events");

  // A month fetch finishing mid-jump re-runs the scroll effect on its own and
  // would hide the bug, so start from a settled calendar.
  const calendarRail = page.getByRole("complementary", {
    name: "Calendar and time filter",
  });
  await expect(calendarRail.getByRole("heading", { level: 2 })).toHaveText(
    /may 2026/i
  );
  await expect(calendarRail.locator('[aria-busy="true"]')).toHaveCount(0);

  const dayKey = "2026-05-20";
  const dayHeader = page.locator(`[data-day-key="${dayKey}"]`);
  const headerTop = () =>
    dayHeader.evaluate((el) => el.getBoundingClientRect().top);

  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight)
  );
  await expect.poll(headerTop).toBeLessThan(0);

  await page.getByRole("button", { name: `Jump to ${dayKey}` }).click();

  await expect.poll(headerTop).toBeGreaterThanOrEqual(0);
});

test("the rail shows the server's counts until the full list arrives, and never a wrong one", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/events/counts**", async (route) => {
    await released;
    await route.continue();
  });
  await page.goto("/events");
  const rail = page.getByRole("complementary", { name: "Browse events" });
  const hangout = rail.getByRole("button", { name: /Hang out/ });
  await expect(hangout).toContainText("1");
  const before = await rail.innerText();

  // No count is known for a new filter yet, so none is shown; the list works.
  await hangout.click();
  await expect(page).toHaveURL(/cat=hangout/);
  await expect(page.locator("[data-event-id]")).toHaveCount(1);
  await expect(rail).not.toContainText(/\d/);

  release();
  await expect(page.locator("#event-filter-summary")).toHaveText("1 matching event");
  await hangout.click();
  await rail.getByRole("button", { name: /^All/ }).first().click();
  await expect.poll(() => rail.innerText()).toBe(before);
});
