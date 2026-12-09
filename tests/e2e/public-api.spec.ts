import { expect, test } from "@playwright/test";

// The public API over real HTTP, where the headers next.config.js adds meet
// the routes' own. Fixtures carry one event, one deadline, a fundraiser and
// an "other"; only the first two are public.

test("the events list is readable from another site's page", async ({ request }) => {
  const response = await request.get("/api/v1/events?limit=1", {
    headers: { Origin: "https://another-club.example" },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()["access-control-allow-origin"]).toBe("*");
  // About five minutes, as /developers says; less only just before midnight.
  expect(response.headers()["cache-control"]).toMatch(
    /^public, max-age=\d+, s-maxage=\d+$/
  );

  const first = await response.json();
  expect(first.events.map((event: { id: string }) => event.id)).toEqual([
    "e2e-highlander-hub-showcase",
  ]);

  const second = await (
    await request.get(`/api/v1/events?limit=1&cursor=${first.nextCursor}`)
  ).json();
  expect(second.events[0]).toMatchObject({ id: "e2e-student-deadline", kind: "deadline" });
  expect(second.nextCursor).toBeNull();
});

test("a browser's preflight and a failed request still carry CORS headers", async ({
  request,
}) => {
  const preflight = await request.fetch("/api/v1/events", {
    method: "OPTIONS",
    headers: {
      Origin: "https://another-club.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "x-requested-with",
    },
  });
  expect(preflight.ok()).toBe(true);
  expect(preflight.headers()["access-control-allow-origin"]).toBe("*");
  expect(preflight.headers()["access-control-allow-methods"]).toContain("GET");

  // Never public, so not in the API, even by id.
  const hidden = await request.get("/api/v1/events/e2e-fundraiser");
  expect(hidden.status()).toBe(404);
  expect(hidden.headers()["access-control-allow-origin"]).toBe("*");
  expect((await hidden.json()).error.code).toBe("not_found");

  const invalid = await request.get("/api/v1/events?category=carer");
  expect(invalid.status()).toBe(400);
  expect(invalid.headers()["cache-control"]).toBe("no-store");
});

test("the docs page is linked from the footer and shows a request to copy", async ({
  page,
}) => {
  await page.goto("/about");
  await page.locator("footer").getByRole("link", { name: "API" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Highlander Hub Events API" })
  ).toBeVisible();
  await expect(page.getByLabel("Example request")).toContainText("/api/v1/events?limit=5");
});
