import AxeBuilder from "@axe-core/playwright";
import {
  archiveTaskRoute,
  createLabelGroupRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  joinTeamRoute,
  listStatusesRoute,
  meRoute,
  restoreTaskRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import {
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import {
  clickAfterSessionEnds,
  installApiSession,
  openSignedIn,
  signIn,
} from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

async function team() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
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
  const stored = (tasks: Task[], reader = api) =>
    Promise.all(
      tasks.map(({ id }) =>
        reader.request(getTaskRoute, { params: { ref: id }, query: {} }),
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
    await openSignedIn(page, me.api);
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
    await page.keyboard.press("Shift+ArrowDown");
    await expectSelected(page, shown.slice(0, 3));
    await page.keyboard.press("Shift+ArrowUp");
    await expectSelected(page, shown.slice(0, 2));
    await page.keyboard.press("x");
    await expectSelected(page, [shown[0]]);
    await linkOf(page, shown[3]).click({ modifiers: ["Shift"] });
    await expect(page).toHaveURL(new RegExp(`view=${layout}$`));
    expect(page.context().pages()).toHaveLength(1);
    expect(await page.evaluate<string>("String(getSelection())")).toBe("");
    await expectSelected(page, shown);
    if (layout === "list") {
      const box = page.getByRole("checkbox", {
        name: `Select ${shown[2]?.identifier}`,
      });
      await box.click({ modifiers: ["Shift"] });
      await expectSelected(page, shown.slice(0, 3));
      await box.click();
      await expect(box).not.toBeChecked();
      await expectSelected(page, shown.slice(0, 2));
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
  test(`a range crosses groups in a ${layout} and uses the rows left after a filter or archive`, async ({
    page,
  }) => {
    const { api, project, me, newTasks } = await team();
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: project.key },
    });
    const statusId = (name: string) =>
      statuses.find((s) => s.name === name)?.id;
    const tasks = [
      ...(await newTasks(2, { statusId: statusId("Todo") })),
      ...(await newTasks(3, { statusId: statusId("Done") })),
    ];
    await page.clock.install();
    const following = changeCheckAnswered(page);
    await installApiSession(page, me.api);
    await openTeam(page, `/teams/${project.key}?view=${layout}`, tasks.length);
    await following;
    if (layout === "list") {
      await page.getByRole("button", { name: "Display options" }).click();
      await page
        .getByRole("menuitemcheckbox", { name: "Show empty groups" })
        .click();
      await page.keyboard.press("Escape");
    }
    await expect(
      page.getByRole("region", { name: "In Progress", exact: true }),
    ).toBeVisible();
    const shown = (
      await links(page).evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("href")),
      )
    ).map((href) =>
      tasks.find(({ identifier }) => href === `/tasks/${identifier}`),
    );
    const first = shown[0];
    const last = shown.at(-1);
    if (!first || !last) throw new Error("Expected task links");
    const shiftClick = (task: Task | undefined) =>
      linkOf(page, task).click({ modifiers: ["Shift"] });
    const filterStatus = async (name: string) => {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.getByRole("menuitem", { name: "Status" }).hover();
      await page.getByRole("menuitemcheckbox", { name }).click();
      await page.keyboard.press("Escape");
    };
    const clearStatus = () =>
      page.getByRole("button", { name: "Remove Status filter" }).click();

    await shiftClick(last);
    await shiftClick(first);
    await expectSelected(page, shown);
    await page.keyboard.press("Escape");
    await expectSelected(page, []);
    await linkOf(page, first).press("x");
    await linkOf(page, last).press("x");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+ArrowUp");
    await expectSelected(page, shown);
    await page.keyboard.press("Shift+ArrowDown");
    await expectSelected(page, [first, ...shown.slice(2)]);

    await filterStatus("Todo");
    await expect(links(page)).toHaveCount(2);
    await expectSelected(page, [first]);
    await shiftClick(shown[1]);
    await expectSelected(page, shown.slice(0, 2));
    await api.request(archiveTaskRoute, {
      params: { ref: shown[1]?.id ?? "" },
    });
    await nextChangeCheck(page);
    await expect(links(page)).toHaveCount(1, { timeout: 20_000 });
    await expectSelected(page, [first]);
    await clearStatus();
    await expect(links(page)).toHaveCount(4);
    await shiftClick(last);
    await expectSelected(page, [first, ...shown.slice(2)]);

    await page.keyboard.press("Escape");
    await shiftClick(first);
    await expectSelected(page, [first]);
    await filterStatus("Done");
    await expect(links(page)).toHaveCount(3);
    await expectSelected(page, []);
    await clearStatus();
    await expect(links(page)).toHaveCount(4);
    await shiftClick(last);
    await expectSelected(page, [last]);
  });

for (const layout of ["list", "board"] as const)
  test(`the selected tasks of a ${layout} change together, at most four at a time, stay selected, and leave when archived`, async ({
    page,
  }) => {
    const { project, me, newTasks, stored } = await team();
    const tasks = await newTasks(6);
    await installApiSession(page, me.api);
    await openTeam(page, `/teams/${project.key}?view=${layout}`, 6);
    const held: (() => void)[] = [];
    let holding = true;
    await page.route("**/api/v1/tasks/*", async (route) => {
      if (holding && route.request().method() === "PATCH")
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
    holding = false;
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

    await linkOf(page, tasks[5]).press("x");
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
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 6);
  const shown = await Promise.all(
    (await links(page).all()).map(async (link) => {
      const href = await link.getAttribute("href");
      const task = tasks.find(
        ({ identifier }) => href === `/tasks/${identifier}`,
      );
      if (!task) throw new Error("Expected a task link");
      return task;
    }),
  );
  const first = shown[0];
  const shiftClick = (task: Task | undefined) =>
    linkOf(page, task).click({ modifiers: ["Shift"] });
  await shiftClick(first);
  await shiftClick(shown.at(-1));
  let refused = shown.slice(0, 4);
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
    params: { ref: shown.at(-1)?.id ?? "" },
    body: { title: "Renamed elsewhere" },
  });
  const choose = async (name: string) => {
    await bar(page).getByRole("button", { name: "Priority" }).click();
    await page.getByRole("menuitem", { name }).click();
  };
  const alert = page.getByRole("alert");
  await choose("High");
  await expect(alert).toHaveText(
    /^4 of 6 tasks not changed\. The harbor master says no\. Could not save the priority change\.\s*Dismiss$/,
  );
  await expectSelected(page, refused);
  expect((await stored(shown)).map(({ priority }) => priority)).toEqual([
    0, 0, 0, 0, 2, 2,
  ]);
  await shiftClick(first);
  await expectSelected(page, refused);

  refused = shown.slice(0, 2);
  await choose("Low");
  await expect(alert).toHaveText(
    /^2 of 4 tasks not changed \((\S+), (\S+)\)\. The harbor master says no\. Could not save the priority change\.\s*Dismiss$/,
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
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 3);
  await following;
  await selectAll(page);
  await expectSelected(page, tasks);
  const params = { ref: tasks[1]?.identifier ?? "" };
  await api.request(archiveTaskRoute, { params });
  await nextChangeCheck(page);
  await expect(links(page)).toHaveCount(2, { timeout: 20_000 });
  await expectSelected(page, [tasks[0], tasks[2]]);
  await api.request(restoreTaskRoute, { params });
  await nextChangeCheck(page);
  await expect(links(page)).toHaveCount(3, { timeout: 20_000 });
  await expectSelected(page, [tasks[0], tasks[2]]);
});

for (const layout of ["list", "board"] as const)
  for (const moved of [false, true])
    test(`when the only selected task is archived elsewhere in a ${layout}, focus ${moved ? "stays on the previous task" : "moves from Clear selection to the next task without scrolling"}`, async ({
      page,
    }) => {
      const { api, project, me, newTasks } = await team();
      const tasks = await newTasks(moved ? 3 : 12);
      if (!moved) await page.setViewportSize({ width: 640, height: 360 });
      await page.clock.install();
      const following = changeCheckAnswered(page);
      await installApiSession(page, me.api);
      const path = `/teams/${project.key}?view=${layout}`;
      await openTeam(page, path, tasks.length);
      await following;
      const [previous, middle, next] = await links(page).evaluateAll((rows) =>
        rows.slice(-3).map((row) => row.getAttribute("data-row")),
      );
      if (!previous || !middle || !next) throw new Error("Expected three rows");
      const row = (id: string) => page.locator(`main a[data-row="${id}"]`);
      await row(middle).press("x");
      const clear = bar(page).getByRole("button", { name: "Clear selection" });
      await clear.focus();
      await expect(clear).toBeFocused();
      if (moved) {
        await row(previous).focus();
        await expect(row(previous)).toBeFocused();
      } else {
        await page.evaluate(() => scrollTo(0, 0));
        if (layout === "board")
          await page.getByRole("region", { name: "Board" }).evaluate((el) => {
            el.scrollLeft = el.scrollWidth;
          });
        await expect(row(next)).not.toBeInViewport();
      }
      const offset = () =>
        page.evaluate(() => ({
          top: scrollY,
          left: document.querySelector("[data-task-rows]")?.scrollLeft,
        }));
      const before = await offset();
      if (!moved && layout === "board") expect(before.left).toBeGreaterThan(0);
      const url = page.url();
      await api.request(archiveTaskRoute, { params: { ref: middle } });
      await nextChangeCheck(page);
      await expect(row(middle)).toHaveCount(0, { timeout: 20_000 });
      await expectSelected(page, []);
      await expect(row(moved ? previous : next)).toBeFocused();
      expect(page.url()).toBe(url);
      expect(await offset()).toEqual(before);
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
  await installApiSession(page, one.me.api);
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
  await linkOf(page, far).press("x");
  await expect(status).toBeEnabled();
});

test("offline the bar says so and nothing is sent", async ({
  page,
  context,
}) => {
  const { project, me, newTasks } = await team();
  const tasks = await newTasks(2);
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  const sent = patchesOf(page);
  await setWorkerOffline(context, true);
  await expect(
    bar(page).getByText("You're offline", { exact: true }),
  ).toBeVisible();
  for (const name of [
    "Status",
    "Priority",
    "Assignee",
    "Labels",
    "Due date",
    "Delegate to…",
    "Archive",
  ])
    await expect(bar(page).getByRole("button", { name })).toBeDisabled();
  for (const key of ["s", "p", "a", "l", "d"]) await page.keyboard.press(key);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectSelected(page, tasks);
  expect(sent).toEqual([]);
  await setWorkerOffline(context, false);
  await expect(
    bar(page).getByRole("button", { name: "Priority" }),
  ).toBeEnabled();
});

for (const width of [1280, 390])
  test(`at ${width} pixels the bar stays in view and covers neither the focused row nor the last one`, async ({
    page,
  }, info) => {
    const { project, me, newTasks } = await team();
    const tasks = await newTasks(20);
    await page.setViewportSize({ width, height: 500 });
    await installApiSession(page, me.api);
    await openTeam(page, `/teams/${project.key}`, 20);
    await links(page).first().focus();
    await page.keyboard.press("x");
    const select = bar(page).getByRole("button", {
      name: "Select all",
      exact: true,
    });
    await expect(select).toBeVisible();
    await select.click();
    await expect(
      bar(page).getByRole("button", { name: "More actions" }),
    ).toHaveCount(0);
    await expect(page.locator("main li[data-selected]")).toHaveCount(
      tasks.length,
    );
    await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
      `${tasks.length} selected`,
    );
    if (width === 1280)
      await page.screenshot({ path: info.outputPath("selection-1280.png") });
    await links(page).first().focus();
    const expectClear = async () => {
      await expect
        .poll(async () => {
          const [row, over] = await boxesOf(
            page.locator("li:has(a[data-row]:focus)"),
            bar(page),
          );
          return row.y + row.height - over.y;
        })
        .toBeLessThanOrEqual(0);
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
  await expect(
    menu.getByRole("option", { selected: true }),
  ).toHaveAccessibleName(name);
  await page.keyboard.press("Enter");
}

test("L marks a label that only some selected tasks have as mixed, adds a label to every one or takes it from all, two quick choices are both kept, and other labels stay", async ({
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
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await page.keyboard.press("l");
  const choice = (name: string) => page.getByRole("menuitemcheckbox", { name });
  for (const name of ["Rust", "Salt"]) {
    await expect(choice(name)).toHaveAttribute("aria-checked", "mixed");
    await expect(choice(name).locator("svg")).toBeVisible();
  }
  await expect(choice("Tar")).toHaveAttribute("aria-checked", "false");
  await expect(choice("Tar").locator("svg")).toHaveCount(0);
  const sent = patchesOf(page);
  await choice("Rust").click();
  await choice("Tar").click();
  await expect(choice("Rust")).toHaveAttribute("aria-checked", "true");
  await expect(choice("Tar")).toHaveAttribute("aria-checked", "true");
  await expect(choice("Salt")).toHaveAttribute("aria-checked", "mixed");
  const labelsOf = async () =>
    (await stored([one, two])).map(({ labelIds }) => [...labelIds].sort());
  await expect
    .poll(labelsOf)
    .toEqual([[rust.id, tar.id, salt.id].sort(), [rust.id, tar.id].sort()]);
  expect(sent.filter((url) => url.endsWith(one.identifier))).toHaveLength(1);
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
  await installApiSession(page, me.api);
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
      (await stored([...near, far], me.api)).map((task) => task.assigneeId),
    )
    .toEqual([mate.user.id, mate.user.id, me.user.id]);
  await expectSelected(page, near);
});

test("the command menu and the bar set and clear the due date of the selected tasks, and without a selection the commands are not offered", async ({
  page,
}) => {
  const { project, me, newTasks, stored } = await team();
  await me.api.request(createProjectRoute, {
    body: {
      key: `T${project.key.slice(1)}`,
      name: "Transit",
      visibility: "private",
    },
  });
  const tasks = await newTasks(2);
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  await page.keyboard.press("Control+k");
  const commands = page.getByRole("dialog", { name: "Command menu" });
  await expect(commands.getByRole("option").first()).toBeVisible();
  await expect(
    commands.getByRole("group", { name: "Selected tasks" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await selectAll(page);
  await page.keyboard.press("ArrowDown");
  await expect(links(page).last()).toBeFocused();
  await page.keyboard.press("Control+k");
  const group = commands.getByRole("group", { name: "Selected tasks" });
  const options = group.getByRole("option");
  const keys = [
    ["Change status…", "S"],
    ["Change priority…", "P"],
    ["Change assignee…", "A"],
    ["Change labels…", "L"],
    ["Change due date…", "Shift+D"],
    ["Change project…", "Shift+P"],
    ["Delegate to…", "D"],
    ["Move to team…", "Ctrl+Shift+M"],
    ["Assign to me", "I"],
    ["Archive", ""],
    ["Copy identifier", "Ctrl+."],
    ["Copy link", "Ctrl+Shift+,"],
  ] as const;
  await expect(options).toHaveCount(keys.length);
  for (const [index, [name, key]] of keys.entries()) {
    await expect(options.nth(index)).toHaveAccessibleName(name);
    await expect(options.nth(index)).toHaveAccessibleDescription(key);
  }
  await page.keyboard.press("Escape");
  await expect(commands).toHaveCount(0);
  await expect(links(page).last()).toBeFocused();

  await runCommand(page, "Change due date…");
  const input = page.getByLabel("Due date", { exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(links(page).last()).toBeFocused();
  await expectSelected(page, tasks);
  await runCommand(page, "Change due date…");
  await expect(input).toBeFocused();
  await input.fill("2027-03-01");
  await page.keyboard.press("Enter");
  await expect(input).toHaveCount(0);
  await expect(links(page).last()).toBeFocused();
  const days = async () => (await stored(tasks)).map(({ dueOn }) => dueOn);
  await expect.poll(days).toEqual(["2027-03-01", "2027-03-01"]);
  await expectSelected(page, tasks);

  await bar(page).getByRole("button", { name: "Due date" }).click();
  await expect(input).toBeFocused();
  await page.getByRole("button", { name: "No due date" }).click();
  await expect.poll(days).toEqual([null, null]);

  await runCommand(page, "Turn off single-key shortcuts");
  await expect(commands).toHaveCount(0);
  await page.keyboard.press("Control+k");
  for (const [name, key] of keys) {
    const option = group.getByRole("option", { name, exact: true });
    await expect(option).toHaveAccessibleDescription(
      key.startsWith("Ctrl+") ? key : "",
    );
  }
});

test("when the command menu opens again before it gave the focus back, a due date field opened from it still returns the focus to the row", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  await newTasks(2);
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Control+k");
  const commands = page.getByRole("dialog", { name: "Command menu" });
  await expect(commands.getByRole("combobox")).toBeFocused();
  const between = await page.evaluate<string>(`(async () => {
    const press = (key, ctrlKey) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }),
      );
    press("Escape", false);
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    const focused = document.activeElement.tagName;
    press("k", true);
    return focused;
  })()`);
  expect(between).toBe("BODY");
  await expect(commands.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("Change due date…");
  await page.keyboard.press("Enter");
  const input = page.getByLabel("Due date", { exact: true });
  await expect(input).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(links(page).last()).toBeFocused();
});

test("Tab and Shift+Tab move between the due date field and both actions and stay in the picker", async ({
  page,
}) => {
  const { project, me, newTasks, stored } = await team();
  const tasks = await newTasks(2, { dueOn: "2027-03-01" });
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await bar(page).getByRole("button", { name: "Due date" }).click();
  const input = page.getByLabel("Due date", { exact: true });
  await expect(input).toBeFocused();
  await input.fill("2027-04-01");
  const set = page.getByText("Set due date", { exact: true });
  const none = page.getByText("No due date", { exact: true });
  const reach = async (key: string, target: typeof set) => {
    const reached = () =>
      target.evaluate((each) => each === each.ownerDocument.activeElement);
    for (let step = 0; step < 5; step += 1) {
      await page.keyboard.press(key);
      if (await reached()) return;
    }
    expect(await reached()).toBe(true);
  };
  await reach("Tab", set);
  await reach("Tab", none);
  await reach("Tab", input);
  await reach("Shift+Tab", none);
  await reach("Shift+Tab", set);
  await reach("Shift+Tab", input);
  await reach("Tab", none);
  await page.keyboard.press("Enter");
  await expect(input).toHaveCount(0);
  await expect(
    bar(page).getByRole("button", { name: "Due date" }),
  ).toBeFocused();
  await expect
    .poll(async () => (await stored(tasks)).map(({ dueOn }) => dueOn))
    .toEqual([null, null]);
  await expectSelected(page, tasks);
});

async function holdPatches(page: Page) {
  const held: (() => void)[] = [];
  let holding = true;
  await stopFollowingChanges(page);
  await page.route("**/api/v1/tasks/*", async (route) => {
    if (holding && route.request().method() === "PATCH")
      await new Promise<void>((resolve) => held.push(resolve));
    await route.fallback();
  });
  const release = () => {
    holding = false;
    for (const each of held.splice(0)) each();
  };
  const hold = () => {
    holding = true;
  };
  return { held, release, hold };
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
  await installApiSession(page, me.api);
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
  await expect
    .poll(async () =>
      (await stored([near, far] as Task[])).map((task) => task.priority),
    )
    .toEqual([2, 4]);
  const [first] = await stored([near, far] as Task[]);
  expect(first?.statusId).not.toBe(near?.statusId);
});

test("a later choice for one task is kept when an earlier change of many has not reached it yet", async ({
  page,
}) => {
  const { project, me, newTasks, stored } = await team();
  const tasks = await newTasks(6);
  await installApiSession(page, me.api);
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
  await expect
    .poll(async () => (await stored(tasks)).map(({ priority }) => priority))
    .toEqual([2, 2, 2, 2, 2, 4]);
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
  const sent = patchesOf(page);
  await clickAfterSessionEnds(page.getByRole("menuitem", { name: "High" }));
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
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 20);
  await links(page).last().focus();
  await page.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
  await page.keyboard.press("x");
  await expect(bar(page)).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      const [row, over] = await boxesOf(
        page.locator("li:has(a[data-row]:focus)"),
        bar(page),
      );
      return (over?.y ?? 0) - (row?.y ?? 0) - (row?.height ?? 0);
    })
    .toBeGreaterThanOrEqual(0);
});

test("Shift+Arrow, Ctrl+A and Select all select across an archived row without selecting it", async ({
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
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const taskIn = (name: string) =>
    newTasks(1, {
      outcomeId: outcome.id,
      statusId: statuses.find((status) => status.name === name)?.id,
    });
  const [[first], [archived], [last]] = await Promise.all([
    taskIn("In Progress"),
    taskIn("Todo"),
    taskIn("Done"),
  ]);
  const params = { ref: archived?.identifier ?? "" };
  await api.request(archiveTaskRoute, { params });
  await installApiSession(page, me.api);
  await openTeam(page, `/project/${outcome.id}?tasksTeam=${project.key}`, 3);
  for (const [index, task] of [first, archived, last].entries())
    await expect(links(page).nth(index)).toHaveAttribute(
      "href",
      `/tasks/${task?.identifier}`,
    );
  await linkOf(page, first).focus();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(linkOf(page, archived)).toBeFocused();
  await page.keyboard.press("Shift+ArrowDown");
  await expect(linkOf(page, last)).toBeFocused();
  await expectSelected(page, [first, last]);
  await page.keyboard.press("Shift+ArrowUp");
  await expect(linkOf(page, archived)).toBeFocused();
  await expectSelected(page, [first]);
  await page.keyboard.press("Control+a");
  await expectSelected(page, [first, last]);
  expect(await page.evaluate<string>("String(getSelection())")).toBe("");
  await page.keyboard.press("Escape");
  await linkOf(page, first).press("x");
  await expectSelected(page, [first]);
  const select = bar(page).getByRole("button", {
    name: "Select all",
    exact: true,
  });
  await expect(select).toBeVisible();
  await select.click();
  await expectSelected(page, [first, last]);
});

test("a task that a project lists twice is selected once", async ({ page }) => {
  const { api, project, me, newTasks } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Harbor ${project.key}`,
      leadTeamId: project.id,
      teamIds: [project.id],
    },
  });
  await newTasks(2, { outcomeId: outcome.id, priority: 2 });
  let again: object = {};
  await page.route(
    (url) =>
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("outcome") === outcome.id &&
      url.searchParams.get("archived") === "false",
    async (route) => {
      if (route.request().url().includes("cursor=second"))
        return route.fulfill({ json: { data: [again], nextCursor: null } });
      const answer = await fetchFromItsOwnAddress(route, page.context());
      const { data } = await answer.json();
      again = { ...data[1], priority: 3 };
      await route.fulfill({ json: { data, nextCursor: "second" } });
    },
  );
  await installApiSession(page, me.api);
  await openTeam(page, `/project/${outcome.id}?tasksTeam=${project.key}`, 3);
  const selected = page.locator("main li[data-selected]");
  const count = bar(page).locator("[aria-live=polite]");
  await links(page).last().focus();
  await page.keyboard.press("x");
  await expect(count).toHaveText("1 selected");
  await expect(selected).toHaveCount(2);
  await page.keyboard.press("Control+a");
  await expect(count).toHaveText("2 selected");
  await expect(selected).toHaveCount(3);
});

test("a quick correction in a label group wins over the choice that still waits, and a label that someone else sets meanwhile stays, also in the same group", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const group = await api.request(createLabelGroupRoute, {
    body: { name: `Hull ${project.key}`, projectId: project.id },
  });
  const label = (name: string, fields: object = {}) =>
    api.request(createLabelRoute, {
      body: { name, color: "#aa5500", projectId: project.id, ...fields },
    });
  const red = await label("Red", { groupId: group.id });
  const blue = await label("Blue", { groupId: group.id });
  const green = await label("Green", { groupId: group.id });
  const salt = await label("Salt");
  const tar = await label("Tar");
  const rust = await label("Rust");
  const tasks = await newTasks(6, { labelIds: [red.id] });
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 6);
  const { held, release, hold } = await holdPatches(page);
  await selectAll(page);
  await page.keyboard.press("l");
  const choice = (name: string) => page.getByRole("menuitemcheckbox", { name });
  await expect(choice("Red")).toBeChecked();
  await choice("Blue").click();
  await expect.poll(() => held.length).toBe(4);
  await expect(choice("Blue")).toBeChecked();
  await expect(choice("Red")).not.toBeChecked();
  await choice("Red").click();
  await expect(choice("Red")).toBeChecked();
  await expect(choice("Blue")).not.toBeChecked();
  release();
  const labelsOf = async () =>
    (await stored(tasks)).map(({ labelIds }) => [...labelIds].sort());
  await expect
    .poll(async () => (await stored(tasks)).map(({ version }) => version))
    .toEqual(tasks.map(({ version }) => version + 2));
  expect(await labelsOf()).toEqual(tasks.map(() => [red.id]));
  await expect(choice("Red")).toBeChecked();

  await api.request(updateTaskRoute, {
    params: { ref: tasks[0]?.id ?? "" },
    body: { labelIds: [red.id, tar.id] },
  });
  await choice("Rust").click();
  await expect
    .poll(labelsOf)
    .toEqual(
      tasks.map((_, index) =>
        [red.id, rust.id, ...(index === 0 ? [tar.id] : [])].sort(),
      ),
    );
  await expect(choice("Rust")).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expectSelected(page, tasks);
  await page.keyboard.press("Escape");
  await expectSelected(page, []);

  for (const rows of [tasks.slice(1, 2), tasks.slice(2, 4)]) {
    const [near] = rows;
    if (rows.length > 1)
      for (const task of rows) await linkOf(page, task).press("x");
    hold();
    await linkOf(page, near).focus();
    await page.keyboard.press("l");
    await choice("Salt").click();
    await expect.poll(() => held.length).toBe(rows.length);
    await choice("Blue").click();
    await expect(choice("Blue")).toBeChecked();
    await api.request(updateTaskRoute, {
      params: { ref: near?.id ?? "" },
      body: { labelIds: [green.id, rust.id] },
    });
    const day = page.getByLabel("Due date", { exact: true });
    if (rows.length > 1) {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expectSelected(page, []);
      await linkOf(page, tasks[5]).click({ modifiers: ["Shift"] });
      await bar(page).getByRole("button", { name: "Due date" }).click();
      await day.fill("2027-04-03");
    }
    release();
    await expect(
      page.getByText("changed since the list loaded"),
    ).toBeAttached();
    await expect
      .poll(async () =>
        (await stored(rows)).map(({ labelIds }) => [...labelIds].sort()),
      )
      .toEqual(
        rows.map((task) =>
          [task === near ? green.id : blue.id, rust.id, salt.id].sort(),
        ),
      );
    if (rows.length > 1) {
      await expect(choice("Blue")).toHaveCount(0);
      await expect(day).toHaveValue("2027-04-03");
    } else await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a change that ends after a task was opened leaves the focus alone on that page", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  const [near] = await newTasks(2);
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 2);
  const { held, release } = await holdPatches(page);
  await selectAll(page);
  await page.keyboard.press("p");
  await page.getByRole("menuitem", { name: "High" }).click();
  await expect.poll(() => held.length).toBe(2);
  await linkOf(page, near).click();
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toContainText("Buoy 1");
  await page.evaluate("document.activeElement.blur()");
  const read = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname.endsWith(`/tasks/${near?.identifier}`),
  );
  release();
  await (await read).finished();
  await expect(
    page.getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();
  await page.evaluate(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
  await expect(page.locator("body")).toBeFocused();
});

test("a second assignee chosen while the first choice gives the task to its delegate is saved", async ({
  page,
}) => {
  const { api, project, me, newTasks, stored } = await team();
  const mate = await newReader(api, project, `Milo ${project.key}`);
  const tasks = await newTasks(1, {
    assigneeId: me.user.id,
    delegateId: mate.user.id,
  });
  await installApiSession(page, me.api);
  await openTeam(page, `/teams/${project.key}`, 1);
  const { held, release } = await holdPatches(page);
  await links(page).first().focus();
  for (const name of [mate.user.displayName, me.user.displayName]) {
    await page.keyboard.press("a");
    await page.getByRole("menuitem", { name }).click();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(links(page).first()).toBeFocused();
    await expect.poll(() => held.length).toBe(1);
  }
  release();
  await expect
    .poll(async () => (await stored(tasks))[0])
    .toMatchObject({
      assigneeId: me.user.id,
      delegateId: null,
      version: (tasks[0]?.version ?? 0) + 2,
    });
  await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const layout of ["list", "board"] as const)
  for (const from of ["bar", "key"] as const)
    test(`when a status chosen with the ${from} empties a filtered ${layout}, the page heading has the focus`, async ({
      page,
    }) => {
      const { api, project, me, newTasks } = await team();
      const [first] = await newTasks(6);
      const { data: statuses } = await api.request(listStatusesRoute, {
        params: { key: project.key },
      });
      await installApiSession(page, me.api);
      await openTeam(
        page,
        `/teams/${project.key}?view=${layout}&status=${first?.statusId}`,
        6,
      );
      await selectAll(page);
      if (from === "key") {
        await page.keyboard.press("p");
        await page.getByRole("menuitem", { name: "High" }).click();
        await page.keyboard.press("p");
        await page.getByRole("menuitem", { name: "Low" }).click();
        await page.keyboard.press("s");
      } else await bar(page).getByRole("button", { name: "Status" }).click();
      const other = statuses.find(({ id }) => id !== first?.statusId);
      await page.getByRole("menuitem", { name: other?.name ?? "" }).click();
      await expect(
        page.getByText("No tasks match these filters"),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 1, name: project.name }),
      ).toBeFocused();
    });

async function twoTeams() {
  const { api, project, me, stored } = await team();
  const other = await me.api.request(createProjectRoute, {
    body: {
      key: `T${project.key.slice(1)}`,
      name: "Harbor",
      visibility: "private",
    },
  });
  const leader = await api.request(meRoute);
  const projectWith = (name: string, shared = false) =>
    me.api.request(createOutcomeRoute, {
      body: { name, leadTeamId: project.id, teamIds: shared ? [other.id] : [] },
    });
  const shared = await projectWith("Shared chart", true);
  const create = async (projectId: Task["projectId"], title: string) =>
    (
      await me.api.request(createTaskRoute, {
        body: { projectId, title, outcomeId: shared.id },
      })
    ).task;
  const first = await create(project.id, "Inspect the quay");
  const second = await create(project.id, "Replace the lamp");
  const third = await create(other.id, "Mark the route");
  return {
    api,
    project,
    shared,
    leader,
    join: () => api.request(joinTeamRoute, { params: { key: other.key } }),
    projectWith,
    first,
    second,
    third,
    stored,
  };
}

test("I assigns the selection across private teams after the workspace owner joins both", async ({
  page,
}) => {
  const { api, project, shared, leader, join, first, second, third, stored } =
    await twoTeams();
  await installApiSession(page, api);
  await openTeam(page, `/project/${shared.id}`, 2);
  await expect(linkOf(page, third)).toHaveCount(0);
  await join();
  await openTeam(page, `/project/${shared.id}`, 3);
  await selectAll(page);
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  const selected = menu.getByRole("group", { name: "Selected tasks" });
  await expect(menu.getByRole("group").first()).toHaveAccessibleName(
    "Selected tasks",
  );
  await expect(
    selected.getByRole("option", { name: "Assign to me" }),
  ).toHaveAccessibleDescription("I");
  await page.keyboard.press("Escape");
  await linkOf(page, first).press("i");
  await expectSelected(page, [first, second, third]);
  const people = async () =>
    (await stored([first, second, third])).map(({ assigneeId }) => assigneeId);
  await expect.poll(people).toEqual([leader.id, leader.id, leader.id]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(people).toEqual([null, null, null]);

  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await runCommand(page, "Assign to me");
  await expect.poll(people).toEqual([leader.id, leader.id, null]);
  const versions = (await stored([first, second])).map(
    ({ version }) => version,
  );
  const writes = patchesOf(page);
  await linkOf(page, first).press("i");
  await expectSelected(page, [first, second]);
  expect(writes).toEqual([]);
  expect((await stored([first, second])).map(({ version }) => version)).toEqual(
    versions,
  );
});

test("Change project offers the shared projects for a selection and opens on a row and on the task page", async ({
  page,
}) => {
  const {
    api,
    project,
    shared,
    projectWith,
    join,
    first,
    second,
    third,
    stored,
  } = await twoTeams();
  await join();
  const sharedTarget = await projectWith("Shared destination", true);
  const singleTarget = await projectWith("One team only");
  await installApiSession(page, api);
  await openTeam(page, `/project/${shared.id}`, 3);
  await selectAll(page);
  const picker = page.getByRole("menu");
  await page.keyboard.press("Shift+p");
  await expect(
    picker.getByRole("menuitem", { name: sharedTarget.name }),
  ).toBeVisible();
  await expect(
    picker.getByRole("menuitem", { name: singleTarget.name }),
  ).toHaveCount(0);
  await expect(
    picker.getByRole("menuitem", { name: "No project" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await runCommand(page, "Change project…");
  await expect(
    picker.getByRole("menuitem", { name: sharedTarget.name }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await bar(page).getByRole("button", { name: "Project", exact: true }).click();
  await picker.getByRole("menuitem", { name: sharedTarget.name }).click();
  const projects = async () =>
    (await stored([first, second, third])).map(({ outcomeId }) => outcomeId);
  await expect
    .poll(projects)
    .toEqual([sharedTarget.id, sharedTarget.id, sharedTarget.id]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(projects).toEqual([shared.id, shared.id, shared.id]);

  await openTeam(page, `/teams/${project.key}`, 2);
  await linkOf(page, first).press("Shift+p");
  await picker.getByRole("menuitem", { name: "No project" }).click();
  await expect.poll(projects).toEqual([null, shared.id, shared.id]);
  await linkOf(page, first).click();
  await expect(page.getByRole("heading", { name: first.title })).toBeVisible();
  await page.keyboard.press("Shift+p");
  await picker.getByRole("menuitem", { name: singleTarget.name }).click();
  await expect.poll(projects).toEqual([singleTarget.id, shared.id, shared.id]);

  const device = await page.context().newCDPSession(page);
  await device.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await openTeam(page, `/teams/${project.key}`, 2);
  await selectAll(page);
  await expect(
    bar(page).getByRole("button", { name: "Project", exact: true }),
  ).toBeHidden();
  await bar(page).getByRole("button", { name: "More actions" }).click();
  await picker.getByRole("menuitem", { name: "Project", exact: true }).click();
  await picker.getByRole("menuitem", { name: "No project" }).click();
  await expect.poll(projects).toEqual([null, null, shared.id]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(projects).toEqual([singleTarget.id, shared.id, shared.id]);
});

test.describe("copying tasks with the keyboard", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] });

  test("copies a row, the Peek task, the task page and a selection in list order", async ({
    page,
  }) => {
    const { api, project, newTasks } = await team();
    const [first, second] = await newTasks(2);
    if (!first || !second) throw new Error("Expected two tasks");
    const { task: japanese } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "桟橋を調べる" },
    });
    await installApiSession(page, api);
    await openTeam(page, `/teams/${project.key}`, 3);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    const copy = async (chord: string, contents: string) => {
      await page.evaluate(() => navigator.clipboard.writeText("ready"));
      await page.keyboard.press(chord);
      await expect.poll(clipboard).toBe(contents);
    };
    const link = (task: Task) =>
      new URL(`/tasks/${task.identifier}`, page.url()).href;
    await linkOf(page, first).focus();
    await page.keyboard.press("Control+k");
    const menu = page.getByRole("dialog", { name: "Command menu" });
    for (const name of ["Copy identifier", "Copy link", "Copy git branch name"])
      await expect(
        menu.getByRole("option", { name, exact: true }),
      ).toBeVisible();
    await page.keyboard.press("Escape");

    await copy("Control+Period", first.identifier);
    await copy("Control+Shift+Comma", link(first));
    await copy(
      "Control+Shift+Period",
      `${first.identifier.toLowerCase()}-buoy`,
    );
    await linkOf(page, japanese).press("Space");
    const peek = page.getByRole("dialog", {
      name: `Peek at ${japanese.identifier}`,
    });
    await expect(peek.getByRole("heading")).toBeFocused();
    await copy("Control+Period", japanese.identifier);
    await copy("Control+Shift+Comma", link(japanese));
    await copy("Control+Shift+Period", japanese.identifier.toLowerCase());
    await expect(peek.getByRole("status")).toHaveText(
      `Copied ${japanese.identifier.toLowerCase()}`,
    );
    await page.keyboard.press("Escape");

    const addresses = (
      await links(page).evaluateAll((rows) =>
        rows.map((row) => (row as HTMLAnchorElement).href),
      )
    ).filter((address) => [link(first), link(second)].includes(address));
    for (const address of addresses.toReversed())
      await linkOf(page, address === link(first) ? first : second).press("x");
    await expectSelected(page, [first, second]);
    await copy(
      "Control+Period",
      addresses.map((address) => address.split("/").at(-1)).join("\n"),
    );
    await copy("Control+Shift+Comma", addresses.join("\n"));
    await expect(
      page.getByRole("status").filter({ hasText: "Copied 2 links" }),
    ).toBeVisible();
    await linkOf(page, first).press("Control+k");
    await expect(
      menu.getByRole("option", { name: "Copy git branch name" }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");

    await linkOf(page, first).click();
    await expect(
      page.getByRole("heading", { name: first.title }),
    ).toBeVisible();
    await copy("Control+Period", first.identifier);
    await copy("Control+Shift+Comma", link(first));
    await copy(
      "Control+Shift+Period",
      `${first.identifier.toLowerCase()}-buoy`,
    );
  });
});
