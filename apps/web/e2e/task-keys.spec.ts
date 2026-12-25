import { randomBytes } from "node:crypto";
import {
  type ActorId,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  getTaskRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team(visibility: "private" | "public" = "private") {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `Q${suffix}`, name: `Quay ${suffix}`, visibility },
  });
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
  page.getByRole("menuitem").filter({ hasText: "✓" });

async function runCommand(page: Page, name: string) {
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu).toBeVisible();
  await page.keyboard.type(name);
  await expect(menu.getByRole("option", { selected: true })).toHaveText(name);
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

test("a quick Enter in the assignee menu keeps the assignee, and without one the menu starts on the first person", async ({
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
  await expect(focusedItem(page)).toHaveText(`${other.user.displayName}✓`);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(property(page, "Assignee")).toHaveText(other.user.displayName);
  expect((await stored(taken)).assigneeId).toBe(other.user.id);

  await open(page, `/tasks/${free.identifier}`);
  await property(page, "Assignee").focus();
  await page.keyboard.press("Enter");
  await expect(focusedItem(page)).toHaveText(me.user.displayName);
  await page.keyboard.press("Enter");
  await expect(property(page, "Assignee")).toHaveText(me.user.displayName);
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
  await expect(focusedItem(page)).toHaveText("Crew 40✓");
  await expect(focusedItem(page)).toBeInViewport({ ratio: 1 });
});

test("the status, priority and assignee menus mark the present value and no other", async ({
  page,
}) => {
  const { me, project, newTask, assign } = await team();
  const task = await newTask("Coil the rope");
  await assign(task, me.user.id);
  await signIn(page, me.credentials);
  const expectMarks = async () => {
    for (const [key, value] of [
      ["s", "Backlog"],
      ["p", "No priority"],
      ["a", me.user.displayName],
    ] as const) {
      await page.keyboard.press(key);
      await expect(marked(page)).toHaveCount(1);
      await expect(marked(page)).toHaveAccessibleName(`${value} ✓`);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  };
  await open(page, `/tasks/${task.identifier}`);
  await expectMarks();
  await open(page, `/teams/${project.key}`);
  await expect(page.locator("a[data-row]")).toBeVisible();
  await page.keyboard.press("j");
  await expectMarks();
  await open(page, "/my-tasks/assigned");
  await expect(page.locator("a[data-row]")).toBeVisible();
  await page.keyboard.press("j");
  await expectMarks();
});

test("the command menu of a task assigns, labels, delegates, adds a sub-task and goes to the comment field, and leaves out what the person cannot use", async ({
  page,
}) => {
  const { api, project, me, newTask, stored } = await team();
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
  await expect(focusedItem(page)).toHaveText("Rust");
  await page.keyboard.press("Escape");
  await expect(property(page, "Labels")).toBeFocused();

  await runCommand(page, "Change assignee…");
  await expect(focusedItem(page)).toHaveText(`${me.user.displayName}✓`);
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
  await page.keyboard.press("i");
  await page.keyboard.press("p");
  await page.keyboard.type("High");
  await page.keyboard.press("Enter");
  await expect(property(page, "Priority")).toHaveText("High");
  expect((await stored(task)).assigneeId).toBeNull();

  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON());
  });
  await open(page, `/teams/${shed.key}`);
  await expect(page.locator("a[data-row]")).toBeVisible();
  await page.keyboard.press("j");
  await page.keyboard.press("i");
  await page.keyboard.press("p");
  await page.keyboard.type("Low");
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

    await page.keyboard.press("l");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await page.keyboard.press("p");
    await expect(focusedItem(page)).toHaveText("Urgent");
    await page.keyboard.press("Escape");
    await expect(link).toBeFocused();
    await page.keyboard.press("p");
    await expect(focusedItem(page)).toHaveText("Urgent");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await stored(task)).priority).toBe(1);
    await expect(link).toBeFocused();

    await page.keyboard.press("a");
    await expect(focusedItem(page)).toHaveText(me.user.displayName);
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
