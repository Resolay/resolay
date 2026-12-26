import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  archiveTaskRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  restoreTaskRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `S${suffix}`, name: `Shoal ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Nora ${suffix}`);
  const newTasks = async (count: number, fields: object = {}) => {
    const tasks: Task[] = [];
    for (let index = 1; index <= count; index += 1) {
      const body = { projectId: project.id, title: `Buoy ${index}`, ...fields };
      tasks.push((await api.request(createTaskRoute, { body })).task);
    }
    return tasks;
  };
  const stored = (tasks: Task[]) =>
    Promise.all(
      tasks.map(({ id }) =>
        api.request(getTaskRoute, { params: { ref: id }, query: {} }),
      ),
    );
  return { api, project, me, newTasks, stored };
}

const links = (page: Page) => page.locator("main a[data-row]");
const linkOf = (page: Page, task: Task | undefined) =>
  page.getByRole("link", { name: task?.identifier ?? "" });
const bar = (page: Page) =>
  page
    .locator("main div")
    .filter({ has: page.getByRole("button", { name: "Clear selection" }) })
    .last();

async function expectSelected(page: Page, tasks: (Task | undefined)[]) {
  await expect(page.locator("main li[data-selected]")).toHaveCount(
    tasks.length,
  );
  for (const task of tasks)
    await expect(linkOf(page, task)).toHaveAccessibleDescription(/^Selected/);
  if (tasks.length === 0) await expect(bar(page)).toHaveCount(0);
  else
    await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
      `${tasks.length} selected`,
    );
}

async function openTeam(page: Page, path: string, count: number) {
  await page.goto(path);
  await expect(links(page)).toHaveCount(count);
}

async function selectAll(page: Page) {
  await links(page).first().focus();
  await page.keyboard.press("Control+a");
}

function patchesOf(page: Page) {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (!["GET", "HEAD"].includes(request.method())) sent.push(request.url());
  });
  return sent;
}

for (const layout of ["list", "board"] as const)
  test(`X, Shift-click, Shift with an arrow, Ctrl+A and Esc select tasks in a ${layout}, and the number follows`, async ({
    page,
  }) => {
    const { project, me, newTasks } = await team();
    const tasks = await newTasks(4);
    await signIn(page, me.credentials);
    const url = `/teams/${project.key}?view=${layout}`;
    await openTeam(page, url, 4);
    const shown: (Task | undefined)[] = [];
    for (const name of await links(page).allTextContents())
      shown.push(tasks.find(({ title }) => name.includes(title)));

    await page.keyboard.press("x");
    await page.keyboard.press("Control+a");
    await expectSelected(page, []);
    await linkOf(page, shown[0]).focus();
    await page.keyboard.press("x");
    await expectSelected(page, [shown[0]]);
    await page.keyboard.press("Shift+ArrowDown");
    await expect(linkOf(page, shown[1])).toBeFocused();
    await expectSelected(page, [shown[0], shown[1]]);
    await page.keyboard.press("x");
    await expectSelected(page, [shown[0]]);
    await linkOf(page, shown[3]).click({ modifiers: ["Shift"] });
    await expect(page).toHaveURL(new RegExp(`view=${layout}$`));
    expect(page.context().pages()).toHaveLength(1);
    expect(await page.evaluate<string>("String(getSelection())")).toBe("");
    await expectSelected(page, [shown[0], shown[3]]);
    if (layout === "list") {
      const box = page.getByRole("checkbox", {
        name: `Select ${shown[2]?.identifier}`,
      });
      await box.click();
      await expect(box).toBeChecked();
      await expectSelected(page, [shown[0], shown[2], shown[3]]);
      await page.keyboard.press("ArrowUp");
      await expect(linkOf(page, shown[1])).toBeFocused();
    }
    const { violations } = await new AxeBuilder({ page })
      .include("main")
      .analyze();
    expect(violations).toEqual([]);

    await page.keyboard.press("Escape");
    await expectSelected(page, []);
    await expect(page.getByText("No tasks selected")).toBeAttached();
    await selectAll(page);
    await expectSelected(page, shown);
    await bar(page).getByRole("button", { name: "Clear selection" }).click();
    await expectSelected(page, []);
    await expect(linkOf(page, shown[0])).toBeFocused();
  });

for (const layout of ["list", "board"] as const)
  test(`the selected tasks of a ${layout} change together, at most four at a time, stay selected, and leave when archived`, async ({
    page,
  }) => {
    const { project, me, newTasks, stored } = await team();
    const tasks = await newTasks(6);
    await signIn(page, me.credentials);
    await openTeam(page, `/teams/${project.key}?view=${layout}`, 6);
    const held: (() => void)[] = [];
    await page.route("**/api/v1/tasks/*", async (route) => {
      if (route.request().method() === "PATCH")
        await new Promise<void>((resolve) => held.push(resolve));
      await route.fallback();
    });
    await selectAll(page);
    await page.keyboard.press("p");
    await page.getByRole("menuitem", { name: "High" }).click();
    await expect.poll(() => held.length).toBe(4);
    held.shift()?.();
    await expect(
      page.getByRole("button", { name: "Priority: High" }),
    ).toHaveCount(1);
    await expect.poll(() => held.length).toBe(4);
    await page.unroute("**/api/v1/tasks/*");
    for (const release of held) release();
    await expect(
      page.getByRole("button", { name: "Priority: High" }),
    ).toHaveCount(6);
    await expectSelected(page, tasks);

    await expect(links(page).first()).toBeFocused();
    await page.keyboard.press("s");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(links(page).first()).toBeFocused();
    await expectSelected(page, tasks);
    await page.keyboard.press("s");
    await expect(
      page.getByRole("menuitem", { name: "Backlog" }),
    ).toHaveAttribute("aria-current", "true");
    await page.getByRole("menuitem", { name: "Todo" }).click();
    await expect(
      page.getByRole("region", { name: "Todo" }).locator("a[data-row]"),
    ).toHaveCount(6);
    await expectSelected(page, tasks);
    const [first] = await stored(tasks);
    for (const task of await stored(tasks))
      expect(task).toMatchObject({ priority: 2, statusId: first?.statusId });
    expect(first?.statusId).not.toBe(tasks[0]?.statusId);

    await linkOf(page, tasks[5]).click({ modifiers: ["Shift"] });
    await bar(page).getByRole("button", { name: "Archive" }).click();
    await expect(links(page)).toHaveCount(1);
    await expectSelected(page, []);
    await expect(linkOf(page, tasks[5])).toBeFocused();
    const archived = (await stored(tasks)).map((task) => !!task.archivedAt);
    expect(archived).toEqual([true, true, true, true, true, false]);
  });

test("after a partial failure only the refused tasks stay selected, one message names up to three of them, and a change of another field does not refuse", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const tasks = await newTasks(6);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 6);
  await selectAll(page);
  let refused = tasks.slice(0, 4);
  await page.route("**/api/v1/tasks/*", (route) =>
    route.request().method() === "PATCH" &&
    refused.some(({ identifier }) => route.request().url().endsWith(identifier))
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
  await page.route("**/api/v1/events?*", (route) => route.abort());
  await api.request(updateTaskRoute, {
    params: { ref: tasks[5]?.id ?? "" },
    body: { title: "Renamed elsewhere" },
  });
  const choose = async (name: string) => {
    await bar(page).getByRole("button", { name: "Priority" }).click();
    await page.getByRole("menuitem", { name }).click();
  };
  const alert = page.getByRole("alert");
  await choose("High");
  await expect(alert).toHaveText(
    "4 of 6 tasks not changed. The harbor master says no.",
  );
  await expectSelected(page, refused);
  expect((await stored(tasks)).map(({ priority }) => priority)).toEqual([
    0, 0, 0, 0, 2, 2,
  ]);

  refused = tasks.slice(0, 2);
  await choose("Low");
  await expect(alert).toHaveText(
    /^2 of 4 tasks not changed \((\S+), (\S+)\)\. The harbor master says no\.$/,
  );
  for (const { identifier } of refused)
    await expect(alert).toContainText(identifier);
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expectSelected(page, refused);

  refused = [];
  await choose("Low");
  await expect(page.getByRole("button", { name: "Priority: Low" })).toHaveCount(
    4,
  );
  await expect(alert).toHaveCount(0);
});

test("a selected task that leaves the view leaves the selection and is not selected when it returns", async ({
  page,
}) => {
  const { api, project, me, newTasks } = await team();
  const tasks = await newTasks(3);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 3);
  await selectAll(page);
  await expectSelected(page, tasks);
  const params = { ref: tasks[1]?.identifier ?? "" };
  await api.request(archiveTaskRoute, { params });
  await expect(links(page)).toHaveCount(2, { timeout: 20_000 });
  await expectSelected(page, [tasks[0], tasks[2]]);
  await api.request(restoreTaskRoute, { params });
  await expect(links(page)).toHaveCount(3, { timeout: 20_000 });
  await expectSelected(page, [tasks[0], tasks[2]]);
});

test("with tasks of two teams the bar offers Priority, and says why Status is not offered", async ({
  page,
}) => {
  const one = await team();
  const other = await one.me.api.request(createProjectRoute, {
    body: {
      key: `T${one.project.key.slice(1)}`,
      name: `Reef ${one.project.key}`,
      visibility: "private",
    },
  });
  const assigneeId = one.me.user.id;
  const [near] = await one.newTasks(1, { assigneeId });
  const { task: far } = await one.me.api.request(createTaskRoute, {
    body: { projectId: other.id, title: "Reef light", assigneeId },
  });
  await signIn(page, one.me.credentials);
  await openTeam(page, "/my-tasks/assigned", 2);
  await selectAll(page);
  await expectSelected(page, [near, far]);
  const status = bar(page).getByRole("button", { name: "Status" });
  await expect(status).toBeDisabled();
  await expect(bar(page)).toContainText(
    "Status and Labels need tasks of one team.",
  );
  await page.keyboard.press("s");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("p");
  await page.getByRole("menuitem", { name: "Urgent" }).click();
  await expect(
    page.getByRole("button", { name: "Priority: Urgent" }),
  ).toHaveCount(2);
  await linkOf(page, far).click({ modifiers: ["Shift"] });
  await expect(status).toBeEnabled();
});

test("offline the bar says so and nothing is sent", async ({
  page,
  context,
}) => {
  const { project, me, newTasks } = await team();
  const tasks = await newTasks(2);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  const sent = patchesOf(page);
  await context.setOffline(true);
  await expect(bar(page)).toContainText("You're offline.");
  for (const name of [
    "Status",
    "Priority",
    "Assignee",
    "Labels",
    "Due date",
    "Archive",
  ])
    await expect(bar(page).getByRole("button", { name })).toBeDisabled();
  for (const key of ["s", "p", "a", "l"]) await page.keyboard.press(key);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectSelected(page, tasks);
  expect(sent).toEqual([]);
  await context.setOffline(false);
  await expect(
    bar(page).getByRole("button", { name: "Priority" }),
  ).toBeEnabled();
});

for (const width of [1280, 390])
  test(`at ${width} pixels the bar stays in view and covers neither the focused row nor the last one`, async ({
    page,
  }) => {
    const { project, me, newTasks } = await team();
    await newTasks(20);
    await page.setViewportSize({ width, height: 500 });
    await signIn(page, me.credentials);
    await openTeam(page, `/teams/${project.key}`, 20);
    await links(page).first().focus();
    await page.keyboard.press("x");
    const expectClear = async () => {
      const row = await page.locator("li:has(a[data-row]:focus)").boundingBox();
      const over = await bar(page).boundingBox();
      expect((row?.y ?? 0) + (row?.height ?? 0)).toBeLessThanOrEqual(
        over?.y ?? 0,
      );
      await expect(bar(page)).toBeInViewport({ ratio: 1 });
    };
    for (let step = 1; step < 20; step += 1) {
      await page.keyboard.press("ArrowDown");
      await expect(links(page).nth(step)).toBeFocused();
      await expectClear();
    }
    await page.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
    await expectClear();
    expect(
      await page.evaluate<boolean>(
        "document.documentElement.scrollWidth > window.innerWidth",
      ),
    ).toBe(false);
  });

async function runCommand(page: Page, name: string) {
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await expect(menu.getByRole("option").first()).toBeVisible();
  await page.keyboard.type(name);
  await expect(menu.getByRole("option", { selected: true })).toHaveText(name);
  await page.keyboard.press("Enter");
}

test("L adds a label to every selected task or takes it from all, two quick choices are both kept, and other labels stay", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const label = (name: string) =>
    api.request(createLabelRoute, {
      body: { name, color: "#aa5500", projectId: project.id },
    });
  const [rust, tar, salt] = await Promise.all(
    ["Rust", "Tar", "Salt"].map(label),
  );
  if (!rust || !tar || !salt) throw new Error("The labels are missing");
  const [one] = await newTasks(1, { labelIds: [rust.id, salt.id] });
  const [two] = await newTasks(1);
  if (!one || !two) throw new Error("The tasks are missing");
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await page.keyboard.press("l");
  const choice = (name: string) => page.getByRole("menuitemcheckbox", { name });
  await expect(choice("Rust")).not.toBeChecked();
  await choice("Rust").click();
  await choice("Tar").click();
  await expect(choice("Rust")).toBeChecked();
  await expect(choice("Tar")).toBeChecked();
  await expect(choice("Salt")).not.toBeChecked();
  const labelsOf = async () =>
    (await stored([one, two])).map(({ labelIds }) => [...labelIds].sort());
  expect(await labelsOf()).toEqual([
    [rust.id, tar.id, salt.id].sort(),
    [rust.id, tar.id].sort(),
  ]);
  await choice("Rust").click();
  await expect(choice("Rust")).not.toBeChecked();
  await expect
    .poll(labelsOf)
    .toEqual([[tar.id, salt.id].sort(), [tar.id].sort()]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expectSelected(page, [one, two]);
});

test("A assigns every selected task, and with two teams offers only people who can be assigned in both", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const mate = await newReader(api, project, `Milo ${project.key}`);
  const other = await me.api.request(createProjectRoute, {
    body: {
      key: `T${project.key.slice(1)}`,
      name: `Reef ${project.key}`,
      visibility: "private",
    },
  });
  const assigneeId = me.user.id;
  const near = await newTasks(2, { assigneeId });
  const { task: far } = await me.api.request(createTaskRoute, {
    body: { projectId: other.id, title: "Reef light", assigneeId },
  });
  await signIn(page, me.credentials);
  await openTeam(page, "/my-tasks/assigned", 3);
  await selectAll(page);
  await page.keyboard.press("a");
  const menu = page.getByRole("menu");
  const person = (name: string) => menu.getByRole("menuitem", { name });
  await expect(person(me.user.displayName)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(person(mate.user.displayName)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await page.keyboard.press("a");
  await person(mate.user.displayName).click();
  await expect
    .poll(async () =>
      (await stored([...near, far])).map((task) => task.assigneeId),
    )
    .toEqual([mate.user.id, mate.user.id, me.user.id]);
  await expectSelected(page, near);
});

test("the command menu and the bar set and clear the due date of the selected tasks, and without a selection the commands are not offered", async ({
  page,
}) => {
  const { project, me, newTasks, stored } = await team();
  const tasks = await newTasks(2);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 2);
  await page.keyboard.press("Control+k");
  const commands = page.getByRole("dialog", { name: "Command menu" });
  await expect(commands.getByRole("option").first()).toBeVisible();
  await expect(
    commands.getByRole("group", { name: "Selected tasks" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await selectAll(page);
  await page.keyboard.press("Control+k");
  await expect(
    commands.getByRole("group", { name: "Selected tasks" }).getByRole("option"),
  ).toHaveText([
    "Change status…",
    "Change priority…",
    "Change assignee…",
    "Change labels…",
    "Change due date…",
    "Archive",
  ]);
  await page.keyboard.press("Escape");

  await runCommand(page, "Change due date…");
  const input = page.getByLabel("Due date", { exact: true });
  await expect(input).toBeFocused();
  await input.fill("2027-03-01");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toHaveCount(0);
  const days = async () => (await stored(tasks)).map(({ dueOn }) => dueOn);
  await expect.poll(days).toEqual(["2027-03-01", "2027-03-01"]);
  await expectSelected(page, tasks);

  await bar(page).getByRole("button", { name: "Due date" }).click();
  await expect(input).toBeFocused();
  await page.getByRole("menuitem", { name: "No due date" }).click();
  await expect.poll(days).toEqual([null, null]);
});

async function holdPatches(page: Page) {
  const held: (() => void)[] = [];
  let holding = true;
  await page.route("**/api/v1/events?*", (route) => route.abort());
  await page.route("**/api/v1/tasks/*", async (route) => {
    if (holding && route.request().method() === "PATCH")
      await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  const release = () => {
    holding = false;
    for (const each of held.splice(0)) each();
  };
  return { held, release };
}

const priorityOf = (page: Page, task: Task | undefined) =>
  page
    .getByRole("listitem")
    .filter({ has: linkOf(page, task) })
    .getByRole("button", { name: /^Priority: / });

async function choosePriority(page: Page, task: Task | undefined, to: string) {
  await priorityOf(page, task).click();
  await page.getByRole("menuitem", { name: to }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}

test("a choice that waits for an earlier one on the same task does not replace what someone else changed in between, and two quick choices of one field both count", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const [near, far] = await newTasks(2);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 2);
  const { held, release } = await holdPatches(page);
  await linkOf(page, near).focus();
  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: "Todo" }).click();
  await expect.poll(() => held.length).toBe(1);
  await api.request(updateTaskRoute, {
    params: { ref: near?.id ?? "" },
    body: { priority: 2 },
  });
  await choosePriority(page, near, "Low");
  await choosePriority(page, far, "High");
  await choosePriority(page, far, "Low");
  release();
  await expect(page.getByRole("alert")).toContainText(
    `${near?.identifier} changed since the list loaded`,
  );
  await expect(priorityOf(page, near)).toHaveAccessibleName("Priority: High");
  await expect(priorityOf(page, far)).toHaveAccessibleName("Priority: Low");
  const [first, second] = await stored([near, far] as Task[]);
  expect([first?.priority, second?.priority]).toEqual([2, 4]);
  expect(first?.statusId).not.toBe(near?.statusId);
});

test("a later choice for one task is kept when an earlier change of many has not reached it yet", async ({
  page,
}) => {
  const { project, me, newTasks, stored } = await team();
  const tasks = await newTasks(6);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 6);
  const { held, release } = await holdPatches(page);
  await selectAll(page);
  await page.keyboard.press("p");
  await page.getByRole("menuitem", { name: "High" }).click();
  await expect.poll(() => held.length).toBe(4);
  await choosePriority(page, tasks[5], "Low");
  release();
  await expect(
    page.getByRole("button", { name: "Priority: High" }),
  ).toHaveCount(5);
  await expect(priorityOf(page, tasks[5])).toHaveAccessibleName(
    "Priority: Low",
  );
  expect((await stored(tasks)).map(({ priority }) => priority)).toEqual([
    2, 2, 2, 2, 2, 4,
  ]);
});

test("when the session ends during a change of many tasks, the ones that wait are not sent and stay selected", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  const tasks = await newTasks(8);
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 8);
  await page.route("**/api/v1/events?*", (route) => route.abort());
  await selectAll(page);
  await page.keyboard.press("p");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.context().clearCookies();
  const sent = patchesOf(page);
  await page.getByRole("menuitem", { name: "High" }).click();
  await expect(
    page.getByRole("dialog", { name: "Sign in again" }),
  ).toBeVisible();
  await expect(page.getByText(/^8 of 8 tasks not changed\. /)).toBeAttached();
  expect(sent).toHaveLength(4);
  await expect(page.locator("main li[data-selected]")).toHaveCount(
    tasks.length,
  );
});

test("at 390 pixels the bar does not cover the last row when the selection starts there", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  await newTasks(20);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, me.credentials);
  await openTeam(page, `/teams/${project.key}`, 20);
  await links(page).last().focus();
  await page.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
  await page.keyboard.press("x");
  await expect(bar(page)).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      const row = await page.locator("li:has(a[data-row]:focus)").boundingBox();
      const over = await bar(page).boundingBox();
      return (over?.y ?? 0) - (row?.y ?? 0) - (row?.height ?? 0);
    })
    .toBeGreaterThanOrEqual(0);
});

test("Ctrl+A on an archived row selects the tasks that can be selected and no text", async ({
  page,
}) => {
  const { api, project, me, newTasks } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Harbor ${project.key}`,
      leadTeamId: project.id,
      teamIds: [project.id],
    },
  });
  const tasks = await newTasks(3, { outcomeId: outcome.id });
  const params = { ref: tasks[0]?.identifier ?? "" };
  await api.request(archiveTaskRoute, { params });
  await signIn(page, me.credentials);
  await openTeam(page, `/project/${outcome.id}?tasksTeam=${project.key}`, 3);
  await linkOf(page, tasks[0]).focus();
  await page.keyboard.press("Control+a");
  await expectSelected(page, tasks.slice(1));
  expect(await page.evaluate<string>("String(getSelection())")).toBe("");
});
