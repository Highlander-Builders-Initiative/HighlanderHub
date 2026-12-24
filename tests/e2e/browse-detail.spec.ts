import { expect, test } from "@playwright/test";
import { E2E_FIXTURE_EVENT } from "../../src/lib/events/fixtures";
import { waitForEventsBrowserHydration } from "./events-browser-helpers";

test("a full card's text uses the height of its desktop flyer slot", async ({ page }) => {
  await page.goto("/events");
  // The fixture has no image, so the text column reports its natural height.
  const card = page.locator(`[data-event-id="${E2E_FIXTURE_EVENT.id}"]`);
  for (const width of [1440, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(card.getByRole("heading")).toHaveCSS("font-size", "20px");
    await expect(card.getByText(E2E_FIXTURE_EVENT.location!)).toHaveCSS("font-size", "16px");
    await expect(card).toHaveCSS("padding-block", "14px");
    const height = await card.evaluate(el => el.firstElementChild!.getBoundingClientRect().height);
    expect(Math.abs(height - 150), "Keep the text spaced to match the 150px flyer slot").toBeLessThan(3);
  }
});

test("browses events and opens detail", async ({ page }) => {
  await page.goto("/events");

  await expect(page.getByLabel(/Search events/i)).toBeVisible();
  await waitForEventsBrowserHydration(page);

  await page
    .getByRole("link", {
      name: /E2E Test: Highlander Hub Showcase/i,
    })
    .click();

  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "E2E Test: Highlander Hub Showcase" })
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close event" })).toBeVisible();
  const calendarButton = dialog.getByRole("button", { name: /Add to calendar/i });
  await expect(calendarButton).toBeVisible();
  await calendarButton.click();
  await expect(dialog.getByRole("link", { name: /Apple Calendar/i })).toBeVisible();
  await expect(dialog.getByRole("link", { name: /Google Calendar/i })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Share/i })).toBeVisible();
});
