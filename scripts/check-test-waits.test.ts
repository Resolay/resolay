import { expect, test } from "vitest";
import { checkTestWaits } from "./check-test-waits.ts";

test("browser tests wait for state, act once and compare positions in the same layout", () => {
  expect(
    checkTestWaits(`await page.waitForTimeout(100);
    await new Promise(done => setTimeout(done, 30));
    await expect(async () => { await title.fill("New"); }).toPass();
    await expect.poll(() => page.reload()).toBeTruthy();
    const title = await text.boundingBox();
    const box = await row.boundingBox();
    await Promise.all([first.boundingBox(), last.boundingBox()]);
    await context.setOffline(true);
    const suffix = randomBytes(3).toString("hex");
    await expect.poll(() => setWorkerOffline(context, true)).toBeTruthy();
    await context.clearCookies();
    await button.click();
    await page.setViewportSize(viewport);
    await boxesOf(item, bar);
  `)
      .map((error) => Number.parseInt(error, 10))
      .sort((a, b) => a - b),
  ).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 14]);
  expect(
    checkTestWaits(`test.setTimeout(1000);
    const suffix = uniqueSuffix();
    await setWorkerOffline(context, true);
    await page.getByRole("button").click();
    await expect.poll(() => page.title()).toBe("Done");
    const before = await row.boundingBox();
    await resizeApp(page, size);
    await clickAfterSessionEnds(button);
    const after = await row.boundingBox();
    await expect(async () => {
      const [item, bar] = await boxesOf(row, toolbar);
      expect(item.y).toBeLessThan(bar.y);
    }).toPass();
  `),
  ).toEqual([]);
});

test("a fixed team key needs a separate workspace", () => {
  const create = 'api.request(createTeamRoute, { body: { key: "TEAM" } })';
  expect(
    checkTestWaits(`test("a", async ({page}) => { await ${create}; });`),
  ).toHaveLength(1);
  expect(
    checkTestWaits(
      `test("a", async ({emptyWorkspace: {page, url}}) => { await ${create}; });`,
    ),
  ).toEqual([]);
});

test("page assertions use at least the usual time to observe the result", () => {
  expect(
    checkTestWaits(`
    await expect(row).toBeVisible({ timeout: 4_999 });
    await expect.soft(name).toHaveText("Ada", { timeout: 200 });
    await expect.poll(read, { timeout: 1_000 }).toBe(2);
    await expect(row).toHaveCount(0, { timeout: 1500 });
    await expect(row).toBeVisible({ timeout: 5_000 });
    await expect(row).toBeVisible();
    await page.goto("/", { timeout: 3000 });
  `).map((error) => Number.parseInt(error, 10)),
  ).toEqual([2, 3, 4, 5]);
});

test("request completion removes a request by identity", () => {
  expect(
    checkTestWaits(`let pending = 0;
    page.on("request", (request) => {
      if (isRead(request)) pending += 1;
    });
    const done = (request) => {
      if (isRead(request)) pending -= 1;
    };
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    context.on("requestfailed", done);
    context.on("requestfailed", () => pending--);`),
  ).toEqual(["6 Track in-flight requests with a Set or watchReads."]);
  expect(
    checkTestWaits(`let pending = 0;
    context.on("request", () => ++pending);
    context.on("requestfailed", () => pending--);`),
  ).toEqual(["3 Track in-flight requests with a Set or watchReads."]);
  expect(
    checkTestWaits(`const pending = new Set();
    page.on("request", (request) => pending.add(request));
    const done = (request) => pending.delete(request);
    page.on("requestfinished", done);
    page.on("requestfailed", done);
    let completed = 0;
    let remaining = 2;
    context.on("requestfinished", () => { completed++; remaining--; });`),
  ).toEqual([]);
});

test("page readiness comes from a specific response or UI state", () => {
  expect(
    checkTestWaits(`await page.waitForLoadState("networkidle");
    await page.waitForLoadState("domcontentloaded");
    await expect(page.getByRole("heading")).toBeVisible();`),
  ).toEqual(["1 Wait for a specific response or UI state."]);
});
