import { expect, test } from "@playwright/test";

test("home marquee wraps auto motion and manual drag", async ({ page }) => {
  // Both fixture events fit on desktop. A phone needs the looping strip.
  await page.setViewportSize({ width: 390, height: 1000 });
  await page.goto("/");

  const track = page.locator("[data-marquee-track]");
  await expect(track).toBeVisible();

  const position = () => track.evaluate((el) =>
    new DOMMatrixReadOnly(getComputedStyle(el).transform).m41
  );
  const firstX = await position();
  await expect.poll(position).toBeLessThan(firstX);

  await page.getByRole("button", { name: "Pause scrolling flyers" }).click();
  const pausedX = await position();
  await page.waitForTimeout(250);
  expect(await position()).toBe(pausedX);

  const box = await track.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;

  const y = box.y + Math.min(box.height / 2, 120);
  await page.mouse.move(box.x + 320, y);
  await page.mouse.down();
  await page.mouse.move(box.x - 700, y, { steps: 8 });
  await page.mouse.up();

  const draggedX = await track.evaluate((el) => {
    const width = Number(el.getAttribute("data-marquee-width"));
    const style = window.getComputedStyle(el);
    const x = new DOMMatrixReadOnly(style.transform).m41;
    return { width, x };
  });

  expect(draggedX.x).not.toBe(pausedX);
  expect(draggedX.width).toBeGreaterThan(0);
  expect(draggedX.x).toBeLessThanOrEqual(0);
  expect(draggedX.x).toBeGreaterThan(-draggedX.width);

  // The drag ended offscreen. Wheel over the strip and allow the browser
  // to dispatch the wheel event and Motion to paint its new transform.
  await page.mouse.move(180, y);
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, 900);
  await page.keyboard.up("Shift");

  await expect.poll(position).not.toBe(draggedX.x);
  const wheeledX = await track.evaluate((el) => {
    const width = Number(el.getAttribute("data-marquee-width"));
    const style = window.getComputedStyle(el);
    const x = new DOMMatrixReadOnly(style.transform).m41;
    return { width, x };
  });

  expect(wheeledX.x).not.toBe(draggedX.x);
  expect(wheeledX.x).toBeLessThanOrEqual(0);
  expect(wheeledX.x).toBeGreaterThan(-wheeledX.width);

  await page.getByRole("button", { name: "Resume scrolling flyers" }).click();
  await expect.poll(position).not.toBe(wheeledX.x);
});

test("a short lineup shows each event once and gives missing flyers a title", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const track = page.locator("[data-marquee-track]");
  await expect(track.getByRole("link")).toHaveCount(2);
  await expect(track.getByText("E2E Test: Highlander Hub Showcase")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 1000 });
  await expect(track.locator("[data-marquee-tile]")).toHaveCount(4);
  await expect(page.getByRole("button", { name: "Pause scrolling flyers" })).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(track.locator("[data-marquee-tile]")).toHaveCount(2);
});
