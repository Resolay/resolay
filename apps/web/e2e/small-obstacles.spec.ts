import { randomUUID } from "node:crypto";
import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import {
  installApiSession,
  openSignedIn,
  openWithoutChanges,
  signInElsewhere,
} from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 600 } });

async function team() {
  const { api } = await workspace();
  const tag = uniqueSuffix().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `O${tag}`, name: `Orchard ${tag}` },
  });
  const me = await newReader(api, project, `Zora ${tag}`);
  const other = await newReader(api, project, `Milo ${tag}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = (name: string) => {
    const found = statuses.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found;
  };
  const newTask = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...body },
      })
    ).task;
  const newTasks = async (count: number, body: object = {}) => {
    const made: Task[] = [];
    for (let i = 1; i <= count; i++)
      made.push(await newTask(`Tree ${i}`, body));
    return made;
  };
  return { api, project, me, other, status, newTask, newTasks };
}

const linkOf = (page: Page, task: Task) =>
  page.getByRole("main").getByRole("link", { name: task.identifier });
const itemOf = (page: Page, task: Task) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task.identifier }) });
const scrolled = (page: Page) => page.evaluate(() => scrollY);
const composer = (page: Page) => page.getByRole("dialog", { name: "New task" });

test("a task shows the name of someone who joined while it was open", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  const task = await newTask("Check the press", { assigneeId: me.user.id });
  await openSignedIn(page, me.api, `/tasks/${task.identifier}`);
  const assignee = propertyChip(page.getByRole("main"), "Assignee");
  await expect(assignee).toHaveAccessibleName(
    `Assignee: ${me.user.displayName}`,
  );

  const newcomer = await newReader(api, project, "New teammate");
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { assigneeId: newcomer.user.id },
  });
  await returnToWindow(page);
  await page.getByRole("textbox", { name: "Comment" }).fill("Check assignment");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(assignee).toHaveAccessibleName("Assignee: New teammate");
});

test("after two failed reads of the people a task shows its assignee when the person tries again", async ({
  page,
}) => {
  const { project, me, other, newTask } = await team();
  const task = await newTask("Check the press", { assigneeId: other.user.id });
  await openWithoutChanges(page, me.api);
  const first = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/v1/actors?*", async (route) => {
    const read = ++reads;
    if (read > 2) return route.fallback();
    if (read === 1) await first.promise;
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "about:blank",
        title: "Forbidden",
        status: 403,
        detail: `Could not read the people on attempt ${read}.`,
      },
    });
  });
  const row = itemOf(page, task);
  try {
    await page.goto(`/teams/${project.key}`);
    await expect(row.getByText("…", { exact: true })).toBeVisible();
  } finally {
    first.resolve();
  }
  for (const read of [1, 2]) {
    await expect(page.getByRole("alert")).toContainText(
      `Could not read the people on attempt ${read}.`,
    );
    await expect(
      page.getByText("A former member", { exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Try again" }).click();
  }
  await expect(row).toContainText(other.user.displayName);
});

test("fifty rows share one refresh for a former member", async ({ page }) => {
  const { project, me, other, newTasks } = await team();
  await newTasks(50, { assigneeId: other.user.id });
  await openWithoutChanges(page, me.api);
  const now = await page.evaluate(() => Date.now());
  const first = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/v1/actors?*", async (route) => {
    const { searchParams } = new URL(route.request().url());
    if (!searchParams.has("cursor")) {
      reads++;
      if (reads === 1) await first.promise;
      if (reads === 2) await release.promise;
      if (reads === 3) await refresh.promise;
    }
    const response = await route.fetch();
    const json: { data: { id: string }[] } = await response.json();
    json.data = json.data.filter(({ id }) => id !== other.user.id);
    await route.fulfill({ response, json });
  });
  const main = page.getByRole("main");
  const former = main.getByText("A former member", { exact: true });
  try {
    await page.goto(`/teams/${project.key}?view=list`);
    try {
      await expect.poll(() => reads).toBe(1);
      await expect(main.locator("a[data-row]")).toHaveCount(50);
      await expect(main.getByText("…", { exact: true })).toHaveCount(50);
      await expect(former).toHaveCount(0);
    } finally {
      first.resolve();
    }
    await expect.poll(() => reads).toBe(2);
    await expect(main.getByText("…", { exact: true })).toHaveCount(50);
    await expect(former).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(former).toHaveCount(50);
  const layout = page.getByRole("group", { name: "Layout" });
  await layout.getByRole("button", { name: "Board" }).click();
  const board = page.getByRole("region", { name: "Board" });
  await expect(board.getByText("A former member", { exact: true })).toHaveCount(
    50,
  );
  expect(reads).toBe(2);
  await page.clock.setFixedTime(now + 31_000);
  try {
    await layout.getByRole("button", { name: "List" }).click();
    await expect.poll(() => reads).toBe(3);
    await expect(board).toHaveCount(0);
    await expect(former).toHaveCount(50);
  } finally {
    refresh.resolve();
  }
});

for (const layout of ["wide", "narrow", "resized"] as const)
  test(`returning a delegation restores focus in the ${layout} layout`, async ({
    page,
  }) => {
    const { me, other, newTask } = await team();
    const task = await newTask("Check the press", {
      assigneeId: layout === "wide" ? other.user.id : me.user.id,
      delegateId: layout === "wide" ? me.user.id : other.user.id,
    });
    if (layout === "narrow")
      await page.setViewportSize({ width: 800, height: 600 });
    await openSignedIn(page, me.api, `/tasks/${task.identifier}`);
    if (layout === "narrow")
      await page.getByRole("button", { name: "Properties" }).click();
    const action = layout === "wide" ? "Hand back" : "Take back";
    await page.getByRole("button", { name: action }).click();
    const dialog = page.getByRole("dialog", { name: action });
    if (layout === "resized")
      await page.setViewportSize({ width: 800, height: 600 });
    await dialog.getByRole("button", { name: action }).click();
    await expect(dialog).toHaveCount(0);
    const next =
      layout === "resized"
        ? page.getByRole("heading", { level: 1 })
        : page.getByRole("button", { name: "Delegate to…" });
    await expect(next).toBeFocused();
  });

test("closing Labels after removing a matching label focuses the next row", async ({
  page,
}) => {
  const { api, project, me, newTasks } = await team();
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Rust", color: "#cc2222" },
  });
  await newTasks(6, { labelIds: [label.id] });
  await openSignedIn(page, me.api, `/teams/${project.key}?label=${label.id}`);
  const rows = page.locator("main a[data-row]");
  await expect(rows).toHaveCount(6);
  const next = await rows.nth(3).getAttribute("href");
  await rows.nth(2).focus();
  await page.keyboard.press("l");
  const choice = page.getByRole("menuitemcheckbox", { name: "Rust" });
  await expect(choice).toBeChecked();
  await choice.press("Enter");
  await expect(rows).toHaveCount(5);
  await expect(choice).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rows.and(page.locator(`[href="${next}"]`))).toBeFocused();
});

test("when the last task leaves Active, focus goes to the Active tab", async ({
  page,
}) => {
  const { project, me, status, newTask } = await team();
  const task = await newTask("Check the press", {
    statusId: status("Todo").id,
  });
  await openSignedIn(page, me.api, `/teams/${project.key}/active`);
  await linkOf(page, task).focus();
  await page.keyboard.press("s");
  await page
    .getByRole("menuitem", { name: "Done", exact: true })
    .press("Enter");
  await expect(page.getByText("No active tasks")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Active", exact: true }),
  ).toBeFocused();
});

test("completing a card by key reveals the next column on a narrow board", async ({
  page,
}) => {
  const { project, me, status, newTask } = await team();
  const first = await newTask("Check the press", {
    statusId: status("Todo").id,
  });
  const second = await newTask("Oil the hinge", {
    statusId: status("In Progress").id,
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await openSignedIn(page, me.api, `/teams/${project.key}/active?view=board`);
  const firstLink = linkOf(page, first);
  const nextLink = linkOf(page, second);
  await expect(firstLink).toBeInViewport();
  await expect(nextLink).not.toBeInViewport();

  const release = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${first.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") await release.promise;
    await route.continue();
  });
  try {
    await firstLink.focus();
    await page.keyboard.press("s");
    const done = page.getByRole("menuitem", { name: "Done", exact: true });
    await done.press("Enter");
    await expect(done).toHaveCount(0);
    await expect(firstLink).toBeFocused();
  } finally {
    release.resolve();
  }
  await expect(firstLink).toHaveCount(0);
  await expect(nextLink).toBeFocused();
  await expect(nextLink).toBeInViewport({ ratio: 1 });
});

test("a card removed by someone else gives focus to its previous neighbour in the same column", async ({
  page,
}) => {
  const { api, project, me, status, newTasks } = await team();
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Rust", color: "#cc2222" },
  });
  await newTasks(20, { statusId: status("Backlog").id, labelIds: [label.id] });
  await newTasks(20, { statusId: status("Todo").id, labelIds: [label.id] });
  await openSignedIn(
    page,
    me.api,
    `/teams/${project.key}?view=board&label=${label.id}`,
  );
  const board = page.getByRole("region", { name: "Board" });
  const rows = board
    .getByRole("region", { name: "Backlog" })
    .locator("a[data-row]");
  await expect(rows).toHaveCount(20);
  const path = await rows.last().getAttribute("href");
  await rows.last().focus();
  expect(await scrolled(page)).toBeGreaterThan(400);
  await api.request(updateTaskRoute, {
    params: { ref: path?.split("/").pop() ?? "" },
    body: { labelIds: [] },
  });
  await returnToWindow(page);
  await expect(rows).toHaveCount(19, { timeout: 20_000 });
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toBeInViewport();
  expect(await scrolled(page)).toBeGreaterThan(400);
});

test("Back uses the archive result before the team list is read again", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const task = await newTask("Archive the press");
  const other = await newTask("Keep the press");
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const taskLink = linkOf(page, task);
  await taskLink.click();
  const archive = async () => {
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Archive task" }).click();
  };
  const archivePath = `**/api/v1/tasks/${task.id}/archive-state`;
  await page.route(archivePath, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "about:blank",
        title: "Forbidden",
        status: 403,
        detail: "The archive was refused.",
      },
    }),
  );
  await archive();
  await expect(page.getByText("The archive was refused.")).toBeVisible();
  await page.goBack();
  await expect(taskLink).toBeVisible();
  await taskLink.click();
  await page.unroute(archivePath);

  const list = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks?*", async (route) => {
    if (!new URL(route.request().url()).searchParams.has("project"))
      return route.fallback();
    await list.promise;
    await route.continue();
  });
  try {
    await archive();
    await expect(page.getByText("This task is archived.")).toBeVisible();
    await page.goBack();
    await expect(linkOf(page, other)).toBeVisible();
    await expect(taskLink).toHaveCount(0);
  } finally {
    list.resolve();
  }
});

test("F far down a list shows the filter menu, and Esc goes back to the same place", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  const tasks = await newTasks(30);
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const rows = page.locator("main [data-row]");
  await expect(rows).toHaveCount(tasks.length);
  const row = rows.nth(25);
  for (const focused of [true, false]) {
    if (focused) await row.focus();
    else await row.evaluate((link) => link.blur());
    await page.evaluate(() => scrollTo(0, 700));
    const before = await scrolled(page);
    expect(before).toBeGreaterThan(400);
    await page.keyboard.press("f");
    await expect(page.getByRole("button", { name: "Filter" })).toBeInViewport({
      ratio: 1,
    });
    const status = page.getByRole("menuitem", { name: "Status" });
    await expect(status).toBeFocused();
    await expect(status).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    if (focused) await expect(row).toBeFocused();
    await expect.poll(() => scrolled(page)).toBe(before);
  }
  await page.keyboard.press("f");
  await expect(page.getByRole("menuitem", { name: "Status" })).toBeFocused();
  const shown = await scrolled(page);
  expect(shown).toBeLessThan(200);
  const [heading] = await boxesOf(page.getByRole("heading", { level: 1 }));
  await page.mouse.click(
    heading.x + heading.width / 2,
    heading.y + heading.height / 2,
  );
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await scrolled(page)).toBe(shown);
});

test("a task leaving a filtered list gives focus to the nearest remaining row", async ({
  page,
}) => {
  const { project, me, status, newTasks, newTask } = await team();
  const todo = status("Todo").id;
  const count = 38;
  await newTasks(count, { statusId: todo });
  await newTask("Check the press", { statusId: status("Backlog").id });
  await openSignedIn(page, me.api);
  const rows = page.locator("main a[data-row]");
  const change = async () => {
    await page.keyboard.press("s");
    await page.keyboard.type("Done");
    await expect(
      page.getByRole("menuitem", { name: "Done", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
  };
  await page.goto(`/teams/${project.key}?status=${todo}`);
  await expect(rows).toHaveCount(count);
  const start = 17;
  const paths = await rows.evaluateAll((links) =>
    links.map((link) => link.getAttribute("href")),
  );
  await rows
    .nth(start)
    .evaluate((row) => row.scrollIntoView({ block: "center" }));
  await rows.nth(start).focus();
  const scroll = await scrolled(page);
  expect(scroll).toBeGreaterThan(400);
  for (let step = 0; step < 5; step++) {
    await change();
    await expect(rows).toHaveCount(count - step - 1);
    const next = rows.and(page.locator(`[href="${paths[start + step + 1]}"]`));
    await expect(next).toBeFocused();
    await expect(next).toBeInViewport({ ratio: 1 });
    expect(await scrolled(page)).toBe(scroll);
  }
  await rows.nth(count - 7).focus();
  await change();
  await expect(rows).toHaveCount(count - 6);
  await expect(rows.last()).toBeFocused();
  await expect(rows.last()).toBeInViewport();
  expect(await scrolled(page)).toBeGreaterThan(400);
  await change();
  await expect(rows).toHaveCount(count - 7);
  await expect(rows.last()).toBeFocused();
  expect(await scrolled(page)).toBeGreaterThan(400);

  await page.goto(`/teams/${project.key}?status=${status("Backlog").id}`);
  await expect(rows).toHaveCount(1);
  await rows.first().focus();
  await change();
  await expect(rows).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
});

for (const layout of ["list", "board"] as const)
  test(`a change by key keeps the moved task of a ${layout} in view, and a change by mouse or by someone else does not move the page`, async ({
    page,
  }) => {
    const { api, project, me, status, newTask, newTasks } = await team();
    await newTasks(24, { statusId: status("Todo").id });
    const [first, second, third] = [
      await newTask("Prune the apple", { priority: 1 }),
      await newTask("Prune the pear", { priority: 1 }),
      await newTask("Prune the plum", { priority: 1 }),
    ];
    await page.clock.install();
    await signInElsewhere(page, me.credentials);
    const load = Promise.withResolvers<void>();
    await page.route("**/api/v1/tasks?*", async (route) => {
      await load.promise;
      await route.fallback();
    });
    await page.goto(`/teams/${project.key}?view=${layout}`);
    const releaseFrames = await page.evaluateHandle(() => {
      const frame = window.requestAnimationFrame;
      const cancel = window.cancelAnimationFrame;
      const pending = new Map<number, FrameRequestCallback>();
      let next = 0;
      window.requestAnimationFrame = (callback) => {
        pending.set(--next, callback);
        return next;
      };
      window.cancelAnimationFrame = (id) => {
        if (!pending.delete(id)) cancel(id);
      };
      return () => {
        window.requestAnimationFrame = frame;
        window.cancelAnimationFrame = cancel;
        for (const callback of pending.values()) frame(callback);
      };
    });
    load.resolve();
    const section = (name: string) =>
      page.getByRole("region", { name, exact: true });
    const inGroup = (task: Task, name: string) =>
      section(name).locator(`a[href="/tasks/${task.identifier}"]`);
    await expect(inGroup(first, "Backlog")).toBeVisible();
    const todo = page.locator('section[aria-label="Todo"]');
    if (layout === "board") {
      await expect(todo.locator("a[data-row]")).toHaveCount(8);
      await expect(todo.getByRole("heading")).toHaveText("Todo24");
    }

    await linkOf(page, first).focus();
    const other = linkOf(page, second);
    const box = await other.boundingBox();
    if (!box) throw new Error("The second task is missing");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    expect(await other.evaluate((link) => link.matches(":hover"))).toBe(true);
    await page.keyboard.press("s");
    await expect(todo.locator("a[data-row]")).toHaveCount(24);
    await page.keyboard.type("Done");
    await expect(page.locator('[role="menuitem"]:focus')).toHaveText("Done");
    await page.keyboard.press("Enter");
    await expect(inGroup(first, "Backlog")).toHaveCount(0);
    await releaseFrames.evaluate((release) => release());
    await expect(inGroup(first, "Done")).toBeFocused();
    await expect(itemOf(page, first)).toBeInViewport({ ratio: 0.99 });

    const board = page.getByRole("region", { name: "Board" });
    const top = async () => {
      await page.evaluate(() => scrollTo(0, 0));
      if (layout === "board") await board.evaluate((it) => it.scrollTo(0, 0));
    };
    const place = async () => [
      await scrolled(page),
      layout === "board" ? await board.evaluate((it) => it.scrollLeft) : 0,
    ];
    await top();
    await linkOf(page, second).focus();
    await itemOf(page, second)
      .getByRole("button", { name: /^Status:/ })
      .click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
    await expect(inGroup(second, "Done")).toBeFocused();
    expect(await place()).toEqual([0, 0]);

    await linkOf(page, third).focus();
    await page.keyboard.press("p");
    await page.keyboard.press("Escape");
    await expect(linkOf(page, third)).toBeFocused();
    await top();
    await api.request(updateTaskRoute, {
      params: { ref: third.id },
      body: { statusId: status("Done").id },
    });
    await page.clock.fastForward(5_000);
    await expect(inGroup(third, "Done")).toBeFocused();
    expect(await place()).toEqual([0, 0]);
  });

test("lists, boards and project pages say who a task is delegated to", async ({
  page,
}) => {
  const { api, project, me, other, newTask } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Harvest", leadTeamId: project.id },
  });
  const own = { assigneeId: me.user.id, outcomeId: outcome.id };
  const handed = await newTask("Pick", { ...own, delegateId: other.user.id });
  const kept = await newTask("Sort", own);
  await installApiSession(page, me.api);
  for (const path of [
    `/teams/${project.key}?assignee=${me.user.id}`,
    `/teams/${project.key}?view=board&assignee=${me.user.id}`,
    `/project/${outcome.id}`,
  ]) {
    await page.goto(path);
    const words = `Delegated to ${other.user.displayName}`;
    await expect(itemOf(page, handed).getByText(words)).toBeVisible();
    await expect(linkOf(page, handed)).toHaveAccessibleDescription(
      new RegExp(`${words}$`),
    );
    await expect(itemOf(page, kept)).toContainText(me.user.displayName);
    await expect(itemOf(page, kept)).not.toContainText("Delegated");
  }
});

test("New task from a filtered view shows and saves the filter values, leaves no draft behind, and keeps a typed draft as it is", async ({
  page,
}) => {
  const { api, project, me, status } = await team();
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Bug", color: "#cc2222" },
  });
  await openSignedIn(page, me.api);
  const dialog = composer(page);
  const chips = (names: string[]) =>
    Promise.all(
      (["Status", "Priority", "Assignee"] as const).map((name, i) =>
        expect(propertyChip(dialog, name)).toHaveAccessibleName(
          `${name}: ${names[i]}`,
        ),
      ),
    );
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  const filtered = `/teams/${project.key}?status=${status("Todo").id}&priority=1&assignee=${me.user.id}&label=${label.id}`;
  const heading = page.getByRole("heading", { level: 1 });

  await page.goto(filtered);
  await expect(heading).toBeVisible();
  await page.keyboard.press("c");
  await chips(["Todo", "Urgent", me.user.displayName]);
  await expect(labels).toHaveAccessibleName("Labels: Bug");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/teams/${project.key}$`));
  await expect(page.getByText("No tasks yet", { exact: true })).toBeVisible();
  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  await chips(["Default (Backlog)", "No priority", "Unassigned"]);
  await expect(labels).toHaveAccessibleName("Labels");
  await dialog.getByLabel("Title").fill("Fix the ladder");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/label=/);
  await expect(
    page.getByRole("button", { name: "Remove Labels filter" }),
  ).toBeVisible();
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Title")).toHaveValue("Fix the ladder");
  await chips(["Default (Backlog)", "No priority", "Unassigned"]);
  await expect(labels).toHaveAccessibleName("Labels");
  await dialog.getByRole("button", { name: "Discard" }).click();

  await page.keyboard.press("c");
  await dialog.getByLabel("Title").fill("Fix the gate");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Fix the gate" }),
  ).toBeVisible();
});

test("Create more gives each next task the values of the filtered list", async ({
  page,
}) => {
  const { api, project, me, status } = await team();
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Bug", color: "#cc2222" },
  });
  await openSignedIn(page, me.api);
  const dialog = composer(page);
  const title = dialog.getByLabel("Title");
  const description = dialog.getByRole("textbox", { name: "Description" });
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  const shows = async (names: string[], labelled: string) => {
    for (const [i, name] of (
      ["Status", "Priority", "Assignee"] as const
    ).entries())
      await expect(propertyChip(dialog, name)).toHaveAccessibleName(
        `${name}: ${names[i]}`,
      );
    await expect(labels).toHaveAccessibleName(labelled);
  };
  const createMore = async (name: string) => {
    await title.fill(name);
    await page.keyboard.press("Control+Shift+Enter");
    await expect(dialog.getByText(/^Created /)).toBeVisible();
    await expect(title).toHaveValue("");
    await expect(title).toBeFocused();
    await expect(description).toBeEmpty();
  };
  const listed = (name: string) =>
    expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: name }),
    ).toBeVisible();
  const open = async (query: string) => {
    await page.goto(`/teams/${project.key}?${query}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.keyboard.press("c");
  };
  const byLabel = ["Default (Backlog)", "No priority", "Unassigned"];

  await open(`label=${label.id}`);
  await shows(byLabel, "Labels: Bug");
  await title.fill("Mend the fence");
  await description.fill("By the gate.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await createMore("Mend the fence");
  await shows(byLabel, "Labels: Bug");
  await createMore("Mend the roof");
  await shows(byLabel, "Labels: Bug");
  await page.keyboard.press("Escape");
  await listed("Mend the fence");
  await listed("Mend the roof");

  const all = ["Todo", "Urgent", me.user.displayName];
  await open(
    `label=${label.id}&priority=1&status=${status("Todo").id}&assignee=${me.user.id}`,
  );
  await shows(all, "Labels: Bug");
  await createMore("Paint the shed");
  await shows(all, "Labels: Bug");
  await createMore("Paint the door");
  await shows(all, "Labels: Bug");
  await page.keyboard.press("Escape");
  await listed("Paint the shed");
  await listed("Paint the door");
});

test("Create more keeps an assignee chosen by hand over the filter's", async ({
  page,
}) => {
  const { project, me, other } = await team();
  await openSignedIn(
    page,
    me.api,
    `/teams/${project.key}?priority=1&assignee=${me.user.id}`,
  );
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByLabel("Title");
  const assignee = propertyChip(dialog, "Assignee");
  const priority = propertyChip(dialog, "Priority");
  await expect(assignee).toHaveAccessibleName(
    `Assignee: ${me.user.displayName}`,
  );
  const choose = async (chip: typeof assignee, name: string) => {
    await chip.press("Enter");
    await page.getByRole("menuitem", { name, exact: true }).press("Enter");
  };
  await choose(assignee, other.user.displayName);
  await choose(priority, "Low");

  for (const name of ["Dig the bed", "Rake the bed"]) {
    await title.fill(name);
    await page.keyboard.press("Control+Shift+Enter");
    await expect(title).toHaveValue("");
    await expect(assignee).toHaveAccessibleName(
      `Assignee: ${other.user.displayName}`,
    );
    await expect(priority).toHaveAccessibleName("Priority: Low");
  }
});

test("the command menu opens Move to team", async ({ page }) => {
  const { api, me, newTask } = await team();
  const tag = uniqueSuffix().toUpperCase();
  const target = await api.request(createProjectRoute, {
    body: { key: `T${tag}`, name: `Press ${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: me.user.id },
    body: { role: "member" },
  });
  const task = await newTask("Move the crates");
  await openSignedIn(page, me.api, `/tasks/${task.identifier}`);
  const offered = page.getByRole("option", { name: "Move to team…" });
  const search = async () => {
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("move to team");
  };
  await search();
  await expect(offered).toBeVisible();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: `Move ${task.identifier}` });
  await expect(dialog.getByLabel("Team")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.route(/\/api\/v1\/projects(\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data = body.data.filter(
      ({ id }: { id: string }) => id === task.projectId,
    );
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await search();
  await expect(page.getByText("No results")).toBeVisible();
  await expect(offered).toHaveCount(0);
});

test("a long delegate is cut on the task page and named in full by its tooltip, with Take back beside it", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  const long = await newReader(api, project, "Bartholomew ".repeat(6).trim());
  const short = await newReader(api, project, "Bo");
  await installApiSession(page, me.api);
  for (const person of [long, short]) {
    const task = await newTask("Mend the press", {
      assigneeId: me.user.id,
      delegateId: person.user.id,
    });
    await page.goto(`/tasks/${task.identifier}`);
    const row = page.locator('[data-property="Delegate"]');
    const name = row.getByText(person.user.displayName, { exact: true });
    await expect(name).toBeVisible();
    await expect(name).toHaveAttribute("title", person.user.displayName);
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
    const [words, back] = await boxesOf(
      name,
      row.getByRole("button", { name: "Take back" }),
    );
    if (!words || !back) throw new Error("The delegate is not shown");
    expect(back.x).toBeGreaterThanOrEqual(words.x + words.width);
    expect(back.y).toBeLessThan(words.y + words.height);
    expect(back.y + back.height).toBeGreaterThan(words.y);
  }
});

test("an assignee chosen alone is a draft that a filter does not replace, and Discard ends it", async ({
  page,
}) => {
  const { project, me, other } = await team();
  await openSignedIn(page, me.api);
  const dialog = composer(page);
  const assignee = propertyChip(dialog, "Assignee");
  const shows = (name: string) =>
    expect(assignee).toHaveAccessibleName(`Assignee: ${name}`);
  await page.goto(`/teams/${project.key}?assignee=${me.user.id}&priority=1`);
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/teams/${project.key}$`));
  await expect(page.getByText("No tasks yet", { exact: true })).toBeVisible();
  await page.keyboard.press("c");
  await chooseFromChip(assignee, other.user.displayName);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/assignee=/);
  await expect(
    page.getByRole("button", { name: "Remove Assignee filter" }),
  ).toBeVisible();
  await page.keyboard.press("c");
  await shows(other.user.displayName);
  await expect(propertyChip(dialog, "Priority")).toHaveAccessibleName(
    "Priority: No priority",
  );
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await shows(me.user.displayName);
});

test("filter values that nobody edited go when the team of a new task changes, also in a reopened draft, and edited ones stay", async ({
  page,
}) => {
  const { api, project, me } = await team();
  const tag = uniqueSuffix().toUpperCase();
  const target = await api.request(createProjectRoute, {
    body: { key: `T${tag}`, name: `Press ${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: me.user.id },
    body: { role: "member" },
  });
  await openSignedIn(
    page,
    me.api,
    `/teams/${project.key}?assignee=${me.user.id}&priority=1`,
  );
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const dialog = composer(page);
  const chip = (name: "Assignee" | "Priority") => propertyChip(dialog, name);
  for (const steps of ["at once", "reopened", "edited"]) {
    await page.keyboard.press("c");
    await expect(chip("Priority")).toHaveAccessibleName("Priority: Urgent");
    await expect(chip("Assignee")).toHaveAccessibleName(
      `Assignee: ${me.user.displayName}`,
    );
    if (steps === "reopened") {
      await dialog.getByLabel("Title").fill("Oil the hinge");
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await page.keyboard.press("c");
      await expect(chip("Priority")).toHaveAccessibleName("Priority: Urgent");
    }
    if (steps === "edited") await chooseFromChip(chip("Priority"), "High");
    await dialog.getByLabel("Team").selectOption(target.id);
    await expect(chip("Priority")).toHaveAccessibleName(
      `Priority: ${steps === "edited" ? "High" : "No priority"}`,
    );
    await expect(chip("Assignee")).toHaveAccessibleName("Assignee: Unassigned");
    await dialog.getByRole("button", { name: "Discard" }).click();
    await expect(dialog).toHaveCount(0);
  }
});

async function holdChange(page: Page, task: Task) {
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    held.resolve();
    await release.promise;
    await route.fallback();
  });
  await linkOf(page, task).focus();
  await page.keyboard.press("s");
  await page.keyboard.type("Done");
  await expect(page.locator('[role="menuitem"]:focus')).toHaveText("Done");
  await page.keyboard.press("Enter");
  await held.promise;
  await expect(linkOf(page, task)).toBeFocused();
  return () => release.resolve();
}

for (const leaving of ["wheel", "pointer", "PageDown"] as const)
  test(`the page does not follow a change by key after the person left with ${leaving}`, async ({
    page,
  }) => {
    const { project, me, status, newTask, newTasks } = await team();
    await newTasks(30, { statusId: status("Todo").id });
    const task = await newTask("Prune the quince");
    await openSignedIn(page, me.api, `/teams/${project.key}`);
    const release = await holdChange(page, task);
    await page.evaluate(() =>
      document.addEventListener("scrollend", () => {
        document.body.dataset.scrolled = "";
      }),
    );
    await page.mouse.move(1275, 300);
    if (leaving === "wheel") await page.mouse.wheel(0, 300);
    else if (leaving === "PageDown") await page.keyboard.press("PageDown");
    else {
      await page.evaluate(() =>
        document.addEventListener("mousedown", (e) => e.preventDefault()),
      );
      await page.mouse.down();
      await page.mouse.up();
    }
    if (leaving !== "pointer")
      await expect(page.locator("body[data-scrolled]")).toBeAttached();
    release();
    await expect(
      page
        .getByRole("region", { name: "Done", exact: true })
        .locator(`a[href="/tasks/${task.identifier}"]`),
    ).toBeFocused();
    await expect(linkOf(page, task)).not.toBeInViewport();
  });

test("at 768 pixels a crowded row gives up the words before the name of the delegate", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  const name = "Samantha Montgomery";
  const holder = await newReader(api, project, name);
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Bug", color: "#cc2222" },
  });
  const task = await newTask("Mend the long ladder behind the old press", {
    assigneeId: me.user.id,
    delegateId: holder.user.id,
    labelIds: [label.id],
    dueOn: "2030-12-31",
  });
  await openSignedIn(page, me.api, `/teams/${project.key}`);
  const seen = (text: string) =>
    itemOf(page, task)
      .locator('[id$="holder"]')
      .evaluate((box, text) => {
        const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        while (texts.nextNode()) {
          const node = texts.currentNode as Text;
          const at = node.data.indexOf(text);
          if (at < 0) continue;
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + text.length);
          const part = range.getBoundingClientRect();
          const { left, right, top, bottom } = box.getBoundingClientRect();
          return (
            part.left >= left - 1 &&
            part.right <= right + 1 &&
            part.top >= top - 1 &&
            part.bottom <= bottom + 1
          );
        }
        return false;
      }, text);
  await page.setViewportSize({ width: 768, height: 600 });
  await expect.poll(() => seen("Samantha")).toBe(true);
  await expect.poll(() => seen("Delegated to")).toBe(false);
  await expect(linkOf(page, task)).toHaveAccessibleDescription(
    new RegExp(`Delegated to ${name}$`),
  );
  await expect(
    itemOf(page, task).getByTitle(`Delegated to ${name}`),
  ).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 600 });
  await expect.poll(() => seen("Samantha")).toBe(true);
  await expect.poll(() => seen("Delegated to")).toBe(true);
});

test("a status that the team does not have leaves New task in Active at its default", async ({
  page,
}) => {
  const { project, me } = await team();
  await openSignedIn(
    page,
    me.api,
    `/teams/${project.key}/active?status=${randomUUID()}`,
  );
  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  await expect(propertyChip(composer(page), "Status")).toHaveAccessibleName(
    "Status: Todo",
  );
});

test("Esc after F returns to the Filter button when the row is gone", async ({
  page,
}) => {
  const { project, me, status, newTask, newTasks } = await team();
  await newTasks(2);
  const task = await newTask("Rake the path");
  await openSignedIn(
    page,
    me.api,
    `/teams/${project.key}?status=${status("Backlog").id}`,
  );
  const release = await holdChange(page, task);
  await page.keyboard.press("f");
  await expect(page.getByRole("menuitem", { name: "Status" })).toBeFocused();
  const read = Promise.withResolvers<void>();
  const list = new RegExp(`/api/v1/tasks\\?project=${project.key}&`);
  const listing = page.waitForRequest(list);
  await page.route(list, async (route) => {
    await read.promise;
    await route.fallback();
  });
  release();
  await expect(linkOf(page, task)).toHaveCount(0);
  await listing;
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  await page.keyboard.press("Escape");
  const refreshed = page.waitForResponse(list);
  read.resolve();
  await refreshed;
  await expect(
    page.locator('a[data-row]:focus, button[aria-label="Filter"]:focus'),
  ).toHaveCount(1);
  await page.clock.resume();
  await expect(
    page.getByRole("button", { name: "Filter", exact: true }),
  ).toBeFocused();
});

async function twoTeams() {
  const first = await team();
  const tag = uniqueSuffix().toUpperCase();
  const second = await first.api.request(createProjectRoute, {
    body: { key: `T${tag}`, name: `Press ${tag}` },
  });
  await first.api.request(setProjectMemberRoute, {
    params: { key: second.key, actorId: first.me.user.id },
    body: { role: "member" },
  });
  return { ...first, second };
}

async function visit(page: Page, name: string) {
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { level: 1, name, exact: true }),
  ).toBeVisible();
}

test("a draft with only an assignee keeps its team and assignee when New task opens elsewhere and closes without an edit", async ({
  page,
}) => {
  const { project, second, me, other } = await twoTeams();
  await openSignedIn(page, me.api);
  const dialog = composer(page);
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  };
  await visit(page, second.name);
  await page.keyboard.press("c");
  await dialog.getByLabel("Title").fill("Oil the press");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);

  await visit(page, project.name);
  await page.keyboard.press("c");
  const assignee = propertyChip(dialog, "Assignee");
  await chooseFromChip(assignee, other.user.displayName);
  await close();
  for (const place of ["Inbox", project.name]) {
    await visit(page, place);
    await page.keyboard.press("c");
    await expect(dialog.getByLabel("Team")).toHaveValue(project.id);
    await expect(assignee).toHaveAccessibleName(
      `Assignee: ${other.user.displayName}`,
    );
    await expect(dialog.getByRole("button", { name: "Discard" })).toBeVisible();
    await close();
  }
});

test("a draft with only a label keeps its team and label when New task opens from another team and closes without an edit", async ({
  page,
}) => {
  const { api, project, second, me } = await twoTeams();
  await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Bug", color: "#cc2222" },
  });
  await openSignedIn(page, me.api);
  const dialog = composer(page);
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  await visit(page, project.name);
  await page.keyboard.press("c");
  await labels.click();
  await page.getByRole("menuitemcheckbox", { name: "Bug" }).click();
  await page.keyboard.press("Escape");
  await expect(labels).toHaveAccessibleName("Labels: Bug");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await visit(page, second.name);
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Team")).toHaveValue(project.id);
  await expect(labels).toHaveAccessibleName("Labels: Bug");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await visit(page, project.name);
  await page.keyboard.press("c");
  await expect(labels).toHaveAccessibleName("Labels: Bug");
});
