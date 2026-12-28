import {
  ChangedTasks,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  listActivityTasksRoute,
  listStatusesRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openWithoutChanges } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const tasks = "/activity?group=task";
const route = "**/api/v1/activity/tasks?*";
const button = (p: Page) =>
  p.getByRole("button", { name: /^Mark reviewed through/ });
const refresh = (p: Page) =>
  p.getByRole("button", { name: "Refresh", exact: true });
const status = (p: Page) => p.getByRole("status", { name: "Changes" });
async function choosePeriod(page: Page, name: string) {
  await page.getByRole("button", { name: /^Period/ }).click();
  await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
}
async function prepare(page: Page) {
  const { api } = await workspace();
  const key = `P${uniqueSuffix(4).toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Printing" },
  });
  const reader = await newReader(api, team, "Kit");
  const writer = await newReader(api, team, "Oren");
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const create = async (title: string, question?: string, done = false) => {
    const statusId = statuses.find(
      (s) => s.type === (done ? "completed" : "unstarted"),
    )?.id;
    const body = {
      projectId: team.id,
      statusId,
      title,
      ...(question && { assigneeId: reader.user.id, handoffNote: question }),
    };
    return (await writer.api.request(createTaskRoute, { body })).task;
  };
  const first = await create(
    "Choose a cover stock",
    "Can we use the recycled paper?",
  );
  const comment = (body: string) =>
    writer.api.request(createCommentRoute, {
      params: { ref: first.id },
      body: { body },
    });
  await comment("Samples are in the studio.");
  await create("Send the proof to the printer", undefined, true);
  await create("Confirm the print run");
  await openWithoutChanges(page, reader.api);
  return { reader, first, comment };
}

test("By task keeps one question first, restores the row and advances to the newest of two queued reviews", async ({
  page,
  context,
}) => {
  test.setTimeout(60000);
  const { reader, first, comment } = await prepare(page);
  await page.goto("/activity?kind=status");
  await page.getByRole("button", { name: "By task", exact: true }).click();
  const link = page.getByRole("link", {
    name: `${first.identifier} ${first.title}`,
  });
  await expect(link).toHaveAccessibleDescription(
    /^Todo .*hand-off.*recycled paper.*Kit.*Waiting .*Oren commented.*1 unread comment$/i,
  );
  await expect(link.locator('[data-status-type="unstarted"]')).toBeVisible();
  await expect(link).not.toContainText("Held");
  await expect(page.locator("main")).not.toContainText("0 unread comments");
  await expect(status(page)).toContainText(/yesterday .* to today /);
  await expect(status(page)).not.toContainText("Joined teams");
  await expect(page.locator("[data-row]").first()).toHaveText(
    /Choose a cover stock/,
  );
  await expect(status(page)).toContainText("3 changed");
  await expect(button(page)).toBeVisible();
  const assigned = page.getByRole("link", { name: "Waiting for you" });
  await expect(assigned).toHaveAttribute("href", "/my-tasks/assigned");
  await page.emulateMedia({ colorScheme: "light" });
  for (const width of [1280, 390, 640]) {
    await resizeApp(page, { width, height: 850 });
    const [age, title] = await boxesOf(
      link.locator("time"),
      link.getByText(first.title),
    );
    expect(Math.abs(age.y - title.y)).toBeLessThan(5);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  }
  await link.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("[data-row]").nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(first.identifier));
  await page.goBack();
  await expect(link).toBeFocused();
  const key = `review:${reader.user.id}:joined`;
  const stored = () => page.evaluate((k) => localStorage.getItem(k), key);
  expect(await stored()).toBeNull();
  await comment("One more sample.");
  const other = await context.newPage();
  const response = other.waitForResponse(route);
  await other.goto(tasks);
  const fresh = ChangedTasks.parse(await (await response).json());
  await expect(button(other)).toBeVisible();
  await page.evaluate(
    (k) =>
      new Promise<void>((ready) => {
        void navigator.locks.request(
          k,
          () =>
            new Promise<void>((release) => {
              window.addEventListener("release", () => release(), {
                once: true,
              });
              ready();
            }),
        );
      }),
    key,
  );
  const waiting = () =>
    page.evaluate(
      async (k) =>
        (await navigator.locks.query()).pending?.filter((l) => l.name === k)
          .length,
      key,
    );
  await button(other).click();
  await expect.poll(waiting).toBe(1);
  await button(page).click();
  await expect.poll(waiting).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event("release")));
  await expect(status(page)).toContainText("Reviewed through");
  expect(JSON.parse((await stored()) ?? "null")).toEqual({
    asOf: fresh.asOf,
    lastSeq: fresh.lastSeq,
  });
  await expect(link).toBeVisible();
  await expect(status(page)).toContainText("3 changed");
  await refresh(page).click();
  await expect(status(page)).toContainText("No changes");
  await assigned.click();
  await expect(page).toHaveURL(/\/my-tasks\/assigned$/);
  await expect(
    page.getByRole("link", { name: first.identifier }),
  ).toBeVisible();
  await page.goBack();
  await expect(button(page)).toBeVisible();
  await page.getByRole("button", { name: "By day", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Kind: Status" }),
  ).toBeVisible();
});

test("a long right-to-left task leaves its whole age inside the row", async ({
  page,
}) => {
  const { reader, first } = await prepare(page);
  const title = "مراجعة الغلاف وإرسال النسخة للطباعة ".repeat(7).trim();
  const data = await reader.api.request(listActivityTasksRoute, {
    query: {
      mode: "changes",
      since: new Date(Date.now() - 86400000).toISOString(),
    },
  });
  const sample = ChangedTasks.parse(data).rows.find(
    (row) => row.task.id === first.id,
  );
  if (!sample?.request) throw new Error("Expected a hand-off");
  await page.clock.setFixedTime(new Date(data.asOf));
  await page.route(route, (r) =>
    r.fulfill({
      json: {
        ...data,
        rows: [
          {
            ...sample,
            task: { ...sample.task, title },
            holder: { ...sample.holder, name: "مراجعةالغلاف".repeat(10) },
            at: new Date(Date.parse(data.asOf) - 6 * 60000).toISOString(),
          },
        ],
      },
    }),
  );
  await page.goto(tasks);
  const row = page.getByRole("link", { name: `${first.identifier} ${title}` });
  for (const width of [320, 390, 1280]) {
    await resizeApp(page, { width, height: 850 });
    await expect(row.locator("time")).toContainText("6 min");
    const [age, area] = await boxesOf(row.locator("time"), row);
    if (!age || !area) throw new Error("Expected both the row and its age");
    expect(age.x + age.width).toBeLessThanOrEqual(area.x + area.width);
  }
});

test("a partial, failed, dated or offline read cannot mark a review and the day feed remains available", async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);
  const { reader } = await prepare(page);
  const query = {
    mode: "changes",
    since: new Date(Date.now() - 86400000).toISOString(),
  } as const;
  const data = ChangedTasks.parse(
    await reader.api.request(listActivityTasksRoute, { query }),
  );
  const sample = data.rows.find((r) => r.request);
  if (!sample?.request || !sample.holderSince)
    throw new Error("Expected a hand-off");
  const { request, holderSince } = sample;
  const rows = Array.from({ length: 51 }, (_, i) => ({
    ...sample,
    task: {
      ...sample.task,
      id: crypto.randomUUID(),
      identifier: `JOB-${i + 1}`,
    },
    isBlocked: true,
    isWaiting: false,
    waitingSince: undefined,
    request: i === 0 ? request : null,
    actor: request.author,
    action: "updated",
    at: holderSince,
    updatedAt: holderSince,
    unreadComments: 0,
  }));
  await page.route(route, (r) => r.fulfill({ json: { ...data, rows } }));
  await page.goto(tasks);
  await expect(page.locator("[data-row]")).toHaveCount(50);
  const first = page.locator("[data-row]").first();
  await expect(first).toHaveAccessibleDescription(
    /^(?!.*Oren.*Oren).*hand-off.*Blocked/i,
  );
  await expect(first.getByTitle("Blocked")).toBeVisible();
  await expect(page.locator("[data-row]").nth(1)).toHaveAccessibleDescription(
    /^(?!.*No note).*Assigned by Oren$/,
  );
  const reviewHint = page.getByText("Show all 51 tasks to mark them reviewed.");
  await expect(reviewHint).toBeVisible();
  await expect(button(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Show more" }).click();
  await expect(page.locator("[data-row]").last()).toBeFocused();
  await expect(button(page)).toBeVisible();
  await expect(reviewHint).toBeHidden();
  await choosePeriod(page, "Last 7 days");
  await expect(page.getByRole("button", { name: "Show more" })).toBeVisible();
  await page.getByRole("button", { name: "Show more" }).click();
  await expect(button(page)).toHaveCount(0);
  await page.route(route, (r) => r.fulfill({ status: 400 }), { times: 1 });
  await choosePeriod(page, "Since last review");
  await page
    .getByRole("button", { name: "Last 24 hours", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Period: Last 24 hours" }),
  ).toBeVisible();
  await page.route(route, (r) => r.fulfill({ status: 404 }));
  await choosePeriod(page, "Since last review");
  await expect(page.getByText(/Could not load changes/)).toBeVisible();
  await expect(button(page)).toHaveCount(0);
  await page.getByRole("button", { name: "By day", exact: true }).click();
  await expect(
    page.getByRole("list", { name: "Activity entries" }),
  ).toBeVisible();
  await page.unroute(route);
  await page.route(route, (r) => r.fulfill({ status: 503 }), { times: 1 });
  await page.getByRole("button", { name: "By task", exact: true }).click();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(button(page)).toBeVisible();
  await page.getByRole("button", { name: "By day", exact: true }).click();
  await page.evaluate(() =>
    Object.defineProperty(navigator, "locks", { value: undefined }),
  );
  await page.getByRole("button", { name: "By task", exact: true }).click();
  await expect(page.getByText("This tab only")).toBeVisible();
  await button(page).click();
  await expect(status(page)).toContainText("Reviewed through");
  await refresh(page).click();
  await expect(status(page)).toContainText("No changes");
  await page.getByRole("button", { name: /Teams: Joined/ }).click();
  await page
    .getByRole("menuitemcheckbox", { name: "All", exact: true })
    .click();
  await expect(status(page)).toContainText(
    "No review saved on this browser. Showing the last 24 hours.",
  );
  await setWorkerOffline(context, true);
  await expect(page.getByText("Connect to review")).toBeVisible();
  await expect(button(page)).toHaveCount(0);
});

test("reviewing after a refused mark replaces it once and preserves a newer review from another tab", async ({
  page,
  context,
}) => {
  const { reader, comment } = await prepare(page);
  const key = `review:${reader.user.id}:joined`;
  const refused = {
    lastSeq: Number.MAX_SAFE_INTEGER,
    asOf: new Date().toISOString(),
  };
  await page.evaluate(
    ({ key, refused }) => localStorage.setItem(key, JSON.stringify(refused)),
    { key, refused },
  );
  const stored = () =>
    page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
  await page.goto(tasks);
  await expect(status(page)).toContainText("Review is ahead");
  expect(await stored()).toEqual(refused);
  await comment("Please check the color.");
  const other = await context.newPage();
  const fallback = other.waitForResponse(
    (r) => r.url().includes("/api/v1/activity/tasks?") && r.ok(),
  );
  await other.goto(tasks);
  await expect(status(other)).toContainText("Review is ahead");
  const { asOf, lastSeq } = ChangedTasks.parse(await (await fallback).json());
  await button(other).click();
  await expect(status(other)).toContainText("Reviewed through");
  await expect(status(other)).not.toContainText("Review is ahead");
  expect(await stored()).toEqual({ asOf, lastSeq });
  await button(page).click();
  await expect(status(page)).toContainText("Reviewed through");
  expect(await stored()).toEqual({ asOf, lastSeq });
  await refresh(page).click();
  await expect(status(page)).toContainText("No changes");
});
