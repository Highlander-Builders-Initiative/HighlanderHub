import { expect, test, type Page } from "@playwright/test";

async function pageLayout(page: Page, path: string) {
  await page.goto(path);
  // During streaming, the About placeholder and its replacement can coexist.
  const content = page.locator('main:visible:not([aria-busy="true"])');
  await content.locator(":scope > footer").waitFor();
  return content.evaluate(async (main) => {
    await document.fonts.ready;
    const header = main.querySelector("header")!;
    const footer = main.querySelector("footer")!;
    return {
      height: header.offsetHeight,
      logo: header.querySelector("a")!.getBoundingClientRect().left,
      nav: header.querySelector("nav")!.getBoundingClientRect().right,
      font: getComputedStyle(header.querySelector("nav")!).fontFamily,
      ink: getComputedStyle(main).color,
      paper: getComputedStyle(footer).backgroundColor,
      columns: getComputedStyle(footer.firstElementChild!).gridTemplateColumns,
      footerHeight: footer.offsetHeight,
    };
  });
}

for (const [width, colorScheme] of [[1280, "light"], [390, "dark"]] as const) {
  test(`public pages share navigation, colors and footer at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const home = await pageLayout(page, "/");
    const browse = page.getByRole("link", { name: "Browse events", exact: true });
    const action = await browse.evaluate(el => getComputedStyle(el).backgroundColor);
    for (const path of ["/events", "/about", "/developers", "/privacy", "/terms", "/missing-page"]) {
      expect(await pageLayout(page, path), `Match the Home header, palette and footer on ${path}`).toEqual(home);
      if (path !== "/events") {
        await expect(page.getByRole("main")).toHaveCSS("background-color", home.paper);
      }
      expect(await page.evaluate(() => document.body.scrollWidth), path).toBe(width);
    }
    await expect(browse).toHaveCSS("background-color", action);
  });
}

test("Home shortcuts use the labels of the filters they open", async ({ page }) => {
  await page.goto("/");
  const topics = await page.getByRole("navigation", { name: "Browse by topic" })
    .locator('a[href*="cat="]').evaluateAll(links => links.map(link => ({
      category: new URL((link as HTMLAnchorElement).href).searchParams.get("cat"),
      label: link.textContent!.trim(),
    })));
  expect(topics.length).toBeGreaterThan(0);
  await page.goto("/events");
  const filters = page.getByRole("group", { name: "Filter events by category" });
  for (const { category, label } of topics) {
    await expect(filters.locator(`button[data-id="${category}"]`).getByText(label, { exact: true })).toBeVisible();
  }
});
