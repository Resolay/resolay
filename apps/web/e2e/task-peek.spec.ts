import AxeBuilder from "@axe-core/playwright";
import {
  archiveTaskRoute,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  deleteCommentRoute,
  latestCommentsShown,
  listNotificationsRoute,
  listStatusesRoute,
  problemMediaType,
  problemType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { goOfflineDuringActorRead } from "./actor-pages.ts";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `K${suffix}`, name: `Kiln ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Vera ${suffix}`);
  const other = await newReader(api, project, `Otis ${suffix}`);
  const newTask = async (title: string, fields: object = {}) => {
    const body = { projectId: project.id, title, ...fields };
    return (await api.request(createTaskRoute, { body })).task;
  };
  return { api, project, me, other, newTask };
}

const linkOf = (page: Page, task: Task) =>
  page.getByRole("main").getByRole("link", { name: task.identifier });
const buttonOf = (page: Page, task: Task) =>
  page.getByRole("button", { name: `Peek at ${task.identifier}` });
const peekAt = (page: Page, task: Task) =>
  page.getByRole("dialog", { name: `Peek at ${task.identifier}` });
const headingOf = (page: Page, task: Task) =>
  peekAt(page, task).getByRole("heading", {
    name: `Peek at ${task.identifier}`,
  });
const taskCount = (page: Page) =>
  page.getByRole("heading", { level: 1 }).locator("..");

for (const layout of ["list", "board"] as const)
  test(`Space on a task of a ${layout} shows it with one read, and Space or Esc goes back to the same place`, async ({
    page,
  }) => {
    const { project, me, other, newTask } = await team();
    for (let index = 0; index < 12; index += 1)
      await newTask(`Filler ${index}`);
    const task = await newTask("Glaze the bowl", {
      assigneeId: me.user.id,
      delegateId: other.user.id,
      description: "Two **thin** coats.\n\n![kiln](https://example.test/k.png)",
    });
    await page.setViewportSize({ width: 1280, height: 480 });
    await stopFollowingChanges(page);
    await openSignedIn(page, me.api, `/teams/${project.key}?view=${layout}`);
    const link = linkOf(page, task);
    const preload = [
      `/api/v1/tasks/${task.identifier}?include=graph%2CpullRequests`,
      `/api/v1/tasks/${task.identifier}/timeline`,
      `/api/v1/tasks/${task.identifier}/subscribers?limit=200`,
    ].map((path) =>
      page
        .waitForResponse((response) => {
          const { pathname, search } = new URL(response.url());
          return pathname + search === path;
        })
        .then((response) => response.finished()),
    );
    await link.focus();
    await page.keyboard.press("x");
    await expect(link).toHaveAccessibleDescription(/^Selected/);
    const url = page.url();
    const scroll = await page.evaluate("scrollY");
    await Promise.all(preload);
    const sent: string[] = [];
    page.on("request", (request) => sent.push(request.url()));

    const answered = page.waitForEvent("requestfinished", (request) =>
      commentsRead(new URL(request.url())),
    );
    await page.keyboard.press("Space");
    const peek = peekAt(page, task);
    await expect(headingOf(page, task)).toBeFocused();
    await answered;
    await expect(
      peek.getByText("Glaze the bowl", { exact: true }),
    ).toBeVisible();
    await expect(peek.locator("dt")).toHaveText([
      "Status",
      "Assignee",
      "Holder",
    ]);
    await expect(peek.locator("dd")).toHaveText([
      "Backlog",
      me.user.displayName,
      other.user.displayName,
    ]);
    await expect(peek).toContainText(
      "Two **thin** coats.\n\n![kiln](https://example.test/k.png)",
      { useInnerText: true },
    );
    await expect(peek.getByText("Description shortened")).toHaveCount(0);
    await expect(peek.getByText("Saved copy")).toHaveCount(0);
    const { violations } = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .analyze();
    expect(violations).toEqual([]);

    await page.keyboard.press("Space");
    await expect(peek).toHaveCount(0);
    await expect(link).toBeFocused();
    await page.keyboard.press("Space");
    await expect(headingOf(page, task)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(peek).toHaveCount(0);
    await expect(link).toBeFocused();
    await expect(link).toHaveAccessibleDescription(/^Selected/);
    expect(page.url()).toBe(url);
    expect(await page.evaluate("scrollY")).toBe(scroll);
    const reads = sent
      .filter((each) => !each.includes("changesOnly=true"))
      .map((each) => new URL(each))
      .filter(({ pathname }) => pathname.startsWith("/api/"))
      .map(({ pathname, search }) => pathname + search);
    expect(reads).toEqual([
      `/api/v1/tasks/${task.identifier}?include=comments`,
    ]);
  });

test("Space keeps its own meaning on the checkbox, on Close, while a card is dragged and with single-key shortcuts off", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Wedge the clay");
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const peek = peekAt(page, task);
  const link = linkOf(page, task);
  const box = page.getByRole("checkbox", { name: `Select ${task.identifier}` });
  await box.focus();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await expect(peek).toHaveCount(0);

  await link.focus();
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(peek.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await expect(link).toBeFocused();

  await page.goto(`/teams/${project.key}?view=board`);
  await link.focus();
  const dataTransfer = await page.evaluateHandle("new DataTransfer()");
  await link.dispatchEvent("dragstart", { dataTransfer });
  await expect(page.locator("[data-dragging]")).toHaveCount(1);
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await link.dispatchEvent("dragend", { dataTransfer });
  await expect(page.locator("[data-dragging]")).toHaveCount(0);
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();

  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );
  await page.keyboard.press("Space");
  await expect(peek).toHaveCount(0);
  await buttonOf(page, task).focus();
  await page.keyboard.press("Space");
  await expect(headingOf(page, task)).toBeFocused();
});

test("holding Space opens or closes the dialog once and scrolls the page only with single-key shortcuts off", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  for (let index = 0; index < 20; index += 1) await newTask(`Shard ${index}`);
  const task = await newTask("Hold the ladle");
  await page.setViewportSize({ width: 1280, height: 400 });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const link = linkOf(page, task);
  await link.focus();
  await page.evaluate("scrollTo(0, 0)");
  const scrolled = () => page.evaluate<number>("scrollY");
  await expect.poll(scrolled).toBe(0);

  await page.keyboard.down("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.down("Space");
  await expect(headingOf(page, task)).toBeFocused();
  await page.keyboard.up("Space");
  await page.keyboard.down("Space");
  await expect(link).toBeFocused();
  await page.evaluate(
    'window.kept = []; addEventListener("keydown", (event) => kept.push(event.repeat && event.defaultPrevented))',
  );
  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  expect(await page.evaluate("kept")).toEqual([true, true]);
  await expect(peekAt(page, task)).toHaveCount(0);
  expect(await scrolled()).toBe(0);

  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );
  await page.keyboard.down("Space");
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  await expect.poll(scrolled).toBeGreaterThan(0);
  expect(await page.evaluate("kept")).toEqual([true, true, false, false]);
  await expect(peekAt(page, task)).toHaveCount(0);
});

test("the button of a row shows on hover, a long description is cut between characters, and an empty one says so", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const long = await newTask("Load the kiln", {
    description: `${"🏺".repeat(1000)}tail`,
    assigneeId: me.user.id,
  });
  const empty = await newTask("Sweep the floor");
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await expect(buttonOf(page, long)).toHaveCSS("opacity", "0");
  await linkOf(page, long).hover();
  await expect(buttonOf(page, long)).toHaveCSS("opacity", "1");
  await buttonOf(page, long).click();
  const peek = peekAt(page, long);
  await expect(
    peek.getByText("🏺".repeat(1000), { exact: true }),
  ).toBeVisible();
  await expect(peek.getByText("Description shortened")).toBeVisible();
  await expect(peek.getByRole("term")).toHaveText([
    "Status",
    "Assignee and holder",
  ]);
  await expect(peek.getByRole("definition")).toHaveText([
    "Backlog",
    me.user.displayName,
  ]);
  await peek.getByRole("button", { name: "Close" }).click();
  await expect(buttonOf(page, long)).toBeFocused();

  await linkOf(page, empty).focus();
  await page.keyboard.press("Space");
  await expect(peekAt(page, empty).getByText("No description")).toBeVisible();
  await expect(peekAt(page, empty).getByText("Unassigned")).toHaveCount(2);
});

async function holdRefresh(page: Page, path: string, allowFirst = false) {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (allowFirst) {
        allowFirst = false;
        return route.fallback();
      }
      started.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  return async () => {
    await page.clock.fastForward(5000);
    await started.promise;
    return release.resolve;
  };
}

for (const refreshed of [false, true]) {
  test(`a click opens the same row when the archive refresh comes ${refreshed ? "before" : "after"} keyboard navigation`, async ({
    page,
  }) => {
    const { project, me, other, newTask } = await team();
    const first = await newTask("Sort the tiles", { priority: 1 });
    const second = await newTask("Polish the tiles", { priority: 2 });
    const third = await newTask("Pack the tiles", { priority: 3 });
    await page.clock.install();
    const refresh = await holdRefresh(page, "/api/v1/tasks", true);
    await openSignedIn(page, me.api, `/teams/${project.key}?view=list`);
    const rows = page.locator("main a[data-row]");
    await expect(rows).toHaveText([first.title, second.title, third.title]);
    await other.api.request(archiveTaskRoute, {
      params: { ref: first.identifier },
    });
    const release = await refresh();
    const target = linkOf(page, second);
    try {
      if (refreshed) {
        release();
        await expect(rows).toHaveText([second.title, third.title]);
      }
      await target.hover();
      await page.keyboard.press("j");
      await expect(linkOf(page, refreshed ? second : first)).toBeFocused();
      await page.keyboard.press("j");
      await expect(linkOf(page, refreshed ? third : second)).toBeFocused();
      const box = await target.boundingBox();
      if (!box) throw new Error("The second task is off screen");
      release();
      await expect(taskCount(page)).toContainText(/2$/);
      await expect.soft(linkOf(page, first)).toHaveCount(0);
      if (!refreshed) {
        await expect.soft(page.getByText("No longer in view")).toBeVisible();
        await page.clock.fastForward(10_000);
        await expect(page.getByText("No longer in view")).toBeVisible();
      }
      await page.mouse.click(box.x + box.width / 2 + 1, box.y + box.height / 2);
      await expect(page).toHaveURL(new RegExp(`/tasks/${second.identifier}$`));
    } finally {
      release();
    }
  });
}

test("a held board counts the cards in each column until the pointer leaves", async ({
  page,
}) => {
  const { api, project, me, other, newTask } = await team();
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = (name: string) => statuses.find((s) => s.name === name)?.id;
  const moved = await newTask("Sort the tiles", { statusId: status("Todo") });
  const gone = await newTask("Pack the tiles", { statusId: status("Todo") });
  await page.clock.install();
  await openSignedIn(page, me.api, `/teams/${project.key}?view=board`);
  const todo = page.getByRole("region", { name: "Todo", exact: true });
  const started = page.getByRole("region", {
    name: "In Progress",
    exact: true,
  });
  await expect(todo.getByRole("heading")).toHaveText(/^Todo\s*2$/);
  const refresh = await holdRefresh(page, "/api/v1/tasks");
  await other.api.request(updateTaskRoute, {
    params: { ref: moved.identifier },
    body: { statusId: status("In Progress") },
  });
  await other.api.request(archiveTaskRoute, {
    params: { ref: gone.identifier },
  });
  const release = await refresh();
  await linkOf(page, moved).hover();
  release();
  await expect(taskCount(page)).toContainText(/1$/);
  await expect(todo.getByRole("heading")).toHaveText(/^Todo\s*2$/);
  await expect(
    todo.getByRole("link", { name: moved.identifier }),
  ).toBeVisible();
  await expect(
    todo.getByRole("listitem").filter({ hasText: "No longer in view" }),
  ).toBeVisible();
  await expect(started.getByRole("heading")).toHaveText(/^In Progress\s*0$/);
  await page.mouse.move(0, 0);
  await expect(todo.getByRole("heading")).toHaveText(/^Todo\s*0$/);
  await expect(started.getByRole("heading")).toHaveText(/^In Progress\s*1$/);
  await expect(
    started.getByRole("link", { name: moved.identifier }),
  ).toBeVisible();

  const saving = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${moved.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saving.resolve();
    await finish.promise;
    await route.continue();
  });
  await started.getByRole("listitem").dragTo(todo);
  await saving.promise;
  await expect(todo.getByRole("heading")).toHaveText(/^Todo\s*1$/);
  await expect(started.getByRole("heading")).toHaveText(/^In Progress\s*0$/);
  await expect(
    todo.getByRole("link", { name: moved.identifier }),
  ).toBeVisible();
  finish.resolve();
  await expect(todo.getByRole("listitem")).toHaveAttribute("draggable", "true");
});

for (const [layout, input] of [
  ["list", "pointer"],
  ["board", "pointer"],
  ["list", "keyboard"],
  ["board", "touch"],
] as const)
  test(`a live update keeps the ${input} on the same task in a ${layout}`, async ({
    page,
  }) => {
    const { api, project, me, newTask } = await team();
    const first = await newTask("Sort the tiles", { priority: 1 });
    const second = await newTask("Polish the tiles", { priority: 2 });
    await page.clock.install();
    await openSignedIn(page, me.api, `/teams/${project.key}?view=${layout}`);
    const links = page.locator("main a[data-row]");
    await expect(links.first()).toContainText(first.title);
    const refresh = await holdRefresh(page, "/api/v1/tasks");
    await api.request(updateTaskRoute, {
      params: { ref: first.identifier },
      body: { title: "Sort by size", priority: 4 },
    });
    const arrived = await newTask("Label the boxes");
    const release = await refresh();
    const target = linkOf(page, second);
    if (input === "touch")
      await target.dispatchEvent("pointerdown", { pointerType: "touch" });
    else if (input === "keyboard") {
      await page.keyboard.press("j");
      await page.keyboard.press("j");
      await expect(target).toBeFocused();
    } else {
      await page.mouse.move(0, 0);
      const pointer = await target.evaluateHandle((link) => ({
        moved: new Promise<void>((resolve) => {
          const row = link.closest("li");
          document.addEventListener("pointermove", function moved(event) {
            if (event.target instanceof Node && row?.contains(event.target)) {
              document.removeEventListener("pointermove", moved);
              resolve();
            }
          });
        }),
      }));
      await target.hover();
      await pointer.evaluate(({ moved }) => moved);
      await pointer.dispose();
    }
    release();
    await expect(taskCount(page)).toContainText(/3$/);
    await expect(linkOf(page, arrived)).toHaveCount(0);
    if (input === "keyboard")
      await expect(linkOf(page, first)).toContainText("Sort by size");
    else await expect(linkOf(page, first)).toContainText(first.title);
    await expect(links.nth(1)).toContainText(second.title);
    if (input === "touch")
      await target.dispatchEvent("pointerup", { pointerType: "touch" });
    else if (input === "keyboard") {
      await expect(target).toBeFocused();
      await page.clock.fastForward(5_000);
    } else {
      expect(
        await target.evaluate((row) => row.closest("li")?.matches(":hover")),
      ).toBe(true);
      await page.mouse.move(0, 0);
    }
    await expect(links.first()).toContainText(second.title);
    await expect(linkOf(page, first)).toContainText("Sort by size");
  });

for (const input of ["pointer", "keyboard"] as const)
  test(`a live update keeps the next timeline row in place for the ${input} below expanded words`, async ({
    page,
  }) => {
    const { api, project, me, newTask } = await team();
    const first = await newTask("Sort the tiles", { priority: 1 });
    const second = await newTask("Polish the tiles", { priority: 2 });
    await page.clock.install();
    await openSignedIn(page, me.api, `/teams/${project.key}`);
    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    const rows = page.locator("main a[data-row]");
    const words = page.locator("main [id$=spans]");
    await expect(words).toHaveCount(2);
    const refresh = await holdRefresh(page, "/api/v1/tasks");
    await api.request(updateTaskRoute, {
      params: { ref: first.identifier },
      body: { title: "Sort by size", priority: 4 },
    });
    const arrived = await newTask("Label the boxes");
    const release = await refresh();
    await page.keyboard.press("j");
    await expect(linkOf(page, first)).toBeFocused();
    await expect(words.first()).toBeVisible();
    const target = linkOf(page, second);
    if (input === "pointer") await target.hover();
    release();
    await expect(taskCount(page)).toContainText(/3$/);
    await expect(linkOf(page, arrived)).toHaveCount(0);
    if (input === "keyboard")
      await expect(linkOf(page, first)).toContainText("Sort by size");
    await expect(rows.nth(1)).toContainText(second.title);
    if (input === "pointer") {
      expect(await target.evaluate((row) => row.matches(":hover"))).toBe(true);
      await page.mouse.down();
      await expect(target).toBeFocused();
      await page.mouse.up();
      await expect(
        page.getByRole("heading", { name: second.title }),
      ).toBeVisible();
    } else {
      await page.keyboard.press("j");
      await expect(target).toBeFocused();
      await expect(rows.nth(1)).toContainText(second.title);
      await expect(words.first()).toBeHidden();
      await expect(words.nth(1)).toBeVisible();
      await page.clock.fastForward(5_000);
      await expect(rows.first()).toContainText(second.title);
      await expect(target).toBeFocused();
    }
  });

test("an incoming assignment keeps the pointer on the same Inbox task", async ({
  page,
}) => {
  const { me, newTask } = await team();
  const task = await newTask("Pack the tiles", { assigneeId: me.user.id });
  await page.clock.install();
  await openSignedIn(page, me.api, "/inbox");
  const target = linkOf(page, task);
  await expect(target).toBeVisible();
  const refresh = await holdRefresh(page, "/api/v1/notifications");
  await newTask("Print the labels", { assigneeId: me.user.id });
  const release = await refresh();
  await target.hover();
  release();
  await expect(
    page.getByRole("link", { name: "Priority 2 unread" }),
  ).toBeVisible();
  expect(await target.evaluate((row) => row.matches(":hover"))).toBe(true);
  await page.clock.fastForward(16_000);
  await expect(page.locator("main a[data-row]").first()).toContainText(
    "Print the labels",
  );
});

async function agentWork() {
  const { api, project, me, other, newTask } = await team();
  const agent = await api.request(createAgentRoute, {
    body: {
      displayName: "Kiln",
      handle: `kiln-${uniqueSuffix(8)}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const bot = await agentApi(agent);
  const assign = (title: string) =>
    newTask(title, { assigneeId: me.user.id, delegateId: agent.id });
  return { api, project, me, other, agent, bot, assign };
}

for (const change of ["canceled", "delegated"])
  test(`Peek names a task that was ${change} while open`, async ({ page }) => {
    const { api, project, me, other, agent, bot, assign } = await agentWork();
    const task = await assign("Glaze the plate");
    const { data } = await api.request(listStatusesRoute, {
      params: { key: project.key },
    });
    const canceled = data.find((s) => s.type === "canceled");
    await page.clock.install();
    await openSignedIn(page, me.api, `/agents?agent=${agent.id}`);
    await linkOf(page, task).press("Space");
    await expect(headingOf(page, task)).toBeFocused();
    await bot.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body:
        change === "canceled"
          ? { statusId: canceled?.id }
          : { delegateId: other.user.id },
    });
    await page.clock.fastForward(5000);
    await expect(page.locator("main a[data-row]")).toHaveCount(0);
    const reason =
      change === "canceled"
        ? "Canceled"
        : `Delegated to ${other.user.displayName}`;
    await expect(peekAt(page, task).locator("[data-peek]")).toContainText(
      reason,
    );
    await expect(peekAt(page, task)).not.toContainText("Completed");
  });

async function holdPeekRead(page: Page, task: Task) {
  const read = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) =>
      url.pathname === `/api/v1/tasks/${task.identifier}` &&
      url.searchParams.get("include") === "comments",
    async (route) => {
      const response = await route.fetch();
      read.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return { read: read.promise, release: release.resolve };
}

test("Peek keeps a returned task and continues through the same agent's work", async ({
  page,
}) => {
  const { api, project, me, agent, bot, assign } = await agentWork();
  const first = await assign("Shape the bowl");
  const second = await assign("Paint the bowl");
  const third = await assign("Fire the bowl");
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = data.find((status) => status.type === "completed");
  await page.clock.install();
  await openSignedIn(page, me.api, `/agents?agent=${agent.id}`);
  const returnedRead = await holdPeekRead(page, second);
  await linkOf(page, second).press("Space");
  await expect(headingOf(page, second)).toBeFocused();
  try {
    await returnedRead.read;
    await bot.request(updateTaskRoute, {
      params: { ref: second.identifier },
      body: { delegateId: null, handoffNote: "Ready for review" },
    });
    await page.clock.fastForward(5000);
    await expect(linkOf(page, second)).toHaveCount(0);
    await expect(peekAt(page, second)).toContainText(
      `Handed back to ${me.user.displayName}`,
    );
  } finally {
    returnedRead.release();
  }
  const completedRead = await holdPeekRead(page, third);
  await page.keyboard.press("j");
  await expect(headingOf(page, third)).toBeFocused();
  try {
    await completedRead.read;
    await bot.request(updateTaskRoute, {
      params: { ref: third.identifier },
      body: { statusId: done?.id },
    });
    await page.clock.fastForward(5000);
    await expect(linkOf(page, third)).toHaveCount(0);
    await expect(peekAt(page, third)).toContainText("Completed");
  } finally {
    completedRead.release();
  }
  await page.keyboard.press("k");
  await expect(headingOf(page, first)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(linkOf(page, first)).toBeFocused();
});

test("closing Peek after an archive focuses the task at the old position", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  await newTask("Prepare the tile", { priority: 1 });
  const task = await newTask("Fire the test tile", { priority: 2 });
  const next = await newTask("Inspect the tile", { priority: 3 });
  await page.clock.install();
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const beforeArchive = await holdPeekRead(page, task);
  await linkOf(page, task).press("Space");
  await expect(headingOf(page, task)).toBeFocused();
  try {
    await beforeArchive.read;
    await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
    await page.clock.fastForward(5000);
    await expect(linkOf(page, task)).toHaveCount(0);
    await expect(peekAt(page, task)).toContainText("Archived");
  } finally {
    beforeArchive.release();
  }
  await page.keyboard.press("Escape");
  await expect(linkOf(page, next)).toBeFocused();
});

test("offline the dialog says that it shows a saved copy", async ({ page }) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Read the pyrometer");
  await goOfflineDuringActorRead(page, async () => {
    await openSignedIn(page, me.api, `/teams/${project.key}`);
    await linkOf(page, task).focus();
  });
  await page.keyboard.press("Space");
  await expect(peekAt(page, task)).toHaveAccessibleDescription("Saved copy");
});

test("at 390 pixels there is no button, and Space opens a dialog that fits", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("W".repeat(120));
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, me.api);
  for (const layout of ["list", "board"]) {
    await page.goto(`/teams/${project.key}?view=${layout}`);
    await linkOf(page, task).focus();
    await expect(page.getByTitle("Peek", { exact: true })).toBeHidden();
    await page.keyboard.press("Space");
    await expect(headingOf(page, task)).toBeFocused();
    const peek = peekAt(page, task);
    await expect(peek).toBeInViewport({ ratio: 1 });
    expect(
      await peek.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBe(0);
  }
});

test.describe("at 768 pixels by touch", () => {
  test.use({ viewport: { width: 768, height: 600 }, hasTouch: true });

  for (const layout of ["list", "board"] as const)
    test(`the button of a ${layout} opens the dialog, Open task opens the task, and Back returns to its row`, async ({
      page,
    }) => {
      const { project, me, newTask } = await team();
      const task = await newTask("W".repeat(120), {
        description: "Stack the shelves.\n".repeat(50),
      });
      await openSignedIn(page, me.api, `/teams/${project.key}?view=${layout}`);
      await expect(buttonOf(page, task)).toHaveCSS("opacity", "1");
      await buttonOf(page, task).tap();
      const peek = peekAt(page, task);
      await expect(headingOf(page, task)).toBeFocused();
      expect(
        await peek.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBe(0);
      await expect(peek).toBeInViewport({ ratio: 1 });
      const open = peek.getByRole("link", { name: "Open task" });
      await open.scrollIntoViewIfNeeded();
      await expect(open).toBeInViewport({ ratio: 1 });
      await open.tap();
      await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
      await expect(peek).toHaveCount(0);
      await page.goBack();
      await expect(linkOf(page, task)).toBeFocused();
    });
});

const latestOf = (page: Page, task: Task) =>
  peekAt(page, task).getByRole("region", { name: "Latest comment" });
const commentsRead = (url: URL) =>
  url.searchParams.get("include") === "comments";

test("Peek shows the latest comment that still has a text, cut after a few lines, and nothing for a task without one", async ({
  page,
}) => {
  const { api, project, me, other, newTask } = await team();
  const quiet = await newTask("Rinse the sieve");
  const talked = await newTask("Mix the slip");
  const buried = await newTask("Sort the shards");
  const say = (task: Task, body: string, by = other.api) =>
    by.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body },
    });
  const retract = ({ id }: { id: string }) =>
    other.api.request(deleteCommentRoute, { params: { id } });
  await say(talked, "An older word", api);
  await say(talked, `**Sieve it twice**\n\n${"Stir again.\n\n".repeat(40)}`);
  await retract(await say(talked, "Taken back"));
  await say(buried, "Still here");
  for (let index = 0; index < latestCommentsShown; index += 1)
    await retract(await say(buried, `Taken back ${index}`));

  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await linkOf(page, talked).focus();
  await page.keyboard.press("Space");
  const latest = latestOf(page, talked);
  await expect(latest.locator("strong")).toHaveText("Sieve it twice");
  await expect(latest).toContainText(other.user.displayName);
  await expect(latest.getByRole("time")).toContainText("now");
  await expect(latest).not.toContainText("An older word");
  const box = await latest.boundingBox();
  expect(box?.height).toBeLessThan(200);
  const { violations } = await new AxeBuilder({ page })
    .include('[role="dialog"]')
    .analyze();
  expect(violations).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(linkOf(page, talked)).toBeFocused();

  await linkOf(page, buried).focus();
  await page.keyboard.press("Space");
  await expect(latestOf(page, buried)).toContainText("Still here");
  await page.keyboard.press("Escape");
  await expect(linkOf(page, buried)).toBeFocused();

  await linkOf(page, quiet).focus();
  const read = page.waitForResponse((answer) =>
    commentsRead(new URL(answer.url())),
  );
  await page.keyboard.press("Space");
  await (await read).finished();
  await expect(headingOf(page, quiet)).toBeFocused();
  await expect(latestOf(page, quiet)).toHaveCount(0);
  await expect(peekAt(page, quiet)).not.toContainText("could not load");
});

test("the rest of Peek shows while the latest comment loads, and a failure says so in one line", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Weigh the cobalt", { description: "Two grams" });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const release = Promise.withResolvers<void>();
  await page.route(commentsRead, async (route) => {
    await release.promise;
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: { type: "about:blank", title: "Forbidden", status: 403 },
    });
  });
  await linkOf(page, task).focus();
  await page.keyboard.press("Space");
  const peek = peekAt(page, task);
  await expect(peek.getByText("Two grams")).toBeVisible();
  const failure = peek.getByText("The latest comment could not load.");
  await expect(failure).toHaveCount(0);
  release.resolve();
  await expect(failure).toBeVisible();
  await expect(peek.getByText("Two grams")).toBeVisible();
});

for (const layout of ["list", "board"] as const)
  test(`J, K and the arrow keys move Peek over the groups of a ${layout}, stop at both ends, and closing returns to the row shown last`, async ({
    page,
  }) => {
    const { project, me, other, newTask } = await team();
    await me.api.request(createViewPreferencesRoute, {
      body: {
        type: "user",
        viewType: "allTasks",
        project: project.key,
        preferences: { layout, taskGrouping: "assignee" },
      },
    });
    for (let index = 0; index < 8; index += 1)
      await newTask(`Mine ${index}`, { assigneeId: me.user.id });
    for (let index = 0; index < 8; index += 1)
      await newTask(`Theirs ${index}`, { assigneeId: other.user.id });
    await other.api.request(createCommentRoute, {
      params: {
        ref: (await newTask("Ask Vera", { assigneeId: other.user.id }))
          .identifier,
      },
      body: { body: `@${me.user.handle} please look` },
    });
    const unread = async () =>
      (
        await me.api.requestAll(listNotificationsRoute, {
          query: { unreadOnly: "true" },
        })
      ).length;
    await expect.poll(unread).toBe(9);
    await page.setViewportSize({ width: 1280, height: 480 });
    await openSignedIn(page, me.api, `/teams/${project.key}`);
    const sections = page.locator("main section:has(> ul a[data-row])");
    await expect(sections).toHaveCount(2);
    const links = page.locator("main a[data-row]");
    await expect(links).toHaveCount(17);
    const order = await links.evaluateAll((all) =>
      all.map((each) => each.getAttribute("href")?.split("/").at(-1)),
    );
    const shown = (index: number) =>
      page.getByRole("heading", {
        name: `Peek at ${order[index]}`,
        exact: true,
      });

    await links.first().focus();
    await page.keyboard.press("Space");
    await expect(shown(0)).toBeFocused();
    for (const key of ["k", "ArrowUp"]) {
      await page.keyboard.press(key);
      await expect(shown(0)).toBeFocused();
    }
    for (let index = 1; index < order.length; index += 1) {
      await page.keyboard.press(index % 2 ? "j" : "ArrowDown");
      await expect(shown(index)).toBeFocused();
    }
    for (const key of ["j", "ArrowDown"]) {
      await page.keyboard.press(key);
      await expect(shown(order.length - 1)).toBeFocused();
    }
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("k");
    await expect(shown(order.length - 2)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    const last = order.length - 3;
    await expect(shown(last)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(links.nth(last)).toBeFocused();
    await expect(links.nth(last)).toBeInViewport({ ratio: 1 });
    expect(await unread()).toBe(9);
  });

test("with single-key shortcuts off J and K do nothing in Peek, the arrow keys move, and Page Down scrolls the text", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const text = { description: "Stack the shelves.\n".repeat(50) };
  await newTask("First load", text);
  await newTask("Second load", text);
  await page.setViewportSize({ width: 1280, height: 400 });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await page.evaluate(
    'localStorage.setItem("resolay.single-key-shortcuts.off", "true")',
  );
  const eyes = page.getByRole("button", { name: /^Peek at/ });
  await expect(eyes).toHaveCount(2);
  const names = await eyes.evaluateAll((all) =>
    all.map((each) => each.getAttribute("aria-label") ?? ""),
  );
  const shown = (index: number) =>
    page.getByRole("heading", { name: names[index] ?? "", exact: true });
  await eyes.first().focus();
  await page.keyboard.press("Enter");
  await expect(shown(0)).toBeFocused();
  await page.keyboard.press("j");
  await expect(shown(0)).toBeFocused();

  const scrolled = () =>
    page.getByRole("dialog").evaluate((node) => node.scrollTop);
  const dialog = await page.getByRole("dialog").elementHandle();
  const settled = await page.evaluateHandle(
    (node) => ({
      end: new Promise((done) =>
        node?.addEventListener("scrollend", done, { once: true }),
      ),
    }),
    dialog,
  );
  await page.keyboard.press("PageDown");
  await settled.evaluate(({ end }) => end.then(() => true));
  expect(await scrolled()).toBeGreaterThan(0);
  await page.keyboard.press("ArrowDown");
  await expect(shown(1)).toBeFocused();
  await expect.poll(scrolled).toBe(0);
  await page.keyboard.press("k");
  await expect(shown(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(shown(0)).toBeFocused();
});

test("Tab in Peek reaches only Close and Open task, whatever the latest comment holds, and lists and bold text stay", async ({
  page,
}) => {
  const { project, me, other, newTask } = await team();
  const task = await newTask("Read the log");
  const wide = "wide ".repeat(60);
  await openSignedIn(page, me.api);
  const focusable = `[near](https://example.test/near) and ${serverUrl.origin}/tasks/${task.identifier}

\`\`\`
${wide}
\`\`\`

| ${"wide | ".repeat(30)}
| ${"- | ".repeat(30)}
| ${"cell | ".repeat(30)}

- **bold** item
- [ ] open box

![kiln](https://example.test/k.png)

[far](https://example.test/far)`;
  await other.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: focusable },
  });
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await page.keyboard.press("Space");
  const latest = latestOf(page, task);
  await expect(latest.locator("li strong")).toHaveText("bold");
  await expect(latest).toContainText(`near and ${task.identifier}`);
  const reached: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    await page.keyboard.press("Tab");
    reached.push(
      await page.evaluate<string>(
        "document.activeElement.tagName + ' ' + document.activeElement.textContent",
      ),
    );
  }
  expect(reached).toEqual([
    "BUTTON Close",
    "A Open task",
    "BUTTON Close",
    "A Open task",
  ]);
});

test("a comment deleted after its task page was read does not come back in Peek", async ({
  page,
}) => {
  const { project, me, other, newTask } = await team();
  const task = await newTask("Count the tiles");
  const say = (body: string) =>
    other.api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body },
    });
  const retract = ({ id }: { id: string }) =>
    other.api.request(deleteCommentRoute, { params: { id } });
  await say("Still here");
  const gone = await say("Soon gone");
  for (let index = 1; index < latestCommentsShown; index += 1)
    await retract(await say(`Taken back ${index}`));
  await stopFollowingChanges(page);
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await linkOf(page, task).click();
  await expect(page.getByText("Soon gone")).toBeVisible();
  await retract(gone);
  await page.goBack();
  await expect(linkOf(page, task)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(latestOf(page, task)).toContainText("Still here");
});

test("the latest comment goes away when the task can no longer be read", async ({
  page,
}) => {
  const { project, me, other, newTask } = await team();
  const task = await newTask("Lock the glaze room");
  await other.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "The key is on the shelf" },
  });
  await stopFollowingChanges(page);
  await page.clock.install();
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  await linkOf(page, task).focus();
  await page.keyboard.press("Space");
  await expect(latestOf(page, task)).toContainText("The key is on the shelf");
  await page.keyboard.press("Escape");
  await expect(linkOf(page, task)).toBeFocused();
  await page.route(commentsRead, (route) =>
    route.fulfill({
      status: 404,
      contentType: problemMediaType,
      json: { type: problemType("not-found"), title: "Not found", status: 404 },
    }),
  );
  await page.clock.fastForward(31_000);
  await page.keyboard.press("Space");
  await expect(
    peekAt(page, task).getByText("The latest comment could not load."),
  ).toBeVisible();
  await expect(latestOf(page, task)).toHaveCount(0);
});
