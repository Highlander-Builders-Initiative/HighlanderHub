import { expect, test } from "@playwright/test";

test("About opens with a single reading column and keeps the example below it", async ({ page }) => {
  await page.goto("/about");
  const header = page.locator("article > header");
  const title = header.getByRole("heading", { level: 1, name: "About Highlander Hub" });
  await expect(title).toBeVisible();
  await expect(header.locator("a, button, img, canvas, figure")).toHaveCount(0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const heading = await title.boundingBox();
    const lead = await header.locator("p").first().boundingBox();
    expect(lead!.y).toBeGreaterThanOrEqual(heading!.y + heading!.height);
    expect(lead!.x).toBeCloseTo(heading!.x, 0);
    await expect(page.locator("article > header + #how figure")).toBeVisible();
    expect(await page.evaluate(() => document.body.scrollWidth)).toBe(width);
  }
});

test("the calendar explanation is restored after navigating away from its anchor", async ({ page }) => {
  await page.goto("/about#how");
  const walkthrough = page.getByRole("region", { name: "How the calendar works" });
  await expect(walkthrough.getByRole("heading", { level: 2 })).toBeInViewport();
  await page.locator("main > header").getByRole("link", { name: "Events", exact: true }).click();
  await expect(page.getByLabel(/Search events/i)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/about#how$/);
  await expect(walkthrough.getByRole("figure")).toBeVisible();
});

test("About cycles listings and keeps manual controls under reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/about#how");
  const examples = page.getByRole("figure", { name: "Examples from the calendar" });
  const current = examples.locator("[data-event-id]:visible");
  await expect(current).toBeVisible();
  const initial = await current.getAttribute("href");
  await expect(current).not.toHaveAttribute("href", initial!, { timeout: 8500 });
  await examples.getByRole("button", { name: "Pause examples" }).press("Enter");
  await expect(examples.getByRole("button", { name: "Play examples" })).toBeVisible();
  await examples.getByRole("button", { name: "Previous example" }).click();
  await expect(current).toHaveAttribute("href", initial!);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(examples.getByRole("button", { name: "Play examples" })).toBeHidden();
  await examples.getByRole("button", { name: "Next example" }).click();
  await expect(current).not.toHaveAttribute("href", initial!);
  const destination = await current.getAttribute("href");
  await current.click();
  await expect(page).toHaveURL(destination!);
  await page.getByRole("dialog").getByRole("button", { name: "Close event" }).click();
  await expect(page).toHaveURL(/\/about#how$/);
  await expect(examples).toBeVisible();
});
