import { randomBytes } from "node:crypto";
import {
  type ActorId,
  archiveTaskRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  getTaskRoute,
  type Project,
  type Task,
  updateProjectRoute,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

const publicTeams: Project["key"][] = [];

test.afterEach(async () => {
  const { api } = await workspace();
  for (const key of publicTeams.splice(0))
    await api.request(updateProjectRoute, {
      params: { key },
      body: { visibility: "private" },
    });
});

async function team(visibility: "private" | "public" = "private") {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `Q${suffix}`, name: `Quay ${suffix}`, visibility },
  });
  if (visibility === "public") publicTeams.push(project.key);
  const me = await newReader(api, project, `Zora ${suffix}`);
  const other = await newReader(api, project, `Milo ${suffix}`);
  const newTask = async (title: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      })
    ).task;
  const stored = (task: Task) =>
    api.request(getTaskRoute, { params: { ref: task.id }, query: {} });
  const assign = (task: Task, assigneeId: ActorId) =>
    api.request(updateTaskRoute, {
      params: { ref: task.id },
      body: { assigneeId },
    });
  return { api, project, me, other, newTask, stored, assign };
}

async function open(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

function property(page: Page, name: string) {
  return page.getByRole("button", { name: new RegExp(`^${name}: `) });
}

const focusedItem = (page: Page) => page.locator('[role="menuitem"]:focus');
const marked = (page: Page) =>
  page.locator('[role="menuitem"][aria-current="true"]');

function patchesOf(page: Page): unknown[] {
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON());
  });
  return sent;
}

async function runCommand(page: Page, name: string) {
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu).toBeVisible();
  await page.keyboard.type(name);
  await expect(menu.getByRole("option", { selected: true })).toContainText(
    name,
  );
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
}

async function commandsOf(page: Page, group: string) {
  await page.keyboard.press("Control+k");
  const options = page
    .getByRole("dialog", { name: "Command menu" })
    .getByRole("group", { name: group })
    .getByRole("option");
  await expect(options.first()).toBeVisible();
  const names = await options.allTextContents();
  await page.keyboard.press("Escape");
  return names;
}

test("a priority change by key puts the focused task first as soon as it saves", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  await newTask("Stack the plates");
  await newTask("Stack the bowls");
  await signIn(page, me.credentials);
  await open(page, `/teams/${project.key}`);
  const links = page.locator("main a[data-row]");
  const path = await links.nth(1).getAttribute("href");
  await links.nth(1).press("p");
  await expect(focusedItem(page)).toHaveText("No priority");
  await page.keyboard.press("Home");
  await expect(focusedItem(page)).toHaveText("Urgent");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  await expect(links.first()).toHaveAttribute("href", path ?? "", {
    timeout: 1500,
  });
  await expect(links.first()).toBeFocused();
});

test("a quick Enter in the assignee menu keeps the assignee, and without one the menu starts on Unassigned", async ({
  page,
}) => {
  const { me, other, newTask, stored, assign } = await team();
  const taken = await newTask("Mend the net");
  const free = await newTask("Paint the hull");
  await assign(taken, other.user.id);
  await signIn(page, me.credentials);

  await open(page, `/tasks/${taken.identifier}`);
  await property(page, "Assignee").focus();
  await page.keyboard.press("Enter");
  await expect(focusedItem(page)).toHaveText(other.user.displayName);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(property(page, "Assignee")).toHaveText(other.user.displayName);
  expect((await stored(taken)).assigneeId).toBe(other.user.id);

  await open(page, `/tasks/${free.identifier}`);
  await property(page, "Assignee").focus();
  await page.keyboard.press("Enter");
  await expect(focusedItem(page)).toHaveText("Unassigned");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await stored(free)).toMatchObject({
    assigneeId: null,
    version: free.version,
  });
});

test("at 200% zoom the assignee menu shows a present assignee from far down the list, also when the key opens it from the top of a long page", async ({
  page,
}) => {
  const { api, me, other, newTask, assign } = await team("public");
  const task = await newTask("Sound the horn");
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { description: "Three long blasts.\n\n".repeat(30) },
  });
  await assign(task, other.user.id);
  await page.route(/\/api\/v1\/actors(\?|$)/, (route) =>
    route.fulfill({
      json: {
        data: Array.from({ length: 40 }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
          kind: "human",
          handle: `crew-${i + 1}`,
          displayName: `Crew ${String(i + 1).padStart(2, "0")}`,
          ownerId: null,
          deactivatedAt: null,
        })),
        nextCursor: null,
      },
    }),
  );
  const last = "00000000-0000-4000-8000-000000000040";
  await page.route(`**/api/v1/tasks/${task.identifier}?*`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, assigneeId: last } });
  });
  await page.setViewportSize({ width: 640, height: 400 });
  await signIn(page, me.credentials);
  await open(page, `/tasks/${task.identifier}`);
  await expect(page.getByRole("button", { name: "Properties" })).toBeVisible();
  await expect(page.getByText("Three long blasts.").last()).toBeAttached();
  await page.getByRole("button", { name: "Task actions" }).focus();
  await page.keyboard.press("a");
  await expect(focusedItem(page)).toHaveText("Crew 40");
  await expect(focusedItem(page)).toBeInViewport({ ratio: 1 });
});

test("the status, priority and assignee menus mark the present value and no other", async ({
  page,
}) => {
  const { me, project, newTask, assign } = await team();
  const task = await newTask("Coil the rope");
  await assign(task, me.user.id);
  await signIn(page, me.credentials);
  const expectMarks = async (focused?: Locator) => {
    for (const [key, value] of [
      ["s", "Backlog"],
      ["p", "No priority"],
      ["a", me.user.displayName],
    ] as const) {
      await page.keyboard.press(key);
      await expect(marked(page)).toHaveCount(1);
      await expect(marked(page)).toHaveAccessibleName(value);
      expect(
        await marked(page).evaluate(
          (item) => getComputedStyle(item, "::after").content,
        ),
      ).toContain("✓");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      if (focused) await expect(focused).toBeFocused();
    }
  };
  const row = page.locator("a[data-row]");
  await open(page, `/tasks/${task.identifier}`);
  await expectMarks();
  await open(page, `/teams/${project.key}`);
  await expect(row).toBeVisible();
  await page.keyboard.press("j");
  await expect(row).toBeFocused();
  await expectMarks(row);
  await open(page, "/my-tasks/assigned");
  await expect(row).toBeVisible();
  await page.keyboard.press("j");
  await expect(row).toBeFocused();
  await expectMarks(row);
});

test("Escape in a menu opened by a command focuses its button when the next frame comes late", async ({
  page,
}) => {
  const { me, newTask } = await team();
  const { identifier } = await newTask("Check the winch");
  await signIn(page, me.credentials);
  await open(page, `/tasks/${identifier}`);
  await property(page, "Priority").focus();
  await page.evaluate(() => {
    const frame = window.requestAnimationFrame;
    const late: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => late.push(callback);
    let opened = false;
    const observer = new MutationObserver(() => {
      const menu = document.querySelector('[role="menu"]');
      opened ||= menu !== null;
      if (!opened || menu) return;
      observer.disconnect();
      window.requestAnimationFrame = frame;
      for (const callback of late) callback(performance.now());
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await runCommand(page, "Change assignee…");
  await expect(focusedItem(page)).toHaveText("Unassigned");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(property(page, "Assignee")).toBeFocused();
});

for (const overlay of ["menu", "dialog"] as const)
  test(`a quick shortcut after Escape leaves the list row alone while the ${overlay} returns focus`, async ({
    page,
  }) => {
    const { me, project, newTask } = await team();
    await newTask("Paint the hull");
    await newTask("Mend the sail");
    await signIn(page, me.credentials);
    const path = `/teams/${project.key}`;
    await open(page, path);
    const rows = page.locator("main a[data-row]");
    await expect(rows).toHaveCount(2);
    const row = rows.last();
    await row.focus();
    await page.clock.install();
    await page.keyboard.press(overlay === "menu" ? "p" : "Control+k");
    await expect(page.getByRole(overlay)).toBeVisible();
    await page.evaluate(() => {
      const schedule = window.setTimeout;
      window.setTimeout = Object.assign(
        (handler: TimerHandler, delay?: number, ...args: unknown[]) =>
          schedule(handler, delay ? delay : 10_000, ...args),
        schedule,
      );
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole(overlay)).toHaveCount(0);
    await page.keyboard.press("j");
    await page.keyboard.press("x");
    await page.keyboard.press("Space");
    await expect(rows.first()).not.toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await page.clock.runFor(10_000);
    await expect(row).toBeFocused();
    await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
  });

test("C opens New task after leaving a team with a filter submenu open", async ({
  page,
}) => {
  const { me, project, newTask } = await team();
  const task = await newTask("Check the moorings");
  await signIn(page, me.credentials);
  const path = `/teams/${project.key}`;
  await page.locator(`a[href="${path}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  const row = page.getByRole("link", { name: task.identifier });
  await row.focus();
  await page.keyboard.press("f");
  await page
    .getByRole("menuitem", { name: "Status", exact: true })
    .press("ArrowRight");
  const todo = page.getByRole("menuitemcheckbox", {
    name: "Todo",
    exact: true,
  });
  await todo.press("Enter");
  await expect(row).toHaveCount(0);
  await expect(todo).toBeFocused();
  await page.evaluate(() => history.go(-2));
  await expect(page).toHaveURL(/\/my-tasks\/assigned$/);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
});

test("the command menu of a task assigns, labels, delegates, adds a sub-task and goes to the comment field, and leaves out what the person cannot use", async ({
  page,
}) => {
  const { api, project, me, newTask, stored } = await team();
  await team("public");
  const task = await newTask("Check the anchor");
  const { identifier } = task;
  await signIn(page, me.credentials);
  await open(page, `/tasks/${identifier}`);
  const before = await commandsOf(page, identifier);
  expect(before[0]).toBe("Rename task");
  expect(before).toEqual(
    expect.arrayContaining([
      "Assign to me",
      "Change assignee…",
      "Delegate to…",
      "Add sub-task",
      "Write a comment",
      "Move to team…",
    ]),
  );
  expect(before).not.toContain("Change labels…");

  await runCommand(page, "Assign to me");
  await expect(property(page, "Assignee")).toHaveText(me.user.displayName);
  expect((await stored(task)).assigneeId).toBe(me.user.id);
  expect(await commandsOf(page, identifier)).not.toContain("Assign to me");

  await api.request(createLabelRoute, {
    body: { name: "Rust", color: "#aa5500", projectId: project.id },
  });
  await page.reload();
  await expect(property(page, "Labels")).toBeVisible();
  await runCommand(page, "Change labels…");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Rust" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(property(page, "Labels")).toBeFocused();

  await runCommand(page, "Change assignee…");
  await expect(focusedItem(page)).toHaveText(me.user.displayName);
  await page.keyboard.press("Escape");
  await expect(property(page, "Assignee")).toBeFocused();

  await runCommand(page, "Delegate to…");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await expect(dialog.getByLabel("Delegate")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Delegate to…" }),
  ).toBeFocused();

  await runCommand(page, "Add sub-task");
  await expect(
    page.getByRole("textbox", { name: "Sub-task title" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");

  await runCommand(page, "Write a comment");
  const comment = page.getByRole("textbox", { name: "Comment" });
  await expect(comment).toBeFocused();
  await expect(comment).toBeInViewport({ ratio: 1 });
});

test("a workspace owner outside a private team is not offered Assign to me, and I leaves the task as it is", async ({
  page,
}) => {
  const { me, stored } = await team();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const shed = await me.api.request(createProjectRoute, {
    body: { key: `Q${suffix}`, name: `Shed ${suffix}`, visibility: "private" },
  });
  const { task } = await me.api.request(createTaskRoute, {
    body: { projectId: shed.id, title: "Lock the shed" },
  });
  await signIn(page, admin);
  await open(page, `/tasks/${task.identifier}`);
  const offered = await commandsOf(page, task.identifier);
  expect(offered).toContain("Change assignee…");
  expect(offered).not.toContain("Assign to me");
  const focusedMenu = page.locator('[role="menu"]:focus-within');
  await page.keyboard.press("i");
  await page.keyboard.press("p");
  await expect(focusedMenu).toBeVisible();
  await page.keyboard.type("High");
  await expect(focusedItem(page)).toHaveText("High");
  await page.keyboard.press("Enter");
  await expect(property(page, "Priority")).toHaveText("High");
  expect((await stored(task)).assigneeId).toBeNull();

  const sent = patchesOf(page);
  await open(page, `/teams/${shed.key}`);
  await expect(page.locator("a[data-row]")).toBeVisible();
  await page.keyboard.press("j");
  await expect(page.locator("a[data-row]")).toBeFocused();
  await page.keyboard.press("i");
  await page.keyboard.press("p");
  await expect(focusedMenu).toBeVisible();
  await page.keyboard.type("Low");
  await expect(focusedItem(page)).toHaveText("Low");
  await page.keyboard.press("Enter");
  await expect(property(page, "Priority")).toHaveAccessibleName(
    "Priority: Low",
  );
  expect(sent).toEqual([{ priority: 4 }]);
});

test("on a task page S, P, A and L open their menus and I assigns the task, but not in a field, with a modifier, in a dialog or when single keys are off", async ({
  page,
}) => {
  const { me, newTask, stored } = await team();
  const task = await newTask("Trim the sail");
  await signIn(page, me.credentials);
  await open(page, `/tasks/${task.identifier}`);
  const menu = page.getByRole("menu");
  for (const [key, name] of [
    ["s", "Status"],
    ["p", "Priority"],
    ["a", "Assignee"],
    ["l", "Labels"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(page.getByRole("menu", { name })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(property(page, name)).toBeFocused();
  }

  const comment = page.getByRole("textbox", { name: "Comment" });
  await comment.focus();
  await page.keyboard.type("spali");
  await expect(comment).toHaveText("spali");
  await property(page, "Status").focus();
  for (const modifier of ["Shift", "Alt"])
    for (const key of ["s", "p", "a", "l", "i"])
      await page.keyboard.press(`${modifier}+${key}`);
  await runCommand(page, "Delegate to…");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByRole("button", { name: "Delegate", exact: true }).focus();
  await page.keyboard.type("spali");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await runCommand(page, "Turn off single-key shortcuts");
  await page.keyboard.type("spali");
  await runCommand(page, "Turn on single-key shortcuts");
  await expect(menu).toHaveCount(0);
  expect((await stored(task)).assigneeId).toBeNull();

  await page.keyboard.press("i");
  await expect(property(page, "Assignee")).toHaveText(me.user.displayName);
  expect((await stored(task)).assigneeId).toBe(me.user.id);
});

for (const layout of ["list", "board"] as const)
  test(`on a focused task of a ${layout} S, P, A and I change it with Priority hidden, and the focus returns to the task`, async ({
    page,
  }) => {
    const { project, me, other, newTask, stored } = await team();
    const task = await newTask("Load the crates");
    await me.api.request(createViewPreferencesRoute, {
      body: {
        type: "user",
        viewType: "allTasks",
        project: project.key,
        preferences: { fieldPriority: false },
      },
    });
    await signIn(page, me.credentials);
    await open(page, `/teams/${project.key}?view=${layout}`);
    const link = page.getByRole("link", { name: task.identifier });
    await expect(link).toBeVisible();
    await expect(property(page, "Priority")).toHaveCount(0);
    await page.keyboard.press("s");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.keyboard.press("j");
    await expect(link).toBeFocused();

    await page.keyboard.press("p");
    await expect(focusedItem(page)).toHaveText("No priority");
    await page.keyboard.press("Escape");
    await expect(link).toBeFocused();
    await page.keyboard.press("p");
    await expect(focusedItem(page)).toHaveText("No priority");
    await page.keyboard.press("Home");
    await expect(focusedItem(page)).toHaveText("Urgent");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await stored(task)).priority).toBe(1);
    await expect(link).toBeFocused();

    await page.keyboard.press("a");
    await expect(focusedItem(page)).toHaveText("Unassigned");
    await page.keyboard.type(other.user.displayName);
    await expect(focusedItem(page)).toHaveText(other.user.displayName);
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await stored(task)).assigneeId)
      .not.toBeNull();
    await expect(link).toBeFocused();
    await expect(
      page.getByRole("listitem").filter({ has: link }),
    ).toContainText(other.user.displayName);

    await page.keyboard.press("i");
    await expect(
      page.getByRole("listitem").filter({ has: link }),
    ).toContainText(me.user.displayName);

    await page.keyboard.press("s");
    await expect(page.getByRole("menu", { name: "Status" })).toBeVisible();
    await page.keyboard.type("Todo");
    await expect(focusedItem(page)).toHaveText("Todo");
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("region", { name: "Todo" }).getByRole("link", {
        name: task.identifier,
      }),
    ).toBeFocused();
  });

for (const layout of ["list", "board"] as const)
  test(`L on a focused task of a ${layout} marks its labels, adds and removes them while the menu stays open, and leaves the other task as it is`, async ({
    page,
  }) => {
    const { api, project, me, newTask, stored } = await team();
    const label = (name: string) =>
      api.request(createLabelRoute, {
        body: { name, color: "#aa5500", projectId: project.id },
      });
    const rust = await label("Rust");
    const tar = await label("Tar");
    const task = await newTask("Scrape the hull");
    const other = await newTask("Dry the dock");
    await api.request(updateTaskRoute, {
      params: { ref: task.id },
      body: { labelIds: [rust.id] },
    });
    await signIn(page, me.credentials);
    await open(page, `/teams/${project.key}?view=${layout}`);
    const link = page.getByRole("link", { name: task.identifier });
    await link.focus();
    await page.keyboard.press("l");
    const choice = (name: string) =>
      page.getByRole("menuitemcheckbox", { name });
    await expect(choice("Rust")).toBeChecked();
    await expect(choice("Tar")).not.toBeChecked();
    await choice("Tar").click();
    await expect(choice("Tar")).toBeChecked();
    const labelsOf = async () => [...(await stored(task)).labelIds].sort();
    await expect.poll(labelsOf).toEqual([rust.id, tar.id].sort());
    await choice("Rust").click();
    await expect(choice("Rust")).not.toBeChecked();
    await expect.poll(labelsOf).toEqual([tar.id]);
    expect((await stored(other)).labelIds).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(link).toBeFocused();
  });

test("on an archived task the keys do nothing, on its page and in a row, and its menus still open by mouse", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Harbor ${project.key}`,
      leadTeamId: project.id,
      teamIds: [project.id],
    },
  });
  const task = await newTask("Scrap the old buoy");
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: outcome.id },
  });
  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await signIn(page, me.credentials);
  const sent = patchesOf(page);
  const expectNoKeys = async () => {
    for (const key of ["i", "s", "p", "a", "l"]) {
      await page.keyboard.press(key);
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
    await property(page, "Priority").click();
    await expect(page.getByRole("menu", { name: "Priority" })).toBeVisible();
  };

  await open(page, `/tasks/${task.identifier}`);
  await expect(page.getByText("This task is archived.")).toBeVisible();
  await expectNoKeys();
  await page.getByRole("menuitem", { name: "High" }).click();
  await expect(property(page, "Priority")).toHaveText("High");
  expect(sent).toEqual([{ priority: 2 }]);

  await open(page, `/project/${outcome.id}?tasksTeam=${project.key}`);
  const link = page.getByRole("link", { name: task.identifier });
  await link.focus();
  await expectNoKeys();
  await page.getByRole("menuitem", { name: "Low" }).click();
  await expect(property(page, "Priority")).toHaveAccessibleName(
    "Priority: Low",
  );
  expect(sent).toEqual([{ priority: 2 }, { priority: 4 }]);
});

test("a quick Enter in the assignee menu changes nothing when the assignee is suspended", async ({
  page,
}) => {
  const { api, project, me, other, newTask, assign } = await team();
  const task = await newTask("Splice the cable");
  await assign(task, other.user.id);
  await api.request(updateUserRoute, {
    params: { id: other.user.id },
    body: { deactivated: true },
  });
  await signIn(page, me.credentials);
  const sent = patchesOf(page);
  const row = page.locator("a[data-row]");
  const expectNoChange = async (focused?: Locator) => {
    await page.keyboard.press("a");
    const menu = page.getByRole("menu", { name: "Assignee" });
    await expect(
      menu.getByRole("menuitem", { name: me.user.displayName }),
    ).toBeVisible();
    await expect(
      menu.getByRole("searchbox", { name: "Filter people" }),
    ).toBeFocused();
    await expect(focusedItem(page)).toHaveCount(0);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    if (focused) await expect(focused).toBeFocused();
    await page.keyboard.press("p");
    await page.keyboard.type("High");
    await expect(focusedItem(page)).toHaveText("High");
    await page.keyboard.press("Enter");
    await expect(property(page, "Priority")).toHaveAccessibleName(
      "Priority: High",
    );
  };
  await open(page, `/tasks/${task.identifier}`);
  await expectNoChange();
  expect(sent).toEqual([{ priority: 2 }]);
  await open(page, `/teams/${project.key}`);
  await expect(page.locator("a[data-row]")).toBeVisible();
  await page.keyboard.press("j");
  await expect(row).toBeFocused();
  await expectNoChange(row);
  expect(sent).not.toContainEqual(
    expect.objectContaining({ assigneeId: expect.anything() }),
  );
  expect(sent).not.toContainEqual({ assigneeId: null });
});

test("offline the keys of a task page do nothing and the command menu leaves out the new changes, until the connection returns", async ({
  page,
  context,
}) => {
  const { api, project, me, newTask } = await team();
  await api.request(createLabelRoute, {
    body: { name: "Rust", color: "#aa5500", projectId: project.id },
  });
  const task = await newTask("Raise the flag");
  await signIn(page, me.credentials);
  await open(page, `/tasks/${task.identifier}`);
  const changes = [
    "Assign to me",
    "Change assignee…",
    "Change labels…",
    "Delegate to…",
    "Add sub-task",
  ];
  expect(await commandsOf(page, task.identifier)).toEqual(
    expect.arrayContaining(changes),
  );
  await context.setOffline(true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  for (const key of ["i", "s", "p", "a", "l"]) {
    await page.keyboard.press(key);
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
  const offered = await commandsOf(page, task.identifier);
  expect(offered).toContain("Change status…");
  expect(offered.filter((name) => changes.includes(name))).toEqual([]);

  await context.setOffline(false);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toHaveCount(0);
  await page.keyboard.press("i");
  await expect(property(page, "Assignee")).toHaveText(me.user.displayName);
});

test.describe("at 390 pixels", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const names = ["Status", "Priority", "Assignee"] as const;
  const toggle = (page: Page) =>
    page.getByRole("button", { name: "Properties" });

  async function expectUnderTitle(page: Page) {
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    const bottom = async (item: Locator) => {
      const box = await item.boundingBox();
      return (box?.y ?? 0) + (box?.height ?? 0);
    };
    for (const name of names) {
      await expect(property(page, name)).toBeVisible();
      await expect(
        page.getByRole("button", {
          name: new RegExp(`^${name}: `),
          includeHidden: true,
        }),
      ).toHaveCount(1);
      const at = await bottom(property(page, name));
      expect(at).toBeGreaterThan(
        await bottom(page.getByRole("heading", { level: 1 })),
      );
      expect(at).toBeLessThan(
        await bottom(page.getByRole("region", { name: "Description" })),
      );
    }
  }

  test("status, priority and assignee stand once under the title, and their menus and keys work without unfolding the properties", async ({
    page,
  }) => {
    const { me, newTask, stored } = await team();
    const task = await newTask("Tar the planks");
    await signIn(page, me.credentials);
    await open(page, `/tasks/${task.identifier}`);
    await expectUnderTitle(page);

    for (const [name, choice] of [
      ["Status", "Todo"],
      ["Priority", "High"],
      ["Assignee", me.user.displayName],
    ] as const) {
      await property(page, name).click();
      await page.getByRole("menuitem", { name: choice, exact: true }).click();
      await expect(property(page, name)).toHaveText(choice);
    }
    expect(await stored(task)).toMatchObject({
      priority: 2,
      assigneeId: me.user.id,
    });
    for (const [key, name] of [
      ["s", "Status"],
      ["p", "Priority"],
      ["a", "Assignee"],
    ] as const) {
      await page.keyboard.press(key);
      await expect(
        page.getByRole("menu", { name: new RegExp(`^${name}`) }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(property(page, name)).toBeFocused();
    }
    await expectUnderTitle(page);
    expect(
      await page.evaluate<boolean>(
        "document.documentElement.scrollWidth > window.innerWidth",
      ),
    ).toBe(false);

    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    const inside = page.getByRole("region", { name: "Properties" });
    await expect(
      inside.getByRole("button", { name: "No due date" }),
    ).toBeVisible();
    for (const name of names) await expect(property(page, name)).toHaveCount(1);
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const name of names) {
      await expect(property(page, name)).toHaveCount(1);
      await expect(
        inside.getByRole("button", { name: new RegExp(`^${name}: `) }),
      ).toBeVisible();
    }
  });

  test("on an archived task the menus under the title still save, and offline a choice there says why it was not saved", async ({
    page,
    context,
  }) => {
    const { api, me, newTask, stored } = await team();
    const task = await newTask("Sell the old mast");
    await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
    await signIn(page, me.credentials);
    await open(page, `/tasks/${task.identifier}`);
    await expect(page.getByText("This task is archived.")).toBeVisible();
    await expectUnderTitle(page);
    await property(page, "Priority").click();
    await page.getByRole("menuitem", { name: "High" }).click();
    await expect(property(page, "Priority")).toHaveText("High");

    await property(page, "Priority").click();
    await context.setOffline(true);
    await expect(
      page.getByText("You're offline. Showing saved data.", { exact: true }),
    ).toBeVisible();
    await page.getByRole("menuitem", { name: "Low" }).click();
    await expectUnderTitle(page);
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("alert")).toBeInViewport();
    await expect(page.getByRole("alert")).toContainText(
      "You're offline. This change was not saved.",
    );
    await expect(property(page, "Priority")).toHaveText("High");
    await context.setOffline(false);
    expect((await stored(task)).priority).toBe(2);
  });

  test("with the properties unfolded, a refused change shows its reason once next to where it was made, until a change there succeeds", async ({
    page,
  }) => {
    const { api, me, newTask, stored } = await team();
    const task = await newTask("Caulk the seams");
    await api.request(updateTaskRoute, {
      params: { ref: task.id },
      body: { description: "Heat the pitch.\n\n".repeat(30) },
    });
    await signIn(page, me.credentials);
    await open(page, `/tasks/${task.identifier}`);
    await toggle(page).click();
    const due = page.getByLabel(/^Due date/);
    await expect(due).toBeVisible();
    const path = `**/api/v1/tasks/${task.identifier}`;
    const refuse = () =>
      page.route(path, (route) =>
        route.request().method() === "PATCH"
          ? route.fulfill({
              status: 403,
              contentType: "application/problem+json",
              body: JSON.stringify({
                type: "about:blank",
                title: "Forbidden",
                status: 403,
                detail: "The harbor master says no.",
              }),
            })
          : route.fallback(),
      );
    const choosePriority = async (name: string) => {
      await property(page, "Priority").click();
      await page.getByRole("menuitem", { name }).click();
    };
    const setDue = async (day: string) => {
      await due.click();
      await due.fill(day);
      await due.press("Enter");
    };
    const alert = page.getByRole("alert");
    const boxOf = async (item: Locator) => {
      const box = await item.boundingBox();
      if (!box) throw new Error("The item has no box");
      return box;
    };

    await refuse();
    await choosePriority("High");
    await expect(alert).toHaveCount(1);
    await expect(alert).toContainText("The harbor master says no.");
    await expect(alert).toBeInViewport({ ratio: 1 });
    const control = await boxOf(property(page, "Priority"));
    const reason = await boxOf(alert);
    expect(reason.y).toBeGreaterThanOrEqual(control.y + control.height);
    expect(reason.y - control.y).toBeLessThan(3 * control.height);
    await page.unroute(path);
    await choosePriority("High");
    await expect(property(page, "Priority")).toHaveText("High");
    await expect(alert).toHaveCount(0);

    await refuse();
    await setDue("2027-03-01");
    await expect(alert).toHaveCount(1);
    await expect(alert).toBeInViewport({ ratio: 1 });
    expect((await boxOf(alert)).y).toBeGreaterThan(
      (await boxOf(toggle(page))).y,
    );
    await page.unroute(path);
    await setDue("2027-03-01");
    await expect(due).toHaveText("Mar 1, 2027");
    await expect(alert).toHaveCount(0);
    expect(await stored(task)).toMatchObject({
      priority: 2,
      dueOn: "2027-03-01",
    });
  });
});

test("opening a row with J, K and Enter focuses the task heading", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  await newTask("Set the sail");
  await newTask("Check the ropes");
  await signIn(page, me.credentials);
  await open(page, `/teams/${project.key}`);
  const rows = page.locator("a[data-row]");
  await expect(rows).toHaveCount(2);
  for (const [key, index] of [
    ["j", 0],
    ["j", 1],
    ["k", 0],
  ] as const) {
    await page.keyboard.press(key);
    await expect(rows.nth(index)).toBeFocused();
  }
  const path = await rows.first().getAttribute("href");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(path ?? "");
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
});
