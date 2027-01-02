import {
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  createViewRoute,
  listStatusesRoute,
  listTasksRoute,
  problemType,
  removeProjectMemberRoute,
  reorderTaskRoute,
  type Task,
} from "@resolay/schema";
import { returnToWindow, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `M${uniqueSuffix().toUpperCase()}`,
      name: "Planning team",
      visibility: "public",
    },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const todo = statuses.find(({ type }) => type === "unstarted");
  const started = statuses.find(({ type }) => type === "started");
  if (!todo || !started) throw new Error("Missing task statuses");
  return {
    api,
    team,
    path: `/teams/${team.key}`,
    task: async (title: string, other = false) =>
      (
        await api.request(createTaskRoute, {
          body: {
            projectId: team.id,
            title,
            statusId: other ? started.id : todo.id,
          },
        })
      ).task,
    tasks: async () =>
      api.requestAll(listTasksRoute, {
        query: { project: team.key, sort: "manual" },
      }),
    manual: (taskGrouping: "none" | "status" = "none") =>
      api.request(createViewPreferencesRoute, {
        body: {
          type: "workspace",
          viewType: "allTasks",
          project: team.key,
          preferences: { orderManually: true, taskGrouping },
        },
      }),
  };
}

const patch = /\/api\/v1\/teams\/[^/]+\/task-order$/;
const read = (url: string) =>
  new URL(url).searchParams.get("sort") === "manual";
const handle = (page: Page, task: Task) =>
  page.getByRole("button", { name: `Move ${task.identifier}`, exact: true });
const titles = (page: Page) => page.locator("[data-task-rows] [id$=title]");
const ids = (tasks: readonly { id: string }[]) => tasks.map(({ id }) => id);

test("manual order keys move the focused row within its group and can be undone", async ({
  page,
}) => {
  const { api, path, task, manual } = await setup();
  const a = await task("Plan A");
  const b = await task("Plan B");
  const c = await task("Plan C");
  await task("Other group", true);
  await openSignedIn(page, api, path);
  const link = page.getByRole("link", { name: b.identifier });
  const writes: unknown[] = [];
  await page.route(patch, (route) => {
    writes.push(route.request().postDataJSON());
    return route.continue();
  });
  await link.press("Alt+ArrowUp");
  await expect(handle(page, b)).toHaveCount(0);

  await manual("status");
  await page.reload();
  await expect(handle(page, b)).toBeVisible();
  await link.press("x");
  await expect(handle(page, b)).toHaveCount(0);
  await link.press("Alt+ArrowDown");
  await link.press("Escape");
  const group = page.getByRole("region", { name: "Todo", exact: true });
  const groupTitles = group.locator("[id$=title]");
  await expect(groupTitles).toHaveText([a.title, b.title, c.title]);
  await link.press("Alt+ArrowDown");
  await expect(
    page.getByRole("status").filter({
      hasText: `${b.identifier} moved after ${c.identifier}`,
    }),
  ).toBeVisible();
  await expect(groupTitles).toHaveText([a.title, c.title, b.title]);
  await expect(link).toBeFocused();
  await link.press("Alt+ArrowDown");
  await expect(link).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(groupTitles).toHaveText([a.title, b.title, c.title]);
  await expect(link).toBeFocused();
  await link.press("Alt+Shift+ArrowUp");
  await expect(
    page.getByRole("status").filter({
      hasText: `${b.identifier} moved before ${a.identifier}`,
    }),
  ).toBeVisible();
  await expect(groupTitles).toHaveText([b.title, a.title, c.title]);
  expect(writes).toEqual([
    { taskId: b.id, after: c.id },
    { taskId: b.id, before: c.id },
    { taskId: b.id, before: a.id },
  ]);
});

for (const refused of [false, true]) {
  test(`pending moves are sent in order when the first ${refused ? "is refused" : "succeeds"}`, async ({
    page,
  }) => {
    const { api, path, task, tasks, manual } = await setup();
    const a = await task("Plan A");
    const b = await task("Plan B");
    const c = await task("Plan C");
    const d = await task("Plan D");
    await manual();
    await openSignedIn(page, api, path);
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const bodies: unknown[] = [];
    await page.route(patch, async (route) => {
      bodies.push(route.request().postDataJSON());
      if (bodies.length > 1) return route.continue();
      first.resolve();
      await release.promise;
      if (refused) {
        return route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: problemType("forbidden"),
            title: "Move refused",
            status: 403,
          },
        });
      }
      return route.continue();
    });
    try {
      await handle(page, b).press("Alt+ArrowDown");
      await first.promise;
      await expect(titles(page)).toHaveText([
        "Plan A",
        "Plan C",
        "Plan B",
        "Plan D",
      ]);
      await expect(handle(page, b)).toBeFocused();
      await handle(page, d).press("Alt+ArrowUp");
      await expect(titles(page)).toHaveText([
        "Plan A",
        "Plan C",
        "Plan D",
        "Plan B",
      ]);
      expect(bodies).toEqual([{ taskId: b.id, after: c.id }]);
    } finally {
      release.resolve();
    }
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: `${d.identifier} moved before ${b.identifier}` }),
    ).toBeVisible();
    const expected = refused ? [a, d, b, c] : [a, c, d, b];
    await expect(titles(page)).toHaveText(expected.map(({ title }) => title));
    expect(ids(await tasks())).toEqual(ids(expected));
    expect(bodies).toEqual([
      { taskId: b.id, after: c.id },
      { taskId: d.id, before: b.id },
    ]);
    if (refused)
      await expect(page.getByRole("alert")).toContainText("Move refused");
  });
}

test("a filtered saved view stays in team order and another member rereads on focus", async ({
  page,
  browser,
}) => {
  const { api, team, task, tasks } = await setup();
  const a = await task("Plan A");
  const hidden = await task("Other work");
  const b = await task("Plan B");
  const c = await task("Plan C");
  const reader = await newReader(api, team);
  const view = await api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: "Planning queue",
      shared: true,
      display: { taskGrouping: "none", orderManually: true },
      filter: [{ field: "text", operator: "is", values: ["Plan"] }],
    },
  });
  const path = `/teams/${team.key}/views/${view.id}`;
  const theirContext = await browser.newContext();
  try {
    const theirs = await theirContext.newPage();
    await stopFollowingChanges(theirs);
    await openSignedIn(theirs, reader.api, path);
    await expect(titles(theirs)).toHaveText(["Plan A", "Plan B", "Plan C"]);
    await theirs.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await openSignedIn(page, api, path);
    await handle(page, a).press("Alt+Shift+ArrowDown");
    await expect(
      page.getByText(`${a.identifier} moved after ${c.identifier}`),
    ).toBeVisible();
    expect(ids(await tasks())).toEqual(ids([hidden, b, c, a]));
    await handle(page, a).press("Alt+ArrowUp");
    await expect(
      page.getByText(`${a.identifier} moved before ${c.identifier}`),
    ).toBeVisible();
    expect(ids(await tasks())).toEqual(ids([hidden, b, a, c]));
    await theirs.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });
    await returnToWindow(theirs);
    await expect(titles(theirs)).toHaveText(["Plan B", "Plan A", "Plan C"]);
  } finally {
    await theirContext.close();
  }
});

test("grouped Undo follows the preceding task when the original slot was last", async ({
  page,
}) => {
  const { api, team, path, task, tasks, manual } = await setup();
  const a = await task("Plan A");
  const other = await task("Started separately", true);
  const b = await task("Plan B");
  const c = await task("Plan C");
  const reader = await newReader(api, team);
  await manual("status");
  await openSignedIn(page, api, path);
  const group = page.getByRole("region", { name: "Todo", exact: true });
  await expect(handle(page, c)).toBeVisible();
  await expect(handle(page, other)).toHaveCount(0);
  await handle(page, c).press("Alt+Shift+ArrowUp");
  await expect(group.locator("[id$=title]")).toHaveText([
    "Plan C",
    "Plan A",
    "Plan B",
  ]);
  await expect(
    page.getByText(`${c.identifier} moved before ${a.identifier}`),
  ).toBeVisible();
  await reader.api.request(reorderTaskRoute, {
    params: { key: team.key },
    body: { taskId: b.id, before: a.id },
  });
  const saved = page.waitForResponse(
    (response) => patch.test(response.url()) && response.ok(),
  );
  await page.keyboard.press("Control+z");
  expect((await saved).request().postDataJSON()).toEqual({
    taskId: c.id,
    after: b.id,
  });
  expect(ids(await tasks())).toEqual(ids([b, c, a, other]));
});

test("a committed move with a lost answer is read again without a second write", async ({
  page,
}) => {
  const { api, path, task, manual } = await setup();
  const a = await task("Plan A");
  const b = await task("Plan B");
  await manual();
  await openSignedIn(page, api, path);
  let writes = 0;
  await page.route(patch, async (route) => {
    writes += 1;
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("failed");
  });
  const reread = page.waitForResponse(
    (response) => read(response.url()) && response.ok(),
  );
  await handle(page, b).press("Alt+ArrowUp");
  await expect(page.getByRole("alert")).toContainText(
    "Could not confirm the move",
  );
  await reread;
  await expect(titles(page)).toHaveText([b.title, a.title]);
  expect(writes).toBe(1);
});

test("a visitor reads the manual list without move handles", async ({
  page,
}) => {
  const { api, team, path, task, manual } = await setup();
  const a = await task("Plan A");
  const b = await task("Plan B");
  const reader = await newReader(api, team);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  await manual();
  await openSignedIn(page, reader.api, path);
  await expect(titles(page)).toHaveText([a.title, b.title]);
  await expect(handle(page, a)).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test.describe(`move menu at ${width}px`, () => {
    test.use({ hasTouch: width === 390, viewport: { width, height: 840 } });
    test("chooses Manual, opens the move menu and hides handles when selecting", async ({
      page,
    }, info) => {
      const { api, team, path, task } = await setup();
      const reader = await newReader(api, team);
      const a = await task("Plan the first delivery with the team");
      const b = await task("Review the next set of tasks");
      await openSignedIn(page, reader.api, path);
      const row = page.getByRole("listitem").filter({
        has: page.getByRole("link", { name: `${b.identifier} ${b.title}` }),
      });
      await row.screenshot({ path: info.outputPath("priority.png") });
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("menuitemradio", { name: "Manual", exact: true })
        .click();
      await expect(
        page.getByText(
          "Moving a task changes the order for everyone on this team.",
        ),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const move = handle(page, b);
      await expect(move).toBeVisible();
      if (width === 390) {
        const [box, title] = await boxesOf(move, row.locator("[id$=title]"));
        expect(box.height).toBe(44);
        expect(box.x + box.width).toBeLessThanOrEqual(title.x);
      }
      await row.screenshot({ path: info.outputPath("manual.png") });
      await move.hover();
      await row.screenshot({ path: info.outputPath("hover.png") });
      if (width === 390) await move.tap();
      else {
        await page
          .getByRole("checkbox", { name: `Select ${b.identifier}` })
          .focus();
        await page.keyboard.press("Tab");
        await expect(move).toBeFocused();
        await page.keyboard.press("Enter");
      }
      await expect(
        page.getByRole("menuitem", { name: "Move to top", exact: true }),
      ).toBeVisible();
      await page
        .getByRole("menuitem", { name: "Move to top", exact: true })
        .click();
      await expect(titles(page)).toHaveText([b.title, a.title]);
      await expect(move).toBeFocused();
      await move.press("Space");
      await expect(
        page.getByRole("menuitem", { name: "Move down", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Undo", exact: true }).click();
      await expect(titles(page)).toHaveText([a.title, b.title]);
      await page
        .getByRole("checkbox", { name: `Select ${b.identifier}` })
        .focus();
      await page.keyboard.press("Space");
      await expect(move).toHaveCount(0);
      await page.keyboard.press("Escape");
      if (width === 390) {
        await setWorkerOffline(page.context(), true);
        await expect(move).toHaveAttribute("aria-disabled", "true");
        await expect(titles(page)).toHaveText([a.title, b.title]);
        await setWorkerOffline(page.context(), false);
        await expect(move).not.toHaveAttribute("aria-disabled", "true");
      }
      await page.getByRole("button", { name: "Board", exact: true }).click();
      await expect(page.getByText("Switch to List to reorder")).toBeVisible();
      await expect(move).toHaveCount(0);
    });
  });
}
