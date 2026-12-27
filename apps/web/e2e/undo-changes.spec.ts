import { randomBytes } from "node:crypto";
import {
  createLabelGroupRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  listStatusesRoute,
  removeProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn, signInElsewhere } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `U${suffix}`, name: `Inlet ${suffix}`, visibility: "private" },
  });
  const { key } = project;
  const me = await newReader(api, project, `Runa ${suffix}`);
  const mate = await newReader(api, project, `Olav ${suffix}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const statusId = (name: string) =>
    statuses.find((status) => status.name === name)?.id ?? "";
  const newTask = async (title: string, fields: object = {}) => {
    const values = { statusId: statusId("Todo"), ...fields };
    const body = { projectId: project.id, title, ...values } as never;
    return (await api.request(createTaskRoute, { body })).task;
  };
  const stored = (task: Task) =>
    api.request(getTaskRoute, { params: { ref: task.id }, query: {} });
  const change = (task: Task, body: object) =>
    api.request(updateTaskRoute, { params: { ref: task.id }, body });
  return { api, project, me, mate, statusId, newTask, stored, change };
}

const linkOf = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);
const group = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const undoButton = (page: Page) =>
  page.getByRole("button", { name: "Undo", exact: true });
const message = (page: Page) =>
  page
    .getByRole("status")
    .filter({ hasText: /^(Changed|Notification archived) / });
const property = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(`^${name}: `) });

async function choose(page: Page, key: string, name: string) {
  await page.keyboard.press(key);
  const item = page.getByRole("menuitem", { name, exact: true });
  await item.focus();
  await item.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

function writesOf(page: Page): unknown[] {
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") sent.push(request.postDataJSON());
  });
  return sent;
}

test("in a list a status set by key shows a message, and Ctrl+Z puts the row back with the focus", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await newTask("Dry the sails");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await choose(page, "s", "Done");
  await expect(message(page)).toContainText(
    `Changed status of ${task.identifier}`,
  );
  await expect(undoButton(page)).toBeVisible();
  await expect(linkOf(page, task)).toBeFocused();
  await expect(group(page, "Done").locator("a[data-row]")).toHaveCount(1);

  await page.keyboard.press("Control+z");
  await expect(group(page, "Todo").locator("a[data-row]")).toHaveCount(2);
  await expect(linkOf(page, task)).toBeFocused();
  await expect(message(page)).toHaveCount(0);
  expect((await stored(task)).statusId).toBe(task.statusId);
});

test("a choice with the mouse in a row shows no message, and Ctrl+Z takes back two of them, the newest first", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const task = await newTask("Coil the rope", { priority: 3 });
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  for (const name of ["High", "Low"]) {
    await property(page, "Priority").click();
    await page.getByRole("menuitem", { name }).click();
    await expect(property(page, "Priority")).toHaveAccessibleName(
      `Priority: ${name}`,
    );
  }
  await expect.poll(async () => (await stored(task)).priority).toBe(4);
  await expect(undoButton(page)).toHaveCount(0);

  await page.keyboard.press("Control+z");
  await expect(property(page, "Priority")).toHaveAccessibleName(
    "Priority: High",
  );
  await page.keyboard.press("Control+z");
  await expect(property(page, "Priority")).toHaveAccessibleName(
    "Priority: Medium",
  );
  expect((await stored(task)).priority).toBe(3);
});

test("a row that left a filtered list comes back with the focus", async ({
  page,
}) => {
  const { project, me, newTask, statusId } = await team();
  const task = await newTask("Coil the rope");
  const other = await newTask("Dry the sails");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}?status=${statusId("Todo")}`);
  await linkOf(page, task).focus();
  await choose(page, "s", "Done");
  await expect(linkOf(page, task)).toHaveCount(0);
  await expect(linkOf(page, other)).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(linkOf(page, task)).toBeFocused();
});

test("on a board a drop shows a message, and a click on Undo returns the card and focuses it", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}?view=board`);
  await group(page, "Todo")
    .getByRole("listitem")
    .dragTo(group(page, "In Progress"));
  await expect(message(page)).toContainText(
    `Changed status of ${task.identifier}`,
  );
  await undoButton(page).click();
  await expect(group(page, "Todo").locator("a[data-row]")).toHaveCount(1);
  await expect(linkOf(page, task)).toBeFocused();
  await expect(message(page)).toHaveCount(0);
  expect((await stored(task)).statusId).toBe(task.statusId);
});

test("on a task page keys, the command menu and Undo work, the text of a field keeps Ctrl+Z, and the heading gets the focus after Enter on Undo", async ({
  page,
}) => {
  const { me, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await signIn(page, me.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(property(page, "Assignee")).toBeVisible();
  await page.keyboard.press("i");
  await expect(message(page)).toContainText(
    `Changed assignee of ${task.identifier}`,
  );
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.press("x");
  await comment.press("Control+z");
  await expect(comment).toHaveText("");
  const used = await page.getByRole("textbox", { name: "Task title" }).evaluate(
    (title) =>
      !title.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
  );
  expect(used).toBe(false);
  expect((await stored(task)).assigneeId).toBe(me.user.id);

  await undoButton(page).press("Enter");
  await expect(property(page, "Assignee")).toHaveText("No assignee");
  await expect(page.locator("main h1")).toBeFocused();

  await page.keyboard.press("Control+k");
  await page.keyboard.type("Change priority…");
  await page.keyboard.press("Enter");
  const urgent = page.getByRole("menuitem", { name: "Urgent" });
  await urgent.focus();
  await urgent.press("Enter");
  await expect(message(page)).toContainText(
    `Changed priority of ${task.identifier}`,
  );
  await page.keyboard.press("Control+z");
  await expect(property(page, "Priority")).toHaveText("No priority");
});

test("three tasks changed together get their own old values back in one step", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const tasks = [
    await newTask("Coil the rope", { priority: 1 }),
    await newTask("Dry the sails", { priority: 3 }),
    await newTask("Oil the winch"),
  ];
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await page.locator("main a[data-row]").first().focus();
  await page.keyboard.press("Control+a");
  await page.getByRole("button", { name: "Priority", exact: true }).click();
  await page.getByRole("menuitem", { name: "High" }).click();
  await expect(message(page)).toContainText("Changed priority of 3 tasks");
  await page.keyboard.press("Control+z");
  await expect(message(page)).toHaveCount(0);
  const priorities = (await Promise.all(tasks.map(stored))).map(
    ({ priority }) => priority,
  );
  expect(priorities).toEqual([1, 3, 0]);
});

for (const layout of ["list", "board"] as const) {
  test(`Ctrl+Z in a ${layout} restores each task's previous due date`, async ({
    page,
  }) => {
    const { project, me, newTask, stored } = await team();
    const dates = ["2027-01-01", null, "2027-01-03"];
    const tasks = await Promise.all(
      dates.map((dueOn, index) => newTask(`Dock ${index + 1}`, { dueOn })),
    );
    await signIn(page, me.credentials);
    await page.goto(`/teams/${project.key}?view=${layout}`);
    await page.locator("main a[data-row]").first().focus();
    await page.keyboard.press("Control+a");
    await page.getByRole("button", { name: "Due date", exact: true }).click();
    await page.getByLabel("Due date", { exact: true }).fill("2027-02-01");
    await page.getByRole("button", { name: "Set due date" }).click();
    await expect(message(page)).toContainText("Changed due date of 3 tasks");
    await page.keyboard.press("Control+z");
    await expect(message(page)).toHaveCount(0);
    expect(
      (await Promise.all(tasks.map(stored))).map(({ dueOn }) => dueOn),
    ).toEqual(dates);
  });

  test(`Undo in a ${layout} restores each task's labels and keeps a later label`, async ({
    page,
  }) => {
    const { api, project, me, mate, newTask, stored } = await team();
    const { id: groupId } = await api.request(createLabelGroupRoute, {
      body: { name: "Material", projectId: project.id },
    });
    const label = (name: string, fields: object = {}) =>
      api.request(createLabelRoute, {
        body: { name, color: "#aa5500", projectId: project.id, ...fields },
      });
    const [oak, pine, ash, steel, varnished] = await Promise.all([
      ...["Oak", "Pine", "Ash", "Steel"].map((name) =>
        label(name, { groupId }),
      ),
      label("Varnished"),
    ]);
    if (!oak || !pine || !ash || !steel || !varnished)
      throw new Error("Expected labels");
    const tasks = [
      await newTask("Beam", { labelIds: [oak.id] }),
      await newTask("Deck", { labelIds: [pine.id] }),
      await newTask("Rail", { labelIds: [ash.id] }),
    ] as const;
    await signIn(page, me.credentials);
    await stopFollowingChanges(page);
    await page.goto(`/teams/${project.key}?view=${layout}`);
    await linkOf(page, tasks[0]).focus();
    await page.keyboard.press("Control+a");
    await page.getByRole("button", { name: "Labels", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Steel" }).click();
    await page.keyboard.press("Escape");
    await expect(message(page)).toContainText("Changed labels of 3 tasks");
    await mate.api.request(updateTaskRoute, {
      params: { ref: tasks[1].id },
      body: { labelIds: [steel.id, varnished.id] },
    });
    await undoButton(page).click();
    await expect(message(page)).toHaveCount(0);
    expect(
      (await Promise.all(tasks.map(stored))).map(({ labelIds }) =>
        [...labelIds].sort(),
      ),
    ).toEqual([[oak.id], [pine.id, varnished.id].sort(), [ash.id]]);
  });
}

test("Ctrl+Z restores the labels present before a retried change", async ({
  page,
}) => {
  const { api, project, me, mate, newTask, stored } = await team();
  const { id: groupId } = await api.request(createLabelGroupRoute, {
    body: { name: "Material", projectId: project.id },
  });
  const label = (name: string, fields: object = {}) =>
    api.request(createLabelRoute, {
      body: { name, color: "#aa5500", projectId: project.id, ...fields },
    });
  const oak = await label("Oak", { groupId });
  const steel = await label("Steel", { groupId });
  const varnished = await label("Varnished");
  const task = await newTask("Deck", { labelIds: [oak.id] });
  await signIn(page, me.credentials);
  await stopFollowingChanges(page);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).press("l");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Oak" }),
  ).toBeChecked();
  await mate.api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { labelIds: [oak.id, varnished.id] },
  });
  const conflict = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.url().endsWith(`/tasks/${task.identifier}`) &&
      response.status() === 412,
  );
  await page.getByRole("menuitemcheckbox", { name: "Steel" }).click();
  await conflict;
  await page.keyboard.press("Escape");
  await expect(message(page)).toContainText(
    `Changed labels of ${task.identifier}`,
  );
  expect([...(await stored(task)).labelIds].sort()).toEqual(
    [steel.id, varnished.id].sort(),
  );
  await page.keyboard.press("Control+z");
  await expect(message(page)).toHaveCount(0);
  expect([...(await stored(task)).labelIds].sort()).toEqual(
    [oak.id, varnished.id].sort(),
  );
});

test("the selection date field shows Mixed or starts with the shared date", async ({
  page,
}) => {
  const { project, me, newTask } = await team();
  const dueOn = "2027-01-01";
  const first = await newTask("First dock", { dueOn });
  const second = await newTask("Second dock", { dueOn });
  const third = await newTask("Third dock");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const button = page.getByRole("button", { name: "Due date", exact: true });
  const openDate = () => button.click();
  const field = page.getByLabel("Due date", { exact: true });
  await linkOf(page, first).press("x");
  await linkOf(page, second).press("x");
  await openDate();
  await expect(field).toHaveValue(dueOn);
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await linkOf(page, third).press("x");
  await openDate();
  await expect(field).toHaveValue("");
  await expect(field).toHaveAccessibleDescription("Mixed");
});

test("a due date changed on the task page has an Undo button", async ({
  page,
}) => {
  const { me, newTask, stored } = await team();
  const task = await newTask("Check the anchor", { dueOn: "2027-01-01" });
  await signIn(page, me.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Clear due date" }).click();
  await expect(message(page)).toContainText(
    `Changed due date of ${task.identifier}`,
  );
  await undoButton(page).click();
  await expect(message(page)).toHaveCount(0);
  expect((await stored(task)).dueOn).toBe(task.dueOn);
});

test("Ctrl+Z restores the label removed on the task page", async ({ page }) => {
  const { api, project, me, newTask, stored } = await team();
  const label = await api.request(createLabelRoute, {
    body: { name: "Repair", color: "#aa5500", projectId: project.id },
  });
  const task = await newTask("Check the anchor", { labelIds: [label.id] });
  await signIn(page, me.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await property(page, "Labels").click();
  await page.getByRole("menuitemcheckbox", { name: "Repair" }).click();
  await page.keyboard.press("Escape");
  await expect(message(page)).toContainText(
    `Changed labels of ${task.identifier}`,
  );
  await page.keyboard.press("Control+z");
  await expect(message(page)).toHaveCount(0);
  expect((await stored(task)).labelIds).toEqual([label.id]);
});

test("task shortcuts leave a focused sub-task link alone", async ({ page }) => {
  const { api, project, me, newTask, stored } = await team();
  await api.request(createLabelRoute, {
    body: { name: "Repair", color: "#aa5500", projectId: project.id },
  });
  const parent = await newTask("Repair the dock");
  const child = await newTask("Check the anchor", { parentId: parent.id });
  await signIn(page, me.credentials);
  await page.goto(`/tasks/${parent.identifier}`);
  const link = page.getByRole("link", { name: new RegExp(child.identifier) });
  await link.focus();
  for (const key of ["l", "s", "p", "a", "i"]) {
    await page.keyboard.press(key);
    await expect(link).toBeFocused();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
  expect((await stored(parent)).version).toBe(parent.version);
});

test("a task that someone changed in the meantime stays, the message counts it, and the next Ctrl+Z takes the step before", async ({
  page,
}) => {
  const { project, me, newTask, stored, change } = await team();
  const tasks = [
    await newTask("Coil the rope"),
    await newTask("Dry the sails"),
    await newTask("Oil the winch"),
  ];
  const [first, second] = tasks as [Task, Task];
  await signIn(page, me.credentials);
  await stopFollowingChanges(page);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, first).focus();
  await choose(page, "p", "Low");
  await expect(message(page)).toContainText(first.identifier);
  await page.keyboard.press("Control+a");
  await choose(page, "p", "High");
  await expect(message(page)).toContainText("Changed priority of 3 tasks");
  await change(second, { priority: 1 });

  await page.keyboard.press("Control+z");
  await expect(message(page)).toHaveText(
    `Changed priority of 3 tasks. 1 of 3 tasks not changed (${second.identifier}). Someone changed it in the meantime.`,
  );
  await expect(undoButton(page)).toHaveCount(0);
  const priorities = async () =>
    (await Promise.all(tasks.map(stored))).map(({ priority }) => priority);
  expect(await priorities()).toEqual([4, 1, 0]);

  await page.keyboard.press("Control+z");
  await expect.poll(priorities).toEqual([0, 1, 0]);
});

for (const second of ["on that page", "back in the Inbox"] as const)
  test(`Ctrl+Z on a task page takes back a change by key and then, ${second}, the archive before it`, async ({
    page,
  }) => {
    const { me, newTask, stored, change } = await team();
    const kept = await newTask("Coil the rope");
    const archived = await newTask("Dry the sails");
    for (const task of [kept, archived])
      await change(task, { assigneeId: me.user.id });
    const inbox = async () =>
      (await me.api.requestAll(listNotificationsRoute, { query: {} })).length;
    await expect.poll(inbox).toBe(2);
    await signIn(page, me.credentials);
    await page.goto("/inbox");
    await linkOf(page, archived).focus();
    await page.keyboard.press("Backspace");
    await expect(message(page)).toContainText(
      `Notification archived · ${archived.identifier}`,
    );
    await expect.poll(inbox).toBe(1);
    await linkOf(page, kept).click();
    await expect(property(page, "Priority")).toBeVisible();
    await choose(page, "p", "High");
    await expect(message(page)).toContainText(
      `Changed priority of ${kept.identifier}`,
    );

    await page.keyboard.press("Control+z");
    await expect(property(page, "Priority")).toHaveText("No priority");
    await expect(message(page)).toHaveCount(0);
    expect(await inbox()).toBe(1);
    if (second === "back in the Inbox") {
      await page.goBack();
      await expect(linkOf(page, kept)).toBeVisible();
    }
    await page.keyboard.press("Control+z");
    await expect.poll(inbox).toBe(2);
    expect((await stored(kept)).priority).toBe(0);
  });

test("a change that is answered late does not replace the message of a newer one", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const slow = await newTask("Coil the rope");
  const quick = await newTask("Dry the sails");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const held: (() => void)[] = [];
  await page.route(`**/api/v1/tasks/${slow.identifier}`, async (route) => {
    if (route.request().method() === "PATCH")
      await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await linkOf(page, slow).focus();
  await choose(page, "p", "High");
  await expect.poll(() => held.length).toBe(1);
  await linkOf(page, quick).focus();
  await choose(page, "p", "Low");
  await expect(message(page)).toContainText(quick.identifier);
  held[0]?.();
  await expect(
    page.getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();
  await undoButton(page).click();
  await expect(message(page)).toHaveCount(0);
  expect((await stored(quick)).priority).toBe(0);
  expect((await stored(slow)).priority).toBe(2);
});

test("Ctrl+Z while the change is on its way waits for it and then takes it back", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const sent = writesOf(page);
  const held: (() => void)[] = [];
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH" && held.length === 0)
      await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  await linkOf(page, task).focus();
  await choose(page, "p", "High");
  await expect.poll(() => held.length).toBe(1);
  await page.keyboard.press("Control+z");
  expect(sent).toEqual([{ priority: 2 }]);
  held[0]?.();
  await expect.poll(() => sent).toEqual([{ priority: 2 }, { priority: 0 }]);
  await expect
    .poll(async () => (await stored(task)).version)
    .toBe(task.version + 2);
  await expect(property(page, "Priority")).toHaveAccessibleName(
    "Priority: No priority",
  );
  await expect(undoButton(page)).toHaveCount(0);
});

test("when the network fails the message says that the change was not taken back, and Ctrl+Z tries again", async ({
  page,
}) => {
  const { project, me, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await choose(page, "p", "High");
  await expect(undoButton(page)).toBeVisible();
  const path = `**/api/v1/tasks/${task.identifier}`;
  await page.route(path, (route) => route.abort());
  await page.keyboard.press("Control+z");
  await expect(message(page)).toContainText("Not taken back.");
  await page.unroute(path);
  await page.keyboard.press("Control+z");
  await expect.poll(async () => (await stored(task)).priority).toBe(0);
});

test("after someone else signed in in the tab Ctrl+Z changes nothing", async ({
  page,
}) => {
  const { project, me, mate, newTask, stored } = await team();
  const task = await newTask("Coil the rope");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await choose(page, "p", "High");
  await expect(undoButton(page)).toBeVisible();
  await signInElsewhere(page, mate.credentials);
  const startedOver = page.waitForEvent("load");
  await page.keyboard.press("Control+z");
  await startedOver;
  await linkOf(page, task).focus();
  await page.keyboard.press("Control+z");
  await choose(page, "p", "Low");
  await expect
    .poll(() => stored(task))
    .toMatchObject({ priority: 4, version: task.version + 2 });
});

test("taking back an assignee restores the delegate that the change cleared, without a note, and says so when the delegate has left the team", async ({
  page,
}) => {
  const { api, project, me, mate, newTask, stored } = await team();
  const people = { assigneeId: me.user.id, delegateId: mate.user.id };
  const task = await newTask("Coil the rope", people);
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await choose(page, "a", mate.user.displayName);
  await expect(message(page)).toContainText(
    `Changed assignee of ${task.identifier}`,
  );
  expect(await stored(task)).toMatchObject({
    assigneeId: mate.user.id,
    delegateId: null,
  });
  await page.keyboard.press("Control+z");
  await expect(message(page)).toHaveCount(0);
  expect(await stored(task)).toMatchObject(people);
  const { data: timeline } = await api.request(getTaskTimelineRoute, {
    params: { ref: task.id },
  });
  expect(
    timeline.map((item) => item.kind === "change" && item.handoff),
  ).toEqual([null, null, null]);

  await choose(page, "a", mate.user.displayName);
  await expect(undoButton(page)).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { title: "Coil both ropes" },
  });
  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: mate.user.id },
  });
  const now = await stored(task);
  await page.keyboard.press("Control+z");
  await expect(message(page)).toContainText("Not taken back.");
  expect(await stored(task)).toMatchObject({
    assigneeId: now.assigneeId,
    delegateId: now.delegateId,
  });
});

test("the labels menu starts at the first checked label", async ({ page }) => {
  const { api, project, me, newTask } = await team();
  const ids: string[] = [];
  for (const name of ["Aft", "Bow", "Keel"]) {
    const body = { name, color: "#336699", projectId: project.id };
    ids.push((await api.request(createLabelRoute, { body } as never)).id);
  }
  const task = await newTask("Coil the rope", { labelIds: ids.slice(1) });
  await signIn(page, me.credentials);
  const focused = page.locator('[role="menuitemcheckbox"]:focus');
  await page.goto(`/teams/${project.key}`);
  await linkOf(page, task).focus();
  await page.keyboard.press("l");
  await expect(focused).toHaveText("Bow");
  await page.keyboard.press("Space");
  await expect(focused).toHaveAttribute("aria-checked", "false");
  await expect(focused).toHaveText("Bow");
  await page.goto(`/tasks/${task.identifier}`);
  await expect(property(page, "Labels")).toBeVisible();
  await page.keyboard.press("l");
  await expect(focused).toHaveText("Keel");
});
