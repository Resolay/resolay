import { randomUUID } from "node:crypto";
import {
  type CreateView,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  createViewRoute,
  deleteLabelRoute,
  deleteStatusRoute,
  deleteViewRoute,
  getViewRoute,
  type Label,
  listOutcomesRoute,
  listStatusesRoute,
  listViewsRoute,
  problemType,
  removeProjectMemberRoute,
  type SavedView,
  setProjectMemberRoute,
  type Task,
  updateOutcomeRoute,
  updateProjectRoute,
  updateTaskRoute,
  updateViewRoute,
} from "@resolay/schema";
import { reflowFaults } from "./acceptance/zoom.ts";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { resizeApp } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, type Reader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import {
  installApiSession,
  openSignedIn,
  openWithoutChanges,
  signIn,
} from "./sign-in.ts";
import {
  type Browser,
  expect,
  fetchFromItsOwnAddress,
  type Page,
  type Route,
  test,
} from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({
  serviceWorkers: "block",
  locale: "en-US",
  permissions: ["clipboard-read", "clipboard-write"],
});

async function typeViewName(page: Page, name: string) {
  await expect(
    page.getByRole("dialog").getByLabel("Name", { exact: true }),
  ).toBeFocused();
  await page.keyboard.type(name);
}

const farEast = "Pacific/Kiritimati";
const farWest = "Pacific/Pago_Pago";
const widths = [1280, 390];

function daysFrom(now: number) {
  return (days = 0) =>
    new Date(now + days * 86_400_000).toLocaleDateString("sv-SE", {
      timeZone: farEast,
    });
}

async function seed() {
  const { api } = await workspace();
  const key = `V${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const ada = await newReader(api, team, `Ada ${key}`);
  const ben = await newReader(api, team, `Ben ${key}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const status = (name: string) => {
    const found = statuses.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  const bug = await api.request(createLabelRoute, {
    body: { name: "Bug", color: "#cc2222", projectId: team.id },
  });
  const task = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: team.id,
          title,
          statusId: status("Todo"),
          ...body,
        },
      })
    ).task;
  const view = (
    owner: Reader,
    name: string,
    body: Partial<CreateView> = {},
  ): Promise<SavedView> =>
    owner.api.request(createViewRoute, {
      body: { teamId: team.id, name, shared: true, ...body },
    });
  return { api, team, key, ada, ben, statuses, status, bug, task, view };
}

const display: CreateView["display"] = {
  layout: "list",
  taskGrouping: "status",
  viewOrdering: "priority",
  fieldPriority: true,
  fieldAssignee: true,
  fieldLabels: true,
  showEmptyGroupsList: false,
  showEmptyGroupsBoard: true,
};

async function newVisitor(api: Reader["api"]) {
  const suffix = uniqueSuffix(8);
  const credentials = {
    email: `visitor-${suffix}@example.test`,
    password: passphrases.reader,
  };
  await joinByInvite(api, {
    ...credentials,
    handle: `visitor-${suffix}`,
    displayName: `Visitor ${suffix}`,
    role: "member",
  });
  return credentials;
}

const main = (page: Page) => page.getByRole("main");
const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const conditions = (page: Page) =>
  page.getByRole("region", { name: "Active filters" });
const goneNote = "Part of this filter no longer exists.";
const taskLink = (page: Page, { identifier }: Task) =>
  main(page).getByRole("link", { name: identifier });
const tab = (page: Page) =>
  main(page).getByRole("link", { name: "Views", exact: true });
const bugs = (label: Label["id"]): CreateView["filter"] => [
  { field: "label", operator: "is", values: [label] },
];

async function openAs(
  browser: Browser,
  reader: Reader,
  path: string,
  options: object = {},
) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    locale: "en-US",
    ...options,
  });
  const page = await context.newPage();
  await openSignedIn(page, reader.api, path);
  return page;
}

async function expectWholeText(page: Page) {
  const faults = await page.evaluate(reflowFaults);
  expect(Object.values(faults).flat()).toEqual([]);
}

for (const width of widths)
  test(`the tab lists shared and personal views by name, and a view opens by keyboard with the days of its own time zone at ${width} px`, async ({
    browser,
  }, testInfo) => {
    const { key, ada, ben, status, bug, task, view } = await seed();
    const dayIn = daysFrom(Date.now());
    const late = await task("Rust on the crane", {
      labelIds: [bug.id],
      dueOn: dayIn(-1),
    });
    const later = await task("Loose bollard", {
      labelIds: [bug.id],
      dueOn: dayIn(1),
    });
    const done = await task("Old rope", {
      labelIds: [bug.id],
      statusId: status("Done"),
      dueOn: dayIn(-3),
    });
    const overdue = await view(ada, "Overdue bugs", {
      viewType: "activeTasks",
      filter: [
        ...bugs(bug.id),
        { field: "due", operator: "is", values: ["overdue"] },
      ],
      display: { ...display, viewOrdering: "dateCreated" },
      timeZone: farEast,
    });
    await view(ada, "Backlog", { viewType: "backlog" });
    await view(ada, "Ada alone", { shared: false });
    await view(ben, "Mine", {
      shared: false,
      filter: [{ field: "assignee", operator: "isNot", values: ["me"] }],
    });
    const viewport = { width, height: 800 };
    const context = await browser.newContext({
      serviceWorkers: "block",
      locale: "en-US",
      viewport,
      timezoneId: farWest,
    });
    const page = await context.newPage();
    await stopFollowingChanges(page);
    await openSignedIn(page, ben.api, `/teams/${key}`);
    await tab(page).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/teams/${key}/views`);
    await expect(tab(page)).toHaveAttribute("aria-current", "page");
    await expect(tab(page)).toBeFocused();
    const shared = page.getByRole("region", { name: "Shared" });
    const personal = page.getByRole("region", { name: "Personal" });
    await expect(shared.getByRole("link")).toHaveText([
      "Backlog",
      "Overdue bugs",
    ]);
    await expect(personal.getByRole("link")).toHaveText(["Mine"]);
    await expect(personal).toContainText("Assignee is not Me");
    const row = shared.getByRole("listitem").nth(1);
    await expect(row).toContainText(
      "Active, Labels is Bug, Due date is Overdue",
    );
    const owner = row.getByText(ada.user.displayName);
    if (width === 1280) await expect(owner).toBeVisible();
    else await expect(owner).toBeHidden();
    await expectWholeText(page);
    await page.screenshot({ path: testInfo.outputPath("list.png") });

    const asked: URL[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v1/tasks") asked.push(url);
    });
    await row.getByRole("link").focus();
    await page.keyboard.press("Enter");
    await expect(heading(page)).toHaveText("Overdue bugs");
    await expect(heading(page)).toBeFocused();
    await expect(page).toHaveURL(`/teams/${key}/views/${overdue.id}`);
    await expect(tab(page)).toHaveAttribute("aria-current", "page");
    await expect(taskLink(page, late)).toBeVisible();
    await expect(taskLink(page, later)).toHaveCount(0);
    await expect(taskLink(page, done)).toHaveCount(0);
    await expect(main(page).getByRole("listitem")).toContainText("overdue");
    await expect(conditions(page)).toContainText(
      "ActiveLabels is Bug×Due date is Overdue×",
    );
    expect(asked.map((url) => url.searchParams.get("view"))).toEqual([
      overdue.id,
    ]);
    expect(asked[0]?.searchParams.get("sort")).toBe("-createdAt");
    await expectWholeText(page);
    await page.screenshot({ path: testInfo.outputPath("view.png") });
    await page.goBack();
    await expect(row.getByRole("link")).toBeFocused();
    await page.context().close();
  });

test("Me in a view is whoever opens it", async ({ browser }) => {
  const { key, ada, ben, task, view } = await seed();
  const adas = await task("Order paint", { assigneeId: ada.user.id });
  const bens = await task("Order sand", { assigneeId: ben.user.id });
  const { id } = await view(ada, "My work", {
    filter: [{ field: "assignee", operator: "is", values: ["me"] }],
  });
  for (const [reader, own, others] of [
    [ada, adas, bens],
    [ben, bens, adas],
  ] as const) {
    const page = await openAs(browser, reader, `/teams/${key}/views/${id}`);
    await expect(conditions(page)).toContainText("Assignee is Me×");
    await expect(taskLink(page, own)).toBeVisible();
    await expect(taskLink(page, others)).toHaveCount(0);
    await page.context().close();
  }
});

for (const layout of ["list", "board"] as const)
  test(`a view as ${layout} keeps the task keys, and a task that stops matching leaves with the focus on the next one, then on the heading`, async ({
    page,
  }) => {
    const { key, ada, bug, status, task, view } = await seed();
    const urgent = await task("Pump", { labelIds: [bug.id], priority: 1 });
    const low = await task("Hose", { labelIds: [bug.id], priority: 4 });
    const { id } = await view(ada, "To do", {
      filter: [
        { field: "status", operator: "is", values: [status("Todo")] },
        { field: "priority", operator: "isNot", values: ["0"] },
      ],
      display: { ...display, layout, taskGrouping: "priority" },
    });
    await openSignedIn(page, ada.api, `/teams/${key}/views/${id}`);
    await expect(
      page.getByRole("region", { name: "Board", exact: true }),
    ).toHaveCount(layout === "board" ? 1 : 0);
    await expect(
      page
        .getByRole("region", { name: "Urgent" })
        .getByRole("link", { name: urgent.identifier }),
    ).toBeVisible();
    await taskLink(page, urgent).focus();
    for (const left of [urgent, low]) {
      await page.keyboard.press("s");
      const menu = page.getByRole("dialog").or(page.getByRole("menu"));
      await expect(menu).toBeVisible();
      await page.keyboard.type("Done");
      await page.keyboard.press("Enter");
      await expect(taskLink(page, left)).toHaveCount(0);
      if (left === urgent) await expect(taskLink(page, low)).toBeFocused();
    }
    await expect(page.getByText("No tasks in this view")).toBeVisible();
    await expect(heading(page)).toBeFocused();
  });

test("a new task starts with the conditions of the open view, a column wins, and a closed draft keeps what was chosen", async ({
  page,
}) => {
  const { key, ada, ben, status, bug, task, view } = await seed();
  await task("Rust on the crane", {
    statusId: status("In Progress"),
    priority: 1,
    assigneeId: ben.user.id,
    labelIds: [bug.id],
  });
  const { id } = await view(ada, "Urgent bugs", {
    filter: [
      { field: "status", operator: "is", values: [status("In Progress")] },
      { field: "priority", operator: "is", values: ["1"] },
      { field: "assignee", operator: "is", values: ["me"] },
      ...bugs(bug.id),
    ],
    display: { ...display, layout: "board", taskGrouping: "assignee" },
  });
  const loose = await view(ada, "Loose", {
    filter: [
      { field: "status", operator: "isNot", values: [status("Done")] },
      { field: "priority", operator: "is", values: ["1", "2"] },
    ],
  });
  await openSignedIn(page, ben.api, `/teams/${key}/views/${loose.id}`);
  await expect(heading(page)).toHaveText("Loose");
  const dialog = page.getByRole("dialog", { name: "New task" });
  const chip = (name: "Status" | "Priority" | "Assignee") =>
    propertyChip(dialog, name);
  const close = async () => {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  };
  const expectStart = async (assignee: Reader) => {
    await expect(chip("Status")).toHaveAccessibleName("Status: In Progress");
    await expect(chip("Priority")).toHaveAccessibleName("Priority: Urgent");
    await expect(chip("Assignee")).toHaveAccessibleName(
      `Assignee: ${assignee.user.displayName}`,
    );
    await expect(dialog.getByRole("button", { name: /Bug/ })).toBeVisible();
  };
  await page.keyboard.press("c");
  await expect(chip("Status")).toHaveAccessibleName(/^Status: Default/);
  await expect(chip("Priority")).toHaveAccessibleName("Priority: No priority");
  await close();

  await page.goto(`/teams/${key}/views/${id}`);
  await expect(heading(page)).toHaveText("Urgent bugs");
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await expectStart(ben);
  await close();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("Create new task");
  await page.keyboard.press("Enter");
  await expectStart(ben);
  await close();

  await page
    .getByRole("button", { name: `New task in ${ada.user.displayName}` })
    .click();
  await expectStart(ada);
  await dialog.getByLabel("Title").fill("Grease the winch");
  await close();
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Title")).toHaveValue("Grease the winch");
  await expectStart(ada);
  await chooseFromChip(chip("Priority"), "High");
  await close();
  await page.keyboard.press("c");
  await expect(chip("Priority")).toHaveAccessibleName("Priority: High");
  await expect(chip("Assignee")).toHaveAccessibleName(
    `Assignee: ${ada.user.displayName}`,
  );
  await close();

  const plus = (name: string) =>
    page.getByRole("button", { name: `New task in ${name}` });
  const isFor = (name: string) =>
    expect(chip("Assignee")).toHaveAccessibleName(`Assignee: ${name}`);
  await plus(ben.user.displayName).click();
  await isFor(ben.user.displayName);
  await dialog.getByLabel("Title").fill("Grease the old winch");
  await close();
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Title")).toHaveValue("Grease the old winch");
  await isFor(ada.user.displayName);
  await chooseFromChip(chip("Assignee"), "Unassigned");
  await close();
  await plus(ada.user.displayName).click();
  await isFor("Unassigned");
  await dialog.getByLabel("Title").fill("Grease the winch");
  await close();
  await page.keyboard.press("c");
  await isFor("Unassigned");
  await chooseFromChip(chip("Priority"), "Urgent");
  await chooseFromChip(chip("Assignee"), ben.user.displayName);
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(
    main(page).getByRole("link", { name: /Grease the winch/ }),
  ).toBeVisible();
});

for (const [viewType, tab, statusName, shownStatus] of [
  ["activeTasks", "active", "Todo", "Status: Todo"],
  ["backlog", "backlog", "Backlog", "Status: Default (Backlog)"],
] as const)
  test(`the header, C on a row and the command menu start a task on ${tab} with ${shownStatus}, in a list and in a view`, async ({
    page,
  }) => {
    const { key, ada, status, task, view } = await seed();
    const row = await task("Coil the rope", {
      priority: 1,
      statusId: status(statusName),
    });
    const { id } = await view(ada, "Urgent", {
      viewType,
      filter: [{ field: "priority", operator: "is", values: ["1"] }],
    });
    await openSignedIn(page, ada.api);
    const dialog = page.getByRole("dialog", { name: "New task" });
    const ways = [
      () => page.getByRole("button", { name: "New task", exact: true }).click(),
      async () => {
        await taskLink(page, row).focus();
        await page.keyboard.press("c");
      },
      async () => {
        await page.keyboard.press("Control+k");
        await page.getByRole("combobox").fill("Create new task");
        await page.keyboard.press("Enter");
      },
    ];
    for (const path of [`${tab}?priority=1`, `views/${id}`]) {
      await page.goto(`/teams/${key}/${path}`);
      await expect(taskLink(page, row)).toBeVisible();
      for (const open of ways) {
        await open();
        await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
          shownStatus,
        );
        await expect(propertyChip(dialog, "Priority")).toHaveAccessibleName(
          "Priority: Urgent",
        );
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
    }
  });

test("Create more starts the next task with the values of the page that shows, not of the one where the draft began", async ({
  page,
}) => {
  const { key, ada } = await seed();
  await openSignedIn(page, ada.api);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const chosen = propertyChip(dialog, "Status");
  await page.goto(`/teams/${key}/active`);
  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  await expect(chosen).toHaveAccessibleName("Status: Todo");
  await dialog.getByLabel("Title").fill("Coil the rope");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await main(page).getByRole("link", { name: "Backlog", exact: true }).click();
  await expect(page).toHaveURL(`/teams/${key}/backlog`);
  await expect(
    page.getByText("No backlog tasks", { exact: true }),
  ).toBeVisible();
  await main(page).getByRole("button", { name: "Board", exact: true }).click();
  await page.getByRole("button", { name: "New task in Backlog" }).click();
  await expect(dialog.getByLabel("Title")).toHaveValue("Coil the rope");
  await expect(chosen).toHaveAccessibleName("Status: Backlog");
  await dialog.getByRole("button", { name: "Create more" }).click();
  await expect(
    dialog.getByRole("status").filter({ hasText: "Created " }),
  ).toBeVisible();
  await expect(chosen).toHaveAccessibleName("Status: Backlog");
  await dialog.getByLabel("Title").fill("Sort the hooks");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog).toHaveCount(0);
  const backlog = page.getByRole("region", { name: "Backlog" });
  for (const title of ["Coil the rope", "Sort the hooks"])
    await expect(
      backlog.getByRole("link", { name: new RegExp(title) }),
    ).toBeVisible();
});

async function beforeMidnight(page: Page, date: string) {
  const midnight = Date.parse(`${date}T00:00:00+14:00`);
  await page.clock.install({ time: midnight - 60_000 });
}

test("an open view with a due date reads its tasks again when the day of its time zone starts, and shows the earlier ones meanwhile", async ({
  browser,
}) => {
  const { key, ada, task, view } = await seed();
  const dayIn = daysFrom(Date.now());
  const old = await task("Old rope", { dueOn: dayIn(-3) });
  const turning = await task("Rust on the crane", {
    dueOn: dayIn(-1),
  });
  const { id } = await view(ada, "Overdue", {
    filter: [{ field: "due", operator: "is", values: ["overdue"] }],
    timeZone: farEast,
  });
  const page = await openAs(browser, ada, "/inbox", { timezoneId: farWest });
  await beforeMidnight(page, dayIn());
  await page.route(/changesOnly=true/, (route) => route.abort());
  const newDay = Promise.withResolvers<void>();
  let isNewDay = false;
  let asked = 0;
  await page.route(/\/api\/v1\/tasks\?.*view=/, async (route) => {
    asked += 1;
    if (isNewDay) {
      await newDay.promise;
      return route.fallback();
    }
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    const data = body.data.filter((each: Task) => each.id !== turning.id);
    await route.fulfill({ response, json: { ...body, data } });
  });
  await page.goto(`/teams/${key}/views/${id}`);
  await expect(taskLink(page, old)).toBeVisible();
  await page.clock.fastForward(10_000);
  await expect(taskLink(page, turning)).toHaveCount(0);
  expect(asked).toBe(1);

  isNewDay = true;
  await page.clock.fastForward(60_000);
  await expect.poll(() => asked).toBe(2);
  await expect(taskLink(page, old)).toBeVisible();
  newDay.resolve();
  await expect(taskLink(page, turning)).toBeVisible();
  await expect(main(page).getByRole("listitem")).toHaveCount(2);
  await page.context().close();
});

test("the tasks of the day before stay, marked as updating, until the new day is read, and a lost connection says so", async ({
  browser,
}) => {
  const { api, key, ada, task, view } = await seed();
  const dayIn = daysFrom(Date.now());
  const leaving = await task("Old rope", { dueOn: dayIn(1) });
  const entering = await task("Rust on the crane", {
    dueOn: dayIn(7),
  });
  const { id } = await view(ada, "Next days", {
    filter: [{ field: "due", operator: "is", values: ["soon"] }],
    timeZone: farEast,
  });
  const page = await openAs(browser, ada, "/inbox", { timezoneId: farWest });
  await beforeMidnight(page, dayIn());
  await page.route(/changesOnly=true/, (route) => route.abort());
  const viewRead = /\/api\/v1\/tasks\?.*view=/;
  let showingDayBefore = true;
  const dayBefore = async (route: Route) => {
    if (!showingDayBefore) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, page.context());
    const body = await response.json();
    const data = body.data
      .filter((each: Task) => each.id === leaving.id)
      .map((each: Task) => ({ ...each, dueOn: dayIn(-1) }));
    await route.fulfill({ response, json: { ...body, data } });
  };
  await page.route(viewRead, dayBefore);
  await page.goto(`/teams/${key}/views/${id}`);
  await expect(taskLink(page, leaving)).toBeVisible();
  await expect(taskLink(page, entering)).toHaveCount(0);

  await api.request(updateTaskRoute, {
    params: { ref: leaving.identifier },
    body: { dueOn: dayIn(-1) },
  });
  showingDayBefore = false;
  const lost = Promise.withResolvers<void>();
  let losingAnswer = true;
  const loseIt = async (route: Route) => {
    if (!losingAnswer) return route.fallback();
    await lost.promise;
    await route.abort("internetdisconnected");
  };
  await page.route(viewRead, loseIt);
  await page.clock.fastForward(60_000);
  await expect(main(page)).toContainText("Updating");
  await expect(taskLink(page, leaving)).toBeVisible();
  lost.resolve();
  const alert = main(page).getByRole("alert");
  await expect(alert).toContainText("The latest tasks could not load.");
  await expect(main(page)).not.toContainText("Updating");
  await expect(taskLink(page, leaving)).toBeVisible();
  losingAnswer = false;
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(taskLink(page, entering)).toBeVisible();
  await expect(taskLink(page, leaving)).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await page.context().close();
});

test("an open team list with a due date filter follows the day", async ({
  browser,
}) => {
  const { key, ada, task } = await seed();
  const dayIn = daysFrom(Date.now());
  const old = await task("Old rope", { dueOn: dayIn(-3) });
  const turning = await task("Rust on the crane", {
    dueOn: dayIn(-1),
  });
  const page = await openAs(browser, ada, "/inbox", { timezoneId: farEast });
  await beforeMidnight(page, dayIn());
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.goto(`/teams/${key}?due=overdue`);
  await expect(taskLink(page, old)).toBeVisible();
  await expect(taskLink(page, turning)).toHaveCount(0);
  await page.clock.fastForward("08:00:00");
  await expect(taskLink(page, turning)).toBeVisible();
  await expect(main(page).getByRole("listitem")).toHaveCount(2);
  await page.context().close();
});

test("a view takes several selected tasks at once, and a card that is dragged to another column", async ({
  page,
}) => {
  const { key, ada, bug, task, view } = await seed();
  const first = await task("Cleat", { labelIds: [bug.id], priority: 1 });
  const second = await task("Fender", { labelIds: [bug.id], priority: 1 });
  const { id } = await view(ada, "Bugs", {
    filter: [
      ...bugs(bug.id),
      { field: "priority", operator: "isNot", values: ["4"] },
    ],
    display: { ...display, layout: "board", taskGrouping: "priority" },
  });
  await openSignedIn(page, ada.api, `/teams/${key}/views/${id}`);
  const column = (name: string) => page.getByRole("region", { name });
  await taskLink(page, first).dragTo(column("High"));
  await expect(
    column("High").getByRole("link", { name: first.identifier }),
  ).toBeVisible();
  for (const each of [first, second]) {
    await taskLink(page, each).focus();
    await page.keyboard.press("x");
  }
  await page.keyboard.press("p");
  await expect(
    page.getByRole("dialog").or(page.getByRole("menu")),
  ).toBeVisible();
  await page.keyboard.type("Low");
  await page.keyboard.press("Enter");
  await expect(page.getByText("No tasks in this view")).toBeVisible();
  await expect(main(page).getByRole("listitem")).toHaveCount(0);
});

for (const [look, viewport] of [
  ["at 390 px", { width: 390, height: 800 }],
  ["at 200% zoom of a 1280x800 window", { width: 640, height: 400 }],
] as const)
  test(`long names stay whole ${look}`, async ({ page }) => {
    const { api, team, key, ada, statuses, view } = await seed();
    const long = await api.request(createLabelRoute, {
      body: {
        name: "W".repeat(50),
        color: "#226644",
        projectId: team.id,
      },
    });
    const { id, name } = await view(ada, "Breakwater".repeat(8), {
      viewType: "backlog",
      filter: [
        {
          field: "status",
          operator: "isNot",
          values: statuses.map((each) => each.id),
        },
        ...bugs(long.id),
      ],
    });
    await page.setViewportSize(viewport);
    await openSignedIn(page, ada.api, `/teams/${key}/views`);
    await expect(page.getByRole("link", { name })).toBeVisible();
    await expect(main(page)).toContainText(`Labels is ${long.name}`);
    await expectWholeText(page);
    for (const action of ["Rename", "Delete…"]) {
      await choose(page, name, action);
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(name);
      expect(
        await dialog.evaluate((at) => at.scrollWidth - at.clientWidth),
      ).toBe(0);
      await expectWholeText(page);
      await page.keyboard.press("Escape");
      await expect(actions(page, name)).toBeFocused();
    }
    await page.goto(`/teams/${key}/views/${id}`);
    await expect(heading(page)).toHaveText(name);
    await expect(conditions(page)).toContainText(`Labels is ${long.name}`);
    await expectWholeText(page);
  });

test("an open view follows changes of other people, and says so when it is deleted", async ({
  page,
}) => {
  const { api, team, key, ada, ben, bug, task, view } = await seed();
  const shown = await task("Anchor", { labelIds: [bug.id] });
  const plain = await task("Buoy");
  const docs = await api.request(createLabelRoute, {
    body: { name: "Docs", color: "#2266cc", projectId: team.id },
  });
  const { id } = await view(ben, "Bugs", { filter: bugs(bug.id) });
  await page.clock.install();
  await openSignedIn(page, ada.api, `/teams/${key}/views/${id}`);
  await expect(taskLink(page, shown)).toBeVisible();
  await expect(taskLink(page, plain)).toHaveCount(0);
  const other = await view(ben, "Not docs", {
    filter: [{ field: "label", operator: "isNot", values: [docs.id] }],
  });
  const change = (ref: string, labelIds: (typeof bug.id)[]) =>
    api.request(updateTaskRoute, { params: { ref }, body: { labelIds } });
  await change(plain.identifier, [bug.id]);
  await change(shown.identifier, []);
  await page.clock.fastForward(5_000);
  await expect(taskLink(page, plain)).toBeVisible();
  await expect(taskLink(page, shown)).toHaveCount(0);

  await page.goto(`/teams/${key}/views/${other.id}`);
  await expect(conditions(page)).toContainText("Labels is not Docs×");
  await api.request(deleteLabelRoute, { params: { id: docs.id } });
  await page.clock.fastForward(5_000);
  await expect(conditions(page)).toContainText("Labels is not Unknown label×");
  await expect(conditions(page)).toContainText(goneNote);

  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.goto(`/teams/${key}/views/${id}`);
  await expect(taskLink(page, plain)).toBeVisible();
  await ben.api.request(updateViewRoute, {
    params: { id },
    body: {
      name: "No label",
      filter: [{ field: "label", operator: "is", values: ["none"] }],
    },
  });
  await page.clock.fastForward(30_000);
  await expect(heading(page)).toHaveText("No label");
  await expect(taskLink(page, shown)).toBeVisible();
  await expect(taskLink(page, plain)).toHaveCount(0);

  await taskLink(page, shown).focus();
  await ben.api.request(deleteViewRoute, { params: { id } });
  await page.clock.fastForward(30_000);
  await expect(page.getByText(notFound)).toBeVisible();
  await expect(main(page).getByRole("listitem")).toHaveCount(0);
  await expect(heading(page)).toBeFocused();
});

test("the list of views and an open command menu follow changes of other people, but not without a connection", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id, name } = await view(ben, `Bugs ${key}`);
  const share = (shared: boolean) =>
    ben.api.request(updateViewRoute, { params: { id }, body: { shared } });
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.clock.install();
  await openSignedIn(page, ada.api, `/teams/${key}/views`);
  const link = main(page).getByRole("link", { name });
  await expect(link).toBeVisible();
  await share(false);
  await page.clock.fastForward(30_000);
  await expect(page.getByText("No views yet.")).toBeVisible();
  await share(true);
  await page.clock.fastForward(30_000);
  await expect(link).toBeVisible();

  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill(name);
  await expect(menu.getByRole("option")).toHaveText([`Go to view: ${name}`]);
  await share(false);
  await page.clock.fastForward(30_000);
  await expect(menu.getByRole("option", { name })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByText("No views yet.")).toBeVisible();

  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/views")) asked.push(request.url());
  });
  await setWorkerOffline(page.context(), true);
  await page.waitForFunction(() => !navigator.onLine);
  await page.clock.runFor(120_000);
  expect(asked).toEqual([]);
  await expect(page.getByText("No views yet.")).toBeVisible();
  await share(true);
  await setWorkerOffline(page.context(), false);
  await expect(link).toBeVisible();
  expect(asked).toHaveLength(1);
});

const notFound = "This view does not exist, or you cannot open it.";

test("an absent view, a personal view of someone else, a view of another team and a broken address get the same text", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const elsewhere = await seed();
  const hidden = await view(ben, "Ben alone", { shared: false });
  const otherTeam = await elsewhere.view(elsewhere.ada, "Elsewhere");
  await elsewhere.api.request(setProjectMemberRoute, {
    params: { key: elsewhere.key, actorId: ada.user.id },
    body: { role: "member" },
  });
  await installApiSession(page, ada.api);
  for (const id of [randomUUID(), hidden.id, otherTeam.id, "nothing"]) {
    await page.goto(`/teams/${key}/views/${id}`);
    await expect(page.getByText(notFound)).toBeVisible();
    await expect(heading(page)).toHaveText(`Harbor ${key}`);
    await expect(main(page)).not.toContainText("Ben alone");
  }
  await main(page)
    .getByRole("link", { name: `Views of Harbor ${key}` })
    .focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No views yet.")).toBeVisible();
  await expect(
    page.getByText(
      "Choose New view to filter or change how the team's tasks are displayed.",
    ),
  ).toBeVisible();
  await page.getByRole("link", { name: "New view" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${key}?newView=true`);
  await expect(button(page, "Filter")).toBeVisible();
  await expect(button(page, "Save view")).toBeVisible();
});

test("someone who has not joined a public team opens its shared views", async ({
  page,
}) => {
  const { api, team, key, ada, bug, task, view } = await seed();
  await api.request(updateProjectRoute, {
    params: { key },
    body: { visibility: "public" },
  });
  const shown = await task("Pier", { labelIds: [bug.id] });
  await view(ada, "Bugs", { filter: bugs(bug.id) });
  await view(ada, "Ada alone", { shared: false });
  await signIn(page, await newVisitor(api));
  await page.goto(`/teams/${team.key}/views`);
  const rows = main(page).getByRole("listitem");
  await expect(rows).toHaveCount(1);
  await rows.getByRole("link", { name: "Bugs" }).focus();
  await page.keyboard.press("Enter");
  await expect(taskLink(page, shown)).toBeVisible();
  await displayBy(page, "Grouping", "Priority");
  const own = main(page).getByRole("group", { name: "Your display" });
  await expect(
    own.getByRole("button", { name: "Reset your display" }),
  ).toBeVisible();
  await expect(
    own.getByRole("button", { name: "Save for everyone" }),
  ).toHaveCount(0);
});

test("a deleted status and label show as unknown, match nothing, and the page says so", async ({
  page,
}) => {
  const { api, key, ada, bug, status, task, view } = await seed();
  const extra = await api.request(createStatusRoute, {
    params: { key },
    body: { name: "Waiting", type: "started", color: "#884422" },
  });
  await task("Net", { statusId: extra.id, labelIds: [bug.id] });
  const gone = await view(ada, "Gone", {
    filter: [
      { field: "status", operator: "is", values: [extra.id] },
      ...bugs(bug.id),
    ],
  });
  await api.request(deleteStatusRoute, {
    params: { id: extra.id },
    query: { moveTo: status("Todo") },
  });
  await api.request(deleteLabelRoute, { params: { id: bug.id } });
  await openSignedIn(page, ada.api, `/teams/${key}/views/${gone.id}`);
  await expect(conditions(page)).toContainText(
    "Status is Unknown status×Labels is Unknown label×",
  );
  await expect(conditions(page)).toContainText(goneNote);
  await expect(page.getByText("No tasks in this view")).toBeVisible();
});

type Json = Record<string, unknown>;

async function answering(
  page: Page,
  path: RegExp,
  change: (answer: Json) => Json,
  headers: Record<string, string> = {},
) {
  let mocking = true;
  await page.route(path, async (route: Route) => {
    if (!mocking) return route.fallback();
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: change((await response.json()) as Json),
      headers: { ...response.headers(), ...headers },
    });
  });
  return () => {
    mocking = false;
  };
}

const oneView = /\/api\/v1\/views\/[^/?]+$/;
const viewTasks = /\/api\/v1\/tasks\?.*view=/;
const condition = { field: "due", operator: "is", values: ["none"] };
const changedView = (change: Json) => (answer: Json) => ({
  ...answer,
  ...change,
});

for (const [what, path, change, headers] of [
  [
    "a field",
    oneView,
    changedView({ filter: [condition, { ...condition, field: "estimate" }] }),
  ],
  [
    "an operator",
    oneView,
    changedView({ filter: [{ ...condition, operator: "before" }] }),
  ],
  [
    "a display key",
    oneView,
    changedView({ display: { ...display, density: "high" } }),
  ],
  ["an answer without a view", viewTasks, changedView({ view: undefined })],
  [
    "an answer of another view",
    viewTasks,
    changedView({ view: { id: randomUUID(), version: 1 } }),
  ],
  [
    "a kept answer",
    viewTasks,
    changedView({}),
    { "resolay-saved-answer": "network" },
  ],
] as const)
  test(`a view shows no task and asks for a reload when it gets ${what} that it does not know`, async ({
    page,
  }) => {
    const { key, ada, task, view } = await seed();
    await task("Lantern");
    const { id } = await view(ada, "Everything");
    await openSignedIn(page, ada.api);
    const stopAnswering = await answering(page, path, change, headers);
    await page.goto(`/teams/${key}/views/${id}`);
    await expect(page.getByText("Reload to use this view.")).toBeVisible();
    await expect(main(page).getByRole("listitem")).toHaveCount(0);
    await expect(main(page)).not.toContainText("Lantern");
    stopAnswering();
    await button(page, "Reload").focus();
    await page.keyboard.press("Enter");
    await expect(
      main(page).getByRole("link", { name: "Lantern" }),
    ).toBeVisible();
  });

test("a view with a filter that the server does not know asks for a reload", async ({
  page,
}) => {
  const { key, ada, view } = await seed();
  const { id } = await view(ada, "Everything");
  await openSignedIn(page, ada.api);
  await page.route(viewTasks, (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/problem+json",
      json: {
        type: problemType("view-filter-unsupported"),
        title: "Unsupported filter",
        status: 422,
      },
    }),
  );
  await page.goto(`/teams/${key}/views/${id}`);
  await expect(page.getByText("Reload to use this view.")).toBeVisible();
});

test("a list with a display that the page does not know asks for a reload, and one with another field names the view", async ({
  page,
}) => {
  const { key, ada, view } = await seed();
  const saved = await view(ada, "Everything");
  await rereading(page);
  await openSignedIn(page, ada.api);
  const list = /\/api\/v1\/views\?/;
  let change: Json = { display: { layout: "timeline" } };
  await page.route(list, (route) =>
    route.fulfill({
      json: { data: [{ ...saved, ...change }], nextCursor: null },
    }),
  );
  await page.goto(`/teams/${key}/views`);
  await expect(page.getByText("Reload to see these views.")).toBeVisible();
  page.once("framenavigated", () => {
    change = { filter: [{ ...condition, field: "estimate" }] };
  });
  const reread = page.waitForResponse(list);
  await page.clock.fastForward(31_000);
  expect(await (await reread).json()).toMatchObject({
    data: [{ display: { layout: "timeline" } }],
  });
  await button(page, "Reload").click();
  await expect(main(page).getByRole("listitem")).toHaveText(
    /^EverythingReload to use this view\./,
  );
});

test("a failed load and a lost connection show an error with Try again", async ({
  page,
}) => {
  const { key, ada, task, view } = await seed();
  await task("Winch");
  const { id } = await view(ada, "Everything");
  await openSignedIn(page, ada.api);
  await stopFollowingChanges(page);
  const again = page.getByRole("button", { name: "Try again" });
  for (const [path, address, shown] of [
    [viewTasks, `/teams/${key}/views/${id}`, "Winch"],
    [oneView, `/teams/${key}/views/${id}`, "Winch"],
    [/\/api\/v1\/views\?/, `/teams/${key}/views`, "Everything"],
  ] as const) {
    for (const offline of [false, true]) {
      let failing = true;
      await page.route(path, async (route) => {
        if (!failing) return route.fallback();
        if (!offline)
          return route.fulfill({ status: 400, body: "Unavailable" });
        await page.evaluate(() => {
          Object.defineProperty(navigator, "onLine", {
            configurable: true,
            value: false,
          });
        });
        await route.abort("internetdisconnected");
      });
      await page.goto(address);
      const message = offline
        ? "Not available offline"
        : "Something went wrong";
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      failing = false;
      if (offline)
        await page.evaluate(() => Reflect.deleteProperty(navigator, "onLine"));
      await again.focus();
      await page.keyboard.press("Enter");
      await expect(main(page).getByRole("link", { name: shown })).toBeVisible();
    }
  }
});

test("more than one page of views and of tasks loads whole, also when the view changes between two pages", async ({
  page,
}) => {
  const { key, ada, bug, task, view } = await seed();
  const names = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"];
  const views = [];
  for (const name of names)
    views.push(await view(ada, name, { filter: bugs(bug.id) }));
  const tasks = [];
  for (const name of names)
    tasks.push(await task(`Bolt ${name}`, { labelIds: [bug.id] }));
  const id = views[0]?.id ?? "";
  await openWithoutChanges(page, ada.api);
  let pages = 0;
  const paged = (url: URL) =>
    url.searchParams.get("limit") === "200" &&
    ((url.pathname === listViewsRoute.path &&
      url.searchParams.get("team") === key) ||
      (viewTasks.test(url.href) && url.searchParams.get("view") === id));
  await page.route(paged, async (route) => {
    const url = route.request().url();
    if (viewTasks.test(url)) pages += 1;
    if (viewTasks.test(url) && pages === 2)
      await ada.api.request(updateViewRoute, {
        params: { id: id as SavedView["id"] },
        body: { name: "Alpha again" },
      });
    await route.fallback({ url: url.replace("limit=200", "limit=2") });
  });
  await page.goto(`/teams/${key}/views`);
  await expect(main(page).getByRole("listitem")).toHaveCount(names.length);
  await page.getByRole("link", { name: "Alpha" }).focus();
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Alpha again");
  for (const each of tasks) await expect(taskLink(page, each)).toBeVisible();
  expect(pages).toBeGreaterThan(3);
});

test("the command menu opens a view of a joined team, with the focus on its heading", async ({
  page,
}) => {
  const { ada, view } = await seed();
  const { name } = await view(ada, `Night shift ${randomUUID()}`);
  await openSignedIn(page, ada.api);
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill(name);
  await expect(menu.getByRole("option")).toHaveText([`Go to view: ${name}`]);
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText(name);
  await expect(heading(page)).toBeFocused();
});

const actions = (page: Page, name: string) =>
  main(page).getByRole("button", { name: `${name} actions` });
const listed = (page: Page, section: string) =>
  page.getByRole("region", { name: section }).getByRole("link");

async function choose(page: Page, name: string, action: string) {
  await actions(page, name).focus();
  await page.keyboard.press("Enter");
  const items = page.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  const at = (await items.allTextContents()).indexOf(action);
  expect(at).toBeGreaterThanOrEqual(0);
  for (let next = 1; next <= at; next += 1) {
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(next)).toBeFocused();
  }
  await page.keyboard.press("Enter");
}

for (const width of widths)
  test(`a filtered board is saved, opened by a second person elsewhere, renamed, made personal, shared and deleted by keyboard at ${width} px`, async ({
    browser,
  }, testInfo) => {
    const { key, ada, ben, bug, status, task } = await seed();
    const dayIn = daysFrom(Date.now());
    const shown = await task("Rust on the crane", {
      labelIds: [bug.id],
      assigneeId: ben.user.id,
      dueOn: dayIn(-1),
    });
    const adas = await task("Loose bollard", {
      labelIds: [bug.id],
      assigneeId: ada.user.id,
      dueOn: dayIn(-1),
    });
    const viewport = { width, height: 800 };
    const page = await openAs(
      browser,
      ada,
      `/teams/${key}/active?view=board&label=${bug.id}&assignee=me&due=overdue&status=!${status("Done")}`,
      { viewport, timezoneId: farEast },
    );
    await taskLink(page, adas).focus();
    const saves: Json[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().endsWith("/api/v1/views")
      )
        saves.push(request.postDataJSON() as Json);
    });
    await page.keyboard.press("Alt+KeyV");
    const dialog = page.getByRole("dialog", { name: "Save view" });
    await expect(dialog.getByLabel("Name")).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("save.png") });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(taskLink(page, adas)).toBeFocused();
    await page.keyboard.press("Alt+KeyV");
    await typeViewName(page, "Late");
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("combobox")).toBeFocused();
    await page.keyboard.type("Everyone");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(heading(page)).toHaveText("Late");
    await expect(heading(page)).toBeFocused();
    await expect(dialog).toHaveCount(0);
    await expect(taskLink(page, adas)).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Board", exact: true }),
    ).toHaveCount(width === 1280 ? 1 : 0);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      name: "Late",
      shared: true,
      viewType: "activeTasks",
      timeZone: farEast,
      display: { layout: "board" },
      filter: [
        { field: "status", operator: "isNot", values: [status("Done")] },
        { field: "assignee", operator: "is", values: ["me"] },
        { field: "label", operator: "is", values: [bug.id] },
        { field: "due", operator: "is", values: ["overdue"] },
      ],
    });
    const address = page.url();
    const other = await openAs(browser, ben, address, {
      viewport,
      timezoneId: farWest,
    });
    await expect(taskLink(other, shown)).toBeVisible();
    await expect(taskLink(other, adas)).toHaveCount(0);

    await page.goto(`/teams/${key}/views`);
    await choose(page, "Late", "Rename");
    const name = page.getByRole("dialog").getByLabel("Name");
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("Late");
    await name.fill("Overdue bugs");
    await page.keyboard.press("Enter");
    await expect(listed(page, "Shared")).toHaveText(["Overdue bugs"]);
    await expect(actions(page, "Overdue bugs")).toBeFocused();
    await choose(page, "Overdue bugs", "Make personal");
    await expect(listed(page, "Personal")).toHaveText(["Overdue bugs"]);
    await expect(actions(page, "Overdue bugs")).toBeFocused();
    await choose(page, "Overdue bugs", "Share with the team");
    await expect(listed(page, "Shared")).toHaveText(["Overdue bugs"]);
    await expect(actions(page, "Overdue bugs")).toBeFocused();
    await choose(page, "Overdue bugs", "Copy link");
    await expect(page.getByText("Link copied")).toBeVisible();
    expect(await page.evaluate("navigator.clipboard.readText()")).toBe(address);
    await page.screenshot({ path: testInfo.outputPath("row.png") });
    await choose(page, "Overdue bugs", "Delete…");
    const asks = page.getByRole("dialog", { name: "Delete Overdue bugs?" });
    await expect(asks).toContainText(
      "The view goes away for everyone. Its tasks stay.",
    );
    await expect(asks.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("delete.png") });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByText("No views yet.")).toBeVisible();
    await expect(heading(page)).toBeFocused();
    await page.context().close();
    await other.context().close();
  });

test("the menu of a view offers what a member, a team admin, its owner and someone who has not joined may do", async ({
  browser,
}) => {
  const { api, key, ada, ben, team, view } = await seed();
  await api.request(updateProjectRoute, {
    params: { key },
    body: { visibility: "public" },
  });
  const cleo = await newReader(api, team, `Cleo ${key}`);
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: cleo.user.id },
    body: { role: "admin" },
  });
  const visitor = await newVisitor(api);
  await view(ada, "Shared by Ada");
  const everything = ["Rename", "Make personal", "Copy link", "Delete…"];
  const at = `/teams/${key}/views`;
  const offered = async (page: Page, name: string) => {
    await actions(page, name).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem").first()).toBeFocused();
    const items = await page.getByRole("menuitem").allTextContents();
    await page.keyboard.press("Escape");
    await expect(actions(page, name)).toBeFocused();
    return items;
  };

  const owner = await openAs(browser, ada, at);
  expect(await offered(owner, "Shared by Ada")).toEqual(everything);
  await owner.context().close();

  const member = await openAs(browser, ben, at);
  expect(await offered(member, "Shared by Ada")).toEqual([
    "Rename",
    "Copy link",
  ]);
  await choose(member, "Shared by Ada", "Rename");
  await member.getByRole("dialog").getByLabel("Name").fill("Renamed by Ben");
  await member.keyboard.press("Enter");
  await expect(listed(member, "Shared")).toHaveText(["Renamed by Ben"]);
  await expect(main(member).getByRole("listitem")).toContainText(
    ben.user.displayName,
  );
  await member.context().close();

  const outside = await browser.newContext({ serviceWorkers: "block" });
  const page = await outside.newPage();
  await signIn(page, visitor);
  await page.goto(at);
  expect(await offered(page, "Renamed by Ben")).toEqual(["Copy link"]);
  await page.goto(`/teams/${key}?priority=1`);
  await main(page).getByRole("button", { name: "Save view" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Save view" });
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await page.keyboard.type("Urgent");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Urgent");
  await tab(page).focus();
  await page.keyboard.press("Enter");
  await expect(listed(page, "Personal")).toHaveText(["Urgent"]);
  expect(await offered(page, "Urgent")).toEqual([
    "Rename",
    "Copy link",
    "Delete…",
  ]);
  await choose(page, "Urgent", "Delete…");
  await expect(page.getByRole("dialog")).toContainText("Its tasks stay.");
  await expect(page.getByRole("dialog")).not.toContainText("everyone");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(listed(page, "Personal")).toHaveCount(0);
  await expect(listed(page, "Shared")).toHaveText(["Renamed by Ben"]);
  await outside.close();

  const admin = await openAs(browser, cleo, at);
  expect(await offered(admin, "Renamed by Ben")).toEqual([
    "Rename",
    "Copy link",
    "Delete…",
  ]);
  await choose(admin, "Renamed by Ben", "Delete…");
  await admin.keyboard.press("Tab");
  await admin.keyboard.press("Enter");
  await expect(admin.getByText("No views yet.")).toBeVisible();
  await admin.context().close();
});

test("a change of a view that someone else changed or deleted is refused, and the list shows the present view", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "First");
  await page.clock.install();
  await openSignedIn(page, ada.api);
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.goto(`/teams/${key}/views`);
  const rename = (name: string) =>
    ben.api.request(updateViewRoute, { params: { id }, body: { name } });
  await choose(page, "First", "Rename");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Mine");
  await rename("Second");
  await page.clock.fastForward(30_000);
  await expect(page.locator("main").getByText("Second")).toBeVisible();
  await expect(dialog).toHaveAccessibleName("Rename First");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(
    "“First” changed in the meantime, so your change was not saved. The list now shows the view as it is.",
  );
  await expect(dialog).toHaveAccessibleName("Rename Second");
  await expect(dialog.getByLabel("Name")).toHaveValue("Mine");
  await page.keyboard.press("Enter");
  await expect(listed(page, "Shared")).toHaveText(["Mine"]);

  await rename("Third");
  await choose(page, "Mine", "Make personal");
  await expect(main(page).getByRole("alert")).toContainText(
    "“Mine” changed in the meantime, so your change was not saved.",
  );
  await expect(listed(page, "Shared")).toHaveText(["Third"]);
  await expect(actions(page, "Third")).toBeFocused();

  await choose(page, "Third", "Rename");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await ada.api.request(deleteViewRoute, { params: { id } });
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert")).toHaveText(notFound);
  await expect(page.getByText("No views yet.")).toBeVisible();
  await expect(heading(page)).toBeFocused();
});

test("a failed save keeps the name and says why, and sending again makes one view", async ({
  page,
}) => {
  const { key, ada } = await seed();
  await openWithoutChanges(page, ada.api);
  const names = async () => {
    const { data } = await ada.api.request(listViewsRoute, {
      query: { team: key },
    });
    return data.map(({ name }) => name).toSorted();
  };
  const views = /\/api\/v1\/views$/;
  const dialog = page.getByRole("dialog", { name: "Save view" });
  for (const [name, second] of [
    ["Kept", "Kept"],
    ["Lost", "Changed"],
  ] as const) {
    await page.goto(`/teams/${key}?priority=1`);
    await page.route(
      views,
      async (route) => {
        await route.fetch();
        await route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          json: { type: "about:blank", title: "Try later", status: 500 },
        });
      },
      { times: 1 },
    );
    await main(page).getByRole("button", { name: "Save view" }).focus();
    await page.keyboard.press("Alt+KeyV");
    await typeViewName(page, name);
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Try later");
    await expect(dialog.getByLabel("Name")).toHaveValue(name);
    await expect(dialog.getByLabel("Name")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(
      main(page).getByRole("button", { name: "Save view" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await typeViewName(page, second);
    await page.keyboard.press("Enter");
    if (name === second) await expect(heading(page)).toHaveText(name);
    else
      await expect(dialog.getByRole("alert")).toHaveText(
        "This view was saved the first time. You find it under Views.",
      );
  }
  expect(await names()).toEqual(["Kept", "Lost"]);
  await page.keyboard.press("Escape");
  await expect(
    main(page).getByRole("button", { name: "Save view" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await typeViewName(page, "Changed");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Changed");
  expect(await names()).toEqual(["Changed", "Kept", "Lost"]);
});

const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );

async function holding(page: Page, method: string) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(/\/api\/v1\/views(\/[^/?]+)?$/, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    arrived.resolve();
    await release.promise;
    await route.continue();
  });
  return { arrived: arrived.promise, release: release.resolve };
}

test("a pending view dialog prevents resubmission and closing, and a rename keeps later typing", async ({
  page,
}) => {
  const { key, ada } = await seed();
  await openWithoutChanges(page, ada.api, `/teams/${key}?priority=1`);
  const dialog = page.getByRole("dialog");
  const waits = async (held: Awaited<ReturnType<typeof holding>>) => {
    await held.arrived;
    await expect(
      dialog.getByRole("button", { name: "Saving…" }),
    ).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  };
  const saves = await holding(page, "POST");
  await main(page).getByRole("button", { name: "Save view" }).focus();
  await page.keyboard.press("Enter");
  await typeViewName(page, "First");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await waits(saves);
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Revised");
  await expect(dialog.getByLabel("Name")).toHaveValue("First");
  await expect(dialog.getByRole("combobox")).toBeDisabled();
  saves.release();
  await expect(heading(page)).toHaveText("First");

  await page.goto(`/teams/${key}/views`);
  const renames = await holding(page, "PATCH");
  await choose(page, "First", "Rename");
  await dialog.getByLabel("Name").fill("Second");
  await page.keyboard.press("Enter");
  await waits(renames);
  await page.keyboard.type("Revised");
  await expect(dialog.getByLabel("Name")).toHaveValue("SecondRevised");
  renames.release();
  await expect(dialog.getByRole("button", { name: "Rename" })).toBeEnabled();
  await expect(dialog.getByLabel("Name")).toHaveValue("SecondRevised");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(listed(page, "Personal")).toHaveText(["Second"]);

  const deletes = await holding(page, "DELETE");
  await choose(page, "Second", "Delete…");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await waits(deletes);
  deletes.release();
  await expect(page.getByText("No views yet.")).toBeVisible();
});

test("a view that someone else changed after the question is not deleted, and the question shows the present view", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "First");
  await openSignedIn(page, ada.api);
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.goto(`/teams/${key}/views`);
  await choose(page, "First", "Delete…");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("Delete First?");
  await ben.api.request(updateViewRoute, {
    params: { id },
    body: { name: "Second" },
  });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(
    "“First” changed in the meantime, so nothing was deleted. This dialog now shows the view as it is.",
  );
  await expect(dialog).toHaveAccessibleName("Delete Second?");
  await expect(dialog).toBeFocused();
  await dialog.getByRole("button", { name: "Delete" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No views yet.")).toBeVisible();
});

test("the answer to a save opens nothing once the person has left the list", async ({
  page,
}) => {
  const { key, ada } = await seed();
  await openSignedIn(page, ada.api, `/teams/${key}?priority=1`);
  await main(page)
    .getByRole("button", { name: "Clear filters" })
    .first()
    .click();
  await expect(page).toHaveURL(`/teams/${key}`);
  await page.goBack();
  const saves = await holding(page, "POST");
  await main(page).getByRole("button", { name: "Save view" }).click();
  await typeViewName(page, "Late");
  await page.keyboard.press("Enter");
  await saves.arrived;
  await page.goForward();
  await expect(page).toHaveURL(`/teams/${key}`);
  const visited: string[] = [];
  page.on("framenavigated", (frame) => visited.push(frame.url()));
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const answer = page.waitForResponse(
    (response) => response.request().method() === "POST",
  );
  saves.release();
  await (await answer).finished();
  await tab(page).click();
  await expect(listed(page, "Personal")).toHaveText(["Late"]);
  expect(visited.map((url) => new URL(url).pathname)).toEqual([
    `/teams/${key}/views`,
  ]);
});

test("a late refusal of one view leaves the open question about another as it is", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Alpha");
  await view(ada, "Bravo");
  await openSignedIn(page, ada.api);
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.goto(`/teams/${key}/views`);
  const shares = await holding(page, "PATCH");
  await choose(page, "Alpha", "Make personal");
  await shares.arrived;
  await ben.api.request(updateViewRoute, {
    params: { id },
    body: { name: "Alpha again" },
  });
  await choose(page, "Bravo", "Delete…");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toHaveAccessibleName("Delete Bravo?");
  shares.release();
  await expect(page.locator("main").getByText("Alpha again")).toBeVisible();
  await expect(dialog).toHaveAccessibleName("Delete Bravo?");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a label that is deleted while the dialog is open is named after the refused save", async ({
  page,
}) => {
  const { api, key, ada, bug } = await seed();
  await openWithoutChanges(page, ada.api, `/teams/${key}?label=${bug.id}`);
  await expect(main(page)).toContainText("Bug");
  await main(page).getByRole("button", { name: "Save view" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Save view" });
  await typeViewName(page, "Bugs");
  await api.request(deleteLabelRoute, { params: { id: bug.id } });
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(
    "Part of this filter no longer exists. Remove it first: Unknown label.",
  );
  await expect(dialog.getByLabel("Name")).toHaveValue("Bugs");
});

test("the focus goes to the heading when the row of an open menu leaves, and back to the task after a canceled command", async ({
  page,
}) => {
  const { key, ada, ben, task, view } = await seed();
  const { id } = await view(ben, "Bugs");
  const urgent = await task("Pump", { priority: 1 });
  await page.clock.install();
  await openSignedIn(page, ada.api, `/teams/${key}/views`);
  await actions(page, "Bugs").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await ben.api.request(updateViewRoute, {
    params: { id },
    body: { shared: false },
  });
  await page.clock.fastForward(30_000);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(heading(page)).toBeFocused();

  await page.goto(`/teams/${key}?priority=1`);
  await taskLink(page, urgent).focus();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("Save view");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(taskLink(page, urgent)).toBeFocused();
});

test("a filter with a deleted label is not saved until the label is out of it, and the dialog names it", async ({
  page,
}) => {
  const { api, key, ada, bug } = await seed();
  await api.request(deleteLabelRoute, { params: { id: bug.id } });
  await openWithoutChanges(
    page,
    ada.api,
    `/teams/${key}?priority=1&label=none,${bug.id}`,
  );
  await expect(main(page)).toContainText("No label, Unknown label");
  const dialog = page.getByRole("dialog", { name: "Save view" });
  const save = dialog.getByRole("button", { name: "Save view" });
  await page.keyboard.press("Alt+KeyV");
  await expect(dialog.getByRole("alert")).toHaveText(
    "Part of this filter no longer exists. Remove it first: Unknown label.",
  );
  await expect(save).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(button(page, "Filter")).toBeFocused();
  await main(page)
    .getByRole("button", { name: "Remove Labels filter" })
    .focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Alt+KeyV");
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(save).toBeEnabled();
  await page.keyboard.type("Urgent");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Urgent");
});

test("a display-only team list can be saved and published with the keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { key, ada, ben, task } = await seed();
  const pump = await task("Pump");
  await openSignedIn(page, ada.api, `/teams/${key}/active`);
  await expect(taskLink(page, pump)).toBeVisible();
  await expect(button(page, "Save view")).toHaveCount(0);
  await button(page, "Display options").focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu");
  await expect(
    menu.getByRole("menuitem", { name: "Reset to default" }),
  ).toBeInViewport({ ratio: 1 });
  const assignee = menu
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Assignee" });
  await assignee.focus();
  await page.keyboard.press("Enter");
  await expect(assignee).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(button(page, "Save view")).toBeVisible();
  await page.keyboard.press("Alt+KeyV");
  const dialog = page.getByRole("dialog", { name: "Save view" });
  await dialog.getByLabel("Who can see it").selectOption("true");
  await dialog.getByLabel("Name").fill("Current work");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Current work");
  const { data } = await ada.api.request(listViewsRoute, {
    query: { team: key },
  });
  const created = data.find(({ name }) => name === "Current work");
  if (!created) throw new Error("The saved view was not listed");
  expect(created).toMatchObject({
    filter: [],
    display: { taskGrouping: "assignee" },
    viewType: "activeTasks",
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const own = main(page).getByRole("group", { name: "Your display" });
  await expect(own).toHaveCount(0);
  await displayBy(page, "Grouping", "Priority");
  await expect(own).toBeVisible();
  const saved = () =>
    ada.api.request(getViewRoute, { params: { id: created.id } });
  await expect
    .poll(async () => (await saved()).personalDisplay?.taskGrouping)
    .toBe("priority");
  await own.getByRole("button", { name: "Reset your display" }).focus();
  await page.keyboard.press("Enter");
  await expect(own).toHaveCount(0);
  await expect.poll(async () => (await saved()).personalDisplay).toEqual({});
  await displayBy(page, "Grouping", "Priority");
  await expect
    .poll(async () => (await saved()).personalDisplay?.taskGrouping)
    .toBe("priority");
  await own.getByRole("button", { name: "Save for everyone" }).focus();
  await page.keyboard.press("Enter");
  await expect(own).toHaveCount(0);
  await expect
    .poll(async () => (await storedView(ben, created.id)).display.taskGrouping)
    .toBe("priority");
});

test("a phone saves the shared board unless its reader chooses List", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, ada, key, team, task } = await seed();
  const pump = await task("Pump", { priority: 1 });
  await api.request(createViewPreferencesRoute, {
    body: {
      project: key,
      viewType: "allTasks",
      type: "workspace",
      preferences: { layout: "board" },
    },
  });
  await openSignedIn(page, ada.api, `/teams/${key}?priority=1`);
  await expect(taskLink(page, pump)).toBeVisible();
  await expect(button(page, "List")).toHaveAttribute("aria-pressed", "true");
  const save = async (name: string) => {
    await page.keyboard.press("Alt+KeyV");
    await typeViewName(page, name);
    await page.keyboard.press("Enter");
    await expect(heading(page)).toHaveText(name);
    const { data } = await ada.api.request(listViewsRoute, {
      query: { team: team.key },
    });
    return data.find((view) => view.name === name)?.display.layout;
  };
  expect(await save("Board by priority")).toBe("board");

  await page.goto(`/teams/${key}?priority=1&view=list`);
  await expect(taskLink(page, pump)).toBeVisible();
  expect(await save("Linked list")).toBe("list");

  await page.goto(`/teams/${key}?priority=1`);
  await expect(taskLink(page, pump)).toBeVisible();
  await button(page, "Board").click();
  await button(page, "List").click();
  expect(await save("Chosen list")).toBe("list");
});

test("the project filter is linked, works offline, and treats a lost project as unknown", async ({
  page,
}) => {
  const { api, ada, key, task, team } = await seed();
  const other = await api.request(createProjectRoute, {
    body: {
      key: `P${uniqueSuffix().toUpperCase()}`,
      name: "Other team",
      visibility: "private",
    },
  });
  const make = (name: string) =>
    api.request(createOutcomeRoute, {
      body: { name, leadTeamId: other.id, teamIds: [team.id] },
    });
  const first = await make("Harbor");
  const second = await make("Estuary");
  const linked = await task("Pump", { outcomeId: second.id });
  const plain = await task("Buoy");
  const reads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === listOutcomesRoute.path)
      reads.push(request.url());
  });
  await openSignedIn(page, ada.api, `/teams/${key}`);
  await expect(taskLink(page, plain)).toBeVisible();
  expect(reads).toEqual([]);

  const release = Promise.withResolvers<void>();
  const projects = /\/api\/v1\/outcomes\?/;
  await page.route(projects, async (route) => {
    await release.promise;
    await route.continue();
  });
  try {
    await page.goto(`/teams/${key}?project=${second.id}`);
    await expect(conditions(page)).toContainText("Project is …");
    await expect(taskLink(page, linked)).toBeVisible();
    await expect(taskLink(page, plain)).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(conditions(page)).toContainText("Project is Estuary");
  await page.unroute(projects);
  await button(page, "Remove Project filter").click();
  await filterBy(page, "Project", "Harbor");
  await filterBy(page, "Project", "Estuary");
  await expect(conditions(page)).toContainText("Harbor, Estuary");
  await expect(taskLink(page, linked)).toBeVisible();
  await expect(taskLink(page, plain)).toHaveCount(0);
  const address = page.url();
  await page.reload();
  await expect(page).toHaveURL(address);
  await expect(taskLink(page, linked)).toBeVisible();
  await expect(conditions(page)).toContainText("Harbor, Estuary");
  await setWorkerOffline(page.context(), true);
  await button(page, "Project is, switch to is not").click();
  await expect(taskLink(page, plain)).toBeVisible();
  await expect(taskLink(page, linked)).toHaveCount(0);
  await setWorkerOffline(page.context(), false);
  await button(page, "Save view").click();
  await typeViewName(page, "Outside the projects");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Outside the projects");
  await expect(taskLink(page, plain)).toBeVisible();
  await api.request(updateOutcomeRoute, {
    params: { id: first.id },
    body: { teamIds: [other.id] },
  });
  await page.reload();
  await expect(conditions(page)).toContainText("Unknown project");
  await expect(page.getByText("No tasks in this view")).toBeVisible();

  await page.goto(`/teams/${key}?project=!${first.id}`);
  await expect(conditions(page)).toContainText(
    "Project is not Unknown project",
  );
  await expect(taskLink(page, plain)).toHaveCount(0);
  await expect(taskLink(page, linked)).toHaveCount(0);

  await page.goto(`/teams/${key}?project=none`);
  await expect(conditions(page)).toContainText("No project");
  await expect(taskLink(page, plain)).toBeVisible();
  await expect(taskLink(page, linked)).toHaveCount(0);
});

test("the command menu saves a view and copies the link of an open one, and Alt+V needs a changed list and no open field", async ({
  page,
}) => {
  const { key, ada, task } = await seed();
  const urgent = await task("Pump", { priority: 1 });
  await openSignedIn(page, ada.api, `/teams/${key}`);
  await expect(taskLink(page, urgent)).toBeVisible();
  const menu = page.getByRole("dialog", { name: "Command menu" });
  const dialog = page.getByRole("dialog", { name: "Save view" });
  const command = async (name: string) => {
    await page.keyboard.press("Control+k");
    await menu.getByRole("combobox").fill(name);
  };
  await page.keyboard.press("Alt+KeyV");
  await command("Save view");
  await expect(menu.getByRole("combobox")).toBeFocused();
  await expect(menu.getByRole("option", { name: "Save view" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.goto(`/teams/${key}?priority=1`);
  await expect(taskLink(page, urgent)).toBeVisible();
  await command("Save view");
  await expect(menu.getByRole("option", { name: "Save view" })).toBeVisible();
  await page.keyboard.press("Alt+KeyV");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Urgent");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Urgent");
  await expect(heading(page)).toBeFocused();
  await command("Copy view link");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Link copied")).toBeVisible();
  expect(await page.evaluate("navigator.clipboard.readText()")).toBe(
    page.url(),
  );
});

const button = (page: Page, name: string) =>
  main(page).getByRole("button", { name, exact: true });
const bar = (page: Page) => main(page).getByText("Changed, not saved");
const draftOf = (page: Page) =>
  JSON.parse(new URL(page.url()).searchParams.get("draft") ?? "null");
const withDraft = (path: string, draft: unknown) =>
  `${path}?draft=${encodeURIComponent(JSON.stringify(draft))}`;

async function walkTo(
  page: Page,
  role: "menuitem" | "menuitemcheckbox",
  name: string,
) {
  const item = page.getByRole(role, { name, exact: true });
  await expect(item).toBeVisible();
  for (let step = 0; step < 30; step += 1) {
    if (await item.evaluate((at) => at === document.activeElement)) return;
    const from = await page.evaluateHandle(() => document.activeElement);
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction((at) => at !== document.activeElement, from);
  }
  throw new Error(`No way to ${name}`);
}

async function filterBy(page: Page, field: string, value: string) {
  await button(page, "Filter").focus();
  await page.keyboard.press("Enter");
  await walkTo(page, "menuitem", field);
  await page.keyboard.press("ArrowRight");
  await walkTo(page, "menuitemcheckbox", value);
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitemcheckbox", { name: value, exact: true }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

async function seedWithManyLabels() {
  const seeded = await seed();
  const { api, team, bug } = seeded;
  const labels = [bug.id];
  for (let number = 2; number <= 100; number += 1) {
    const label = await api.request(createLabelRoute, {
      body: { name: `Label ${number}`, color: "#cc2222", projectId: team.id },
    });
    labels.push(label.id);
  }
  return { ...seeded, labels };
}

test("saving a team list reports a condition over the value limit without sending it", async ({
  browser,
}) => {
  const { key, ada, labels } = await seedWithManyLabels();
  const page = await openAs(
    browser,
    ada,
    `/teams/${key}?label=${labels.join(",")},none`,
  );
  const saves: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/views"))
      saves.push(request.url());
  });
  await button(page, "Save view").click();
  const dialog = page.getByRole("dialog", { name: "Save view" });
  const name = dialog.getByLabel("Name");
  await name.fill("Many labels");
  await name.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(
    "A condition holds at most 100 values.",
  );
  await expect(
    dialog.getByRole("button", { name: "Save view" }),
  ).toBeDisabled();
  expect(saves).toEqual([]);
});

test("an open view limits each filter condition to 100 values", async ({
  browser,
}) => {
  const { key, ada, view, labels } = await seedWithManyLabels();
  const saved = await view(ada, "Many labels", {
    filter: [{ field: "label", operator: "is", values: labels }],
  });
  const page = await openAs(browser, ada, `/teams/${key}/views/${saved.id}`);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await button(page, "Filter").click();
  await page.getByRole("menuitem", { name: "Labels", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  const choice = (name: string) =>
    page.getByRole("menuitemcheckbox", { name, exact: true });
  const extra = choice("No label");
  await extra.dispatchEvent("click");
  expect(errors).toEqual([]);
  await expect(extra).toBeDisabled();
  await expect(
    page.getByText("A condition holds at most 100 values."),
  ).toBeVisible();
  await expect(
    page.getByRole("menu", { name: "Labels", exact: true }),
  ).toHaveAccessibleDescription("A condition holds at most 100 values.");
  await choice("Bug").click();
  await expect(extra).toBeEnabled();
  await extra.click();
  await expect(extra).toBeChecked();
  await expect(choice("Bug")).toBeDisabled();
  await expect(heading(page)).toHaveText(saved.name);
});

async function displayBy(page: Page, group: string, value: string) {
  await button(page, "Display options").focus();
  await page.keyboard.press("Enter");
  const radio = page
    .getByRole("group", { name: group })
    .getByRole("menuitemradio", { name: value, exact: true });
  await radio.focus();
  await page.keyboard.press("Enter");
  await expect(radio).toBeChecked();
  await expect(page.getByText("Set as default")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

const onlyPriority = (reader: Reader, id: SavedView["id"], value: string) =>
  reader.api.request(updateViewRoute, {
    params: { id },
    body: {
      filter: [{ field: "priority", operator: "is", values: [value] }],
    } as object,
  });
const storedView = (reader: Reader, id: SavedView["id"]) =>
  reader.api.request(getViewRoute, { params: { id } });
const question = (page: Page, { user }: Reader) =>
  page.getByRole("dialog", {
    name: `${user.displayName} changed this view. Replace it with your version?`,
  });
const rereading = async (page: Page) => {
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.clock.install();
};

for (const width of widths)
  test(`a changed view stays in the address over a reload, Back and a copied link, and is reset and saved by keyboard at ${width} px`, async ({
    browser,
  }, testInfo) => {
    const { key, ada, ben, bug, task, view } = await seed();
    const urgent = await task("Pump", { labelIds: [bug.id], priority: 1 });
    const low = await task("Hose", { labelIds: [bug.id], priority: 4 });
    const plain = await task("Buoy", { priority: 1 });
    const made = await view(ada, "Bugs", { filter: bugs(bug.id) });
    const path = `/teams/${key}/views/${made.id}`;
    const viewport = { width, height: 800 };
    const page = await openAs(browser, ben, path, {
      viewport,
      permissions: ["clipboard-read", "clipboard-write"],
    });
    await answering(page, oneView, ({ personalDisplay: _, ...view }) => view);
    await page.reload();
    const preferences: string[] = [];
    page.on("request", (request) => {
      if (
        /view-?preferences/i.test(request.url()) &&
        request.method() !== "GET"
      )
        preferences.push(request.url());
    });
    const board = page.getByRole("region", { name: "Board", exact: true });
    await expect(taskLink(page, low)).toBeVisible();
    await expect(taskLink(page, plain)).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);

    await filterBy(page, "Priority", "Urgent");
    await expect(taskLink(page, low)).toHaveCount(0);
    await expect(taskLink(page, urgent)).toBeVisible();
    await expect(bar(page)).toBeVisible();
    await resizeApp(page, { width: 1280, height: 800 });
    await button(page, "Board").focus();
    await page.keyboard.press("Enter");
    await expect(board).toBeVisible();
    await displayBy(page, "Grouping", "Priority");
    const draft = draftOf(page);
    expect(draft).toEqual({
      version: made.version,
      filter: [
        { field: "priority", operator: "is", values: ["1"] },
        ...bugs(bug.id),
      ],
      display: { ...display, layout: "board", taskGrouping: "priority" },
    });
    await resizeApp(page, viewport);
    await expectWholeText(page);
    await page.screenshot({ path: testInfo.outputPath("changed.png") });

    const address = page.url();
    await page.reload();
    await expect(board).toBeVisible();
    await expect(bar(page)).toBeVisible();
    await expect(taskLink(page, urgent)).toBeVisible();
    await expect(taskLink(page, low)).toHaveCount(0);
    const other = await openAs(browser, ada, address, { viewport });
    await expect(taskLink(other, urgent)).toBeVisible();
    await expect(taskLink(other, low)).toHaveCount(0);
    await expect(bar(other)).toBeVisible();
    await other.goto(path);
    await expect(taskLink(other, low)).toBeVisible();
    await expect(bar(other)).toHaveCount(0);

    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill("Copy view link");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Link copied")).toBeVisible();
    expect(await page.evaluate("navigator.clipboard.readText()")).toBe(address);

    await taskLink(page, urgent).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/tasks/${urgent.identifier}`);
    await page.goBack();
    await expect(page).toHaveURL(address);
    await expect(bar(page)).toBeVisible();
    await page.goBack();
    await expect(board).toBeVisible();
    expect(draftOf(page).display.taskGrouping).toBe("status");

    await button(page, "Reset").focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(path);
    await expect(taskLink(page, low)).toBeVisible();
    await expect(board).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await expect(heading(page)).toBeFocused();

    await button(page, "Remove Labels filter").focus();
    await page.keyboard.press("Enter");
    await expect(taskLink(page, plain)).toBeVisible();
    await expect(conditions(page)).toContainText("All");
    await filterBy(page, "Labels", "Bug");
    await expect(bar(page)).toHaveCount(0);
    await expect(page).toHaveURL(path);

    await filterBy(page, "Priority", "Urgent");
    await expect(bar(page)).toBeVisible();
    await button(page, "Save").focus();
    await page.keyboard.press("Enter");
    await expect(bar(page)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await expect(heading(page)).toBeFocused();
    await expect(taskLink(page, low)).toHaveCount(0);
    await other.reload();
    await expect(taskLink(other, urgent)).toBeVisible();
    await expect(taskLink(other, low)).toHaveCount(0);

    await button(page, "Board").focus();
    await page.keyboard.press("Enter");
    await expect(board).toBeVisible();
    await main(page).getByRole("link", { name: "All", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/teams/${key}`);
    await expect(taskLink(page, plain)).toBeVisible();
    await expect(board).toHaveCount(0);
    expect(preferences).toEqual([]);
    await page.context().close();
    await other.context().close();
  });

test("a changed view is saved as a new one, and the first one stays", async ({
  page,
}) => {
  const { key, ada, bug, status, task, view } = await seed();
  const todo = await task("Pump", { labelIds: [bug.id], priority: 1 });
  const done = await task("Hose", {
    labelIds: [bug.id],
    priority: 1,
    statusId: status("Done"),
  });
  const made = await view(ada, "Bugs", {
    viewType: "activeTasks",
    filter: bugs(bug.id),
  });
  await openSignedIn(page, ada.api, `/teams/${key}/views/${made.id}`);
  await expect(taskLink(page, todo)).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "Save as new view" });
  await page.keyboard.press("Alt+KeyV");
  await displayBy(page, "Ordering", "Newest created");
  await expect(dialog).toHaveCount(0);
  await filterBy(page, "Priority", "Urgent");
  await expect(button(page, "Filter")).toBeFocused();
  await button(page, "Save as new view").focus();
  await page.keyboard.press("Alt+KeyV");
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button(page, "Save as new view")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.type("Urgent bugs");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Urgent bugs");
  await expect(heading(page)).toBeFocused();
  await expect(bar(page)).toHaveCount(0);
  await expect(taskLink(page, todo)).toBeVisible();
  await expect(taskLink(page, done)).toHaveCount(0);
  expect(new URL(page.url()).search).toBe("");
  const { data } = await ada.api.request(listViewsRoute, {
    query: { team: key },
  });
  expect(data.find(({ id }) => id === made.id)).toEqual(made);
  expect(data.find(({ id }) => id !== made.id)).toMatchObject({
    name: "Urgent bugs",
    shared: false,
    viewType: "activeTasks",
    filter: [
      { field: "priority", operator: "is", values: ["1"] },
      ...bugs(bug.id),
    ],
    display: { ...display, viewOrdering: "dateCreated" },
  });
});

for (const width of widths)
  test(`a change from an older version replaces the view of someone else only after a question at ${width} px`, async ({
    page,
  }, testInfo) => {
    const { key, ada, ben, bug, task, view } = await seed();
    const urgent = await task("Pump", { labelIds: [bug.id], priority: 1 });
    const low = await task("Hose", { labelIds: [bug.id], priority: 4 });
    const plain = await task("Buoy", { priority: 1 });
    const made = await view(ada, "Bugs", { filter: bugs(bug.id) });
    const { id } = made;
    const path = `/teams/${key}/views/${id}`;
    const change = (reader: Reader, value: string) =>
      onlyPriority(reader, id, value);
    const stored = () => storedView(ada, id);
    await page.setViewportSize({ width, height: 800 });
    await openSignedIn(page, ben.api, path);
    await filterBy(page, "Priority", "Low");
    await expect(taskLink(page, urgent)).toHaveCount(0);
    await expect(taskLink(page, low)).toBeVisible();
    const adas = await change(ada, "1");
    const asks = question(page, ada);
    const behind = page.locator("main");
    await button(page, "Save").focus();
    await page.keyboard.press("Enter");
    await expect(asks).toBeVisible();
    await expect(behind).toContainText("Priority is Urgent×");
    await expect(behind).toContainText("Buoy");
    await expect(behind).not.toContainText("Hose");
    expect(await stored()).toEqual(adas);
    await expectWholeText(page);
    await page.screenshot({ path: testInfo.outputPath("question.png") });

    await page.keyboard.press("Escape");
    await expect(asks).toHaveCount(0);
    await expect(button(page, "Save")).toBeFocused();
    await expect(conditions(page)).toContainText("Priority is Low×");
    await expect(taskLink(page, plain)).toHaveCount(0);
    await page.reload();
    await expect(bar(page)).toBeVisible();
    expect(draftOf(page).version).toBe(made.version);

    await button(page, "Save").focus();
    await page.keyboard.press("Enter");
    await expect(asks).toBeVisible();
    await asks.getByRole("button", { name: "Save as new view" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Save as new view" });
    await expect(dialog.getByLabel("Name")).toBeFocused();
    await twoFrames(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(
      asks.getByRole("button", { name: "Save as new view" }),
    ).toBeFocused();

    const again = await change(ben, "2");
    await asks.getByRole("button", { name: "Replace" }).focus();
    await page.keyboard.press("Enter");
    const own = question(page, ben);
    await expect(own).toBeVisible();
    expect(await stored()).toEqual(again);
    await own.getByRole("button", { name: "Replace" }).focus();
    await page.keyboard.press("Enter");
    await expect(own).toHaveCount(0);
    await expect(bar(page)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await expect(heading(page)).toBeFocused();
    expect((await stored()).filter).toEqual([
      { field: "priority", operator: "is", values: ["4"] },
      ...bugs(bug.id),
    ]);

    await filterBy(page, "Priority", "High");
    await change(ada, "0");
    await button(page, "Save").focus();
    await page.keyboard.press("Enter");
    await asks.getByRole("button", { name: "Save as new view" }).focus();
    await page.keyboard.press("Enter");
    await typeViewName(page, "Mine");
    await page.keyboard.press("Enter");
    await expect(heading(page)).toHaveText("Mine");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(conditions(page)).toContainText(
      "Priority is Low, High×Labels is Bug×",
    );
    expect((await stored()).filter).toEqual([
      { field: "priority", operator: "is", values: ["0"] },
    ]);
  });

test("a change with a part that the page does not know shows no task and asks for a reload", async ({
  page,
}) => {
  const { key, ada, task, view } = await seed();
  await task("Lantern", { priority: 1 });
  const { id, version } = await view(ada, "Everything");
  const path = `/teams/${key}/views/${id}`;
  const known = { version, filter: [], display };
  const urgent = { field: "priority", operator: "is", values: ["1"] };
  await installApiSession(page, ada.api);
  for (const draft of [
    "nothing",
    { ...known, version: undefined },
    { ...known, more: true },
    { ...known, filter: undefined },
    { ...known, filter: [{ ...urgent, field: "size" }] },
    { ...known, filter: [{ ...urgent, operator: "above" }] },
    { ...known, filter: [{ ...urgent, values: ["9"] }] },
    { ...known, filter: [{ ...urgent, more: true }] },
    { ...known, display: { ...display, layout: "map" } },
    { ...known, display: { ...display, more: true } },
  ]) {
    await page.goto(withDraft(path, draft));
    await expect(page.getByText("Reload to use this view.")).toBeVisible();
    await expect(main(page)).not.toContainText("Lantern");
    await expect(button(page, "Reload")).toBeVisible();
  }
  await page.goto(withDraft(path, { ...known, filter: [urgent] }));
  await expect(bar(page)).toBeVisible();
  await expect(main(page)).toContainText("Lantern");
});

test("a visitor saves a change of their own view, and a shared one only as a new view", async ({
  page,
}) => {
  const { api, team, key, ada, bug, task, view } = await seed();
  await api.request(updateProjectRoute, {
    params: { key },
    body: { visibility: "public" },
  });
  await task("Pier", { labelIds: [bug.id], priority: 1 });
  const shared = await view(ada, "Bugs", { filter: bugs(bug.id) });
  const visitor = await newVisitor(api);
  await signIn(page, visitor);
  await page.goto(`/teams/${team.key}/views/${shared.id}`);
  await filterBy(page, "Priority", "Urgent");
  await expect(bar(page)).toBeVisible();
  await expect(button(page, "Save")).toHaveCount(0);
  await expect(button(page, "Reset")).toBeVisible();
  await button(page, "Save as new view").focus();
  await page.keyboard.press("Enter");
  await typeViewName(page, "Mine");
  await page.keyboard.press("Enter");
  await expect(heading(page)).toHaveText("Mine");
  await button(page, "Remove Labels filter").focus();
  await page.keyboard.press("Enter");
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await page.reload();
  await expect(conditions(page)).toContainText("Priority is Urgent×");
  await expect(conditions(page)).not.toContainText("Labels");
});

test("a changed filter with a deleted label is not saved until the label is out of it, and a changed display is", async ({
  page,
}) => {
  const { api, team, key, ada, bug, view } = await seed();
  const docs = await api.request(createLabelRoute, {
    body: { name: "Docs", color: "#2266cc", projectId: team.id },
  });
  const { id } = await view(ada, "Bugs", { filter: bugs(bug.id) });
  const path = `/teams/${key}/views/${id}`;
  const words =
    "Part of this filter no longer exists. Remove it first: Unknown label.";
  await page.route(/changesOnly=true/, (route) => route.abort());
  await openSignedIn(page, ada.api, path);
  await filterBy(page, "Labels", "Docs");
  await expect(bar(page)).toBeVisible();
  await api.request(deleteLabelRoute, { params: { id: docs.id } });
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert")).toHaveText(words);
  await expect(button(page, "Save")).toBeFocused();
  await expect(button(page, "Save")).toBeDisabled();
  await button(page, "Remove Labels filter").focus();
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert")).toHaveCount(0);
  await expect(button(page, "Save")).toBeEnabled();
  await button(page, "Reset").focus();
  await page.keyboard.press("Enter");

  await api.request(deleteLabelRoute, { params: { id: bug.id } });
  await page.reload();
  await expect(conditions(page)).toContainText(goneNote);
  await button(page, "Board").focus();
  await page.keyboard.press("Enter");
  await displayAction(page, "Save for everyone");
  await expect
    .poll(async () => (await storedView(ada, id)).display.layout)
    .toBe("board");
  await expect(bar(page)).toHaveCount(0);
  const kept = await ada.api.request(getViewRoute, { params: { id } });
  expect(kept.display.layout).toBe("board");
  expect(kept.filter).toEqual(bugs(bug.id));
});

test("the saved result stays, marked as updating, until the whole list for a changed filter is there", async ({
  page,
}) => {
  const { key, ada, bug, task, view } = await seed();
  const shown = await task("Pump", { labelIds: [bug.id] });
  const plain = await task("Buoy");
  const { id } = await view(ada, "Bugs", { filter: bugs(bug.id) });
  await stopFollowingChanges(page);
  await page.clock.install();
  await openSignedIn(page, ada.api, `/teams/${key}/views/${id}`);
  await expect(taskLink(page, shown)).toBeVisible();
  const release = Promise.withResolvers<void>();
  const ordered = Promise.withResolvers<void>();
  const releaseOrder = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const isSorted = ({ pathname, searchParams }: URL) =>
    pathname === "/api/v1/tasks" &&
    searchParams.get("view") === id &&
    searchParams.get("sort") === "-createdAt";
  await page.route(oneView, async (route) => {
    if (route.request().method() === "PATCH") await releaseSave.promise;
    await route.fallback();
  });
  const asked: URL[] = [];
  await page.route(/\/api\/v1\/tasks\?/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("changesOnly")) return route.fallback();
    asked.push(url);
    if (isSorted(url)) {
      ordered.resolve();
      await releaseOrder.promise;
    }
    if (!url.searchParams.has("view")) await release.promise;
    await route.continue();
  });
  const saved = answered(page, "PATCH", oneView);
  const reordered = page.waitForResponse((answer) =>
    isSorted(new URL(answer.url())),
  );
  try {
    await displayBy(page, "Ordering", "Newest created");
    await ordered.promise;
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    releaseSave.resolve();
    expect(await (await saved).json()).toMatchObject({
      personalDisplay: { viewOrdering: "dateCreated" },
    });
    await button(page, "Display options").press("Enter");
    await expect(
      page.getByRole("menuitemradio", { name: "Newest created", exact: true }),
    ).toBeChecked();
    await page.keyboard.press("Escape");
    await page.clock.resume();
    releaseOrder.resolve();
    await reordered;
    await expect(taskLink(page, shown)).toBeVisible();
    expect(asked.map((url) => url.searchParams.get("view"))).toEqual([id]);
    await button(page, "Labels is, switch to is not").focus();
    await page.keyboard.press("Enter");
    await expect(bar(page)).toContainText("Updating");
    await expect(taskLink(page, plain)).toHaveCount(0);
    release.resolve();
    await expect(taskLink(page, plain)).toBeVisible();
    await expect(taskLink(page, shown)).toHaveCount(0);
    await expect(main(page)).not.toContainText("Updating");
  } finally {
    releaseSave.resolve();
    releaseOrder.resolve();
    release.resolve();
  }
});

test("a failed save keeps the change and says why, and a change made during a save stays", async ({
  page,
}) => {
  const { key, ada, view } = await seed();
  const { id } = await view(ada, "Everything");
  const path = `/teams/${key}/views/${id}`;
  await openSignedIn(page, ada.api, path);
  await filterBy(page, "Priority", "Urgent");
  const lost = async (route: Route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await route.fulfill({
      status: 500,
      contentType: "application/problem+json",
      json: { type: "about:blank", title: "Try later", status: 500 },
    });
  };
  await page.route(oneView, lost);
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert")).toHaveText("Try later");
  await expect(bar(page)).toBeVisible();
  await expect(button(page, "Save")).toBeFocused();
  await page.unroute(oneView, lost);

  const held = await holding(page, "PATCH");
  await page.keyboard.press("Enter");
  await held.arrived;
  await expect(button(page, "Saving…")).toBeFocused();
  await filterBy(page, "Priority", "High");
  held.release();
  await expect(button(page, "Save")).toBeVisible();
  await expect(conditions(page)).toContainText("Priority is Urgent, High×");
  expect(draftOf(page).version).toBe(1);
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  const asks = question(page, ada);
  await expect(asks).toHaveAccessibleDescription(
    "Present view: Priority is Urgent",
  );
  await asks.getByRole("button", { name: "Replace" }).focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await expect(page).toHaveURL(path);
  const kept = await storedView(ada, id);
  expect(kept.filter).toEqual([
    { field: "priority", operator: "is", values: ["1", "2"] },
  ]);
});

test("a change back to the state before, made while a save is under way, stays a change", async ({
  page,
}) => {
  const { key, ada, task, view } = await seed();
  await task("Pump", { priority: 1 });
  const low = await task("Hose", { priority: 4 });
  const { id } = await view(ada, "Everything");
  await openSignedIn(page, ada.api, `/teams/${key}/views/${id}`);
  await filterBy(page, "Priority", "Urgent");
  await expect(taskLink(page, low)).toHaveCount(0);
  const held = await holding(page, "PATCH");
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await held.arrived;
  await expect(button(page, "Saving…")).toBeVisible();
  await button(page, "Remove Priority filter").focus();
  await page.keyboard.press("Enter");
  await expect(taskLink(page, low)).toBeVisible();
  await expect(bar(page)).toBeVisible();
  held.release();
  await expect(button(page, "Save")).toBeVisible();
  await expect(taskLink(page, low)).toBeVisible();
  expect(draftOf(page)).toMatchObject({ version: 1, filter: [] });
  expect(await storedView(ada, id)).toMatchObject({
    version: 2,
    filter: [{ field: "priority", operator: "is", values: ["1"] }],
  });
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(question(page, ada)).toBeVisible();
});

test("with an older server a finished save leaves the change that Back opened, and saving that one asks", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Everything");
  await rereading(page);
  await answering(page, oneView, ({ personalDisplay: _, ...view }) => view);
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await filterBy(page, "Priority", "Low");
  await expect(bar(page)).toBeVisible();
  const first = page.url();
  await button(page, "Reset").focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await onlyPriority(ada, id, "1");
  await page.clock.fastForward(30_000);
  await expect(conditions(page)).toContainText("Priority is Urgent×");
  await button(page, "Board").focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toBeVisible();
  const held = await holding(page, "PATCH");
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await held.arrived;
  await page.goBack();
  await expect(bar(page)).toHaveCount(0);
  await page.goBack();
  await expect(conditions(page)).toContainText("Priority is Low×");
  held.release();
  await expect(button(page, "Save")).toBeVisible();
  await expect(page).toHaveURL(first);
  const saved = await storedView(ada, id);
  expect(saved).toMatchObject({ version: 3, display: { layout: "board" } });
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(question(page, ben)).toHaveAccessibleDescription(
    "Present view: Priority is Urgent",
  );
  expect(await storedView(ada, id)).toEqual(saved);
});

test("a saved change leaves the address when its answer is lost, and when someone else changes the view right after it", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Everything");
  const path = `/teams/${key}/views/${id}`;
  await rereading(page);
  await openSignedIn(page, ben.api, path);
  const saveWith = async (answer: (route: Route) => Promise<void>) => {
    await page.route(oneView, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      await answer(route);
    });
    await button(page, "Save").focus();
    await page.keyboard.press("Enter");
    await expect(bar(page)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await expect(heading(page)).toBeFocused();
    await page.unroute(oneView);
  };
  await filterBy(page, "Priority", "Low");
  await filterBy(page, "Priority", "Medium");
  await expect(conditions(page)).toContainText("Priority is Low, Medium×");
  await saveWith(async (route) => {
    await route.fetch();
    await route.fulfill({
      status: 500,
      contentType: "application/problem+json",
      json: { type: "about:blank", title: "Try later", status: 500 },
    });
  });
  await onlyPriority(ada, id, "1");
  await page.clock.fastForward(30_000);
  await expect(conditions(page)).toContainText("Priority is Urgent×");
  await expect(bar(page)).toHaveCount(0);
  await page.goBack();
  await expect(conditions(page)).toContainText("Priority is Low×");
  await expect(bar(page)).toBeVisible();
  await expect(main(page).getByRole("alert")).toHaveCount(0);
  await button(page, "Reset").focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);

  await filterBy(page, "Priority", "Low");
  await expect(conditions(page)).toContainText("Priority is Urgent, Low×");
  await saveWith(async (route) => {
    const response = await route.fetch();
    await onlyPriority(ada, id, "2");
    await route.fulfill({ response });
  });
  await expect(conditions(page)).toContainText("Priority is High×");
});

test("the question names the conditions it would replace, and is asked anew when the view changes under it", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Everything", { viewType: "activeTasks" });
  await rereading(page);
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await filterBy(page, "Priority", "Low");
  await onlyPriority(ada, id, "1");
  const versions: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH")
      versions.push(request.headers()["if-match"]);
  });
  const asks = question(page, ada);
  const replace = asks.getByRole("button", { name: "Replace" });
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(asks).toHaveAccessibleDescription(
    "Present view: Active, Priority is Urgent",
  );
  await expect(asks.getByRole("button", { name: "Cancel" })).toBeFocused();
  await replace.focus();
  const adas = await onlyPriority(ada, id, "2");
  await page.clock.fastForward(30_000);
  await expect(asks).toHaveAccessibleDescription(
    "Present view: Active, Priority is High",
  );
  await expect(asks.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(asks).toHaveCount(0);
  await expect(button(page, "Save")).toBeFocused();
  expect(await storedView(ada, id)).toEqual(adas);
  await page.keyboard.press("Enter");
  await replace.focus();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  expect(versions).toEqual(['"1"', '"1"', '"3"']);
  await expect.poll(async () => (await storedView(ada, id)).version).toBe(4);
});

test("Save goes away for someone who has left the team, and a link that cannot be copied wraps at 390 px", async ({
  page,
}) => {
  const { api, key, ada, ben, view } = await seed();
  await api.request(updateProjectRoute, {
    params: { key },
    body: { visibility: "public" },
  });
  const { id } = await view(ada, "Everything");
  await page.route(/changesOnly=true/, (route) => route.abort());
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  await page.setViewportSize({ width: 390, height: 800 });
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await filterBy(page, "Priority", "Low");
  await api.request(removeProjectMemberRoute, {
    params: { key, actorId: ben.user.id },
  });
  await button(page, "Save").focus();
  await page.keyboard.press("Enter");
  await expect(main(page).getByRole("alert")).toBeVisible();
  await expect(button(page, "Save")).toHaveCount(0);
  await expect(button(page, "Save as new view")).toBeVisible();
  await expect(bar(page)).toBeVisible();

  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("Copy view link");
  await page.keyboard.press("Enter");
  await expect(page.getByText("The link could not be copied")).toBeVisible();
  await expectWholeText(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});

test("a view that moves to the other section before the next frame keeps the focus on its button", async ({
  page,
}) => {
  const { key, ada, view } = await seed();
  await view(ada, "Bugs", { shared: false });
  await openSignedIn(page, ada.api, `/teams/${key}/views`);
  await expect(listed(page, "Personal")).toHaveText(["Bugs"]);
  await page.evaluate(() => {
    const frame = window.requestAnimationFrame.bind(window);
    const held: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => held.push(callback);
    window.addEventListener("late-frame", () => {
      window.requestAnimationFrame = frame;
      for (const callback of held) frame(callback);
    });
  });
  await choose(page, "Bugs", "Share with the team");
  await expect(listed(page, "Shared")).toHaveText(["Bugs"]);
  await page.evaluate(() => window.dispatchEvent(new Event("late-frame")));
  await expect(actions(page, "Bugs")).toBeFocused();
});

test("Pull request filters a list and its saved view by what the rows show, stays in the address, and follows a change", async ({
  page,
}) => {
  const { key, ada, task } = await seed();
  const linked = (number: number) => ({
    pullRequests: [{ url: `https://github.com/acme/web/pull/${number}` }],
  });
  const open = await task("Open hatch", linked(1));
  const draft = await task("Draft chart", linked(2));
  const merged = await task("Merged lane", linked(3));
  const unknown = await task("Unread log", linked(4));
  const none = await task("Bare mast");
  const states: Record<string, object> = {
    [open.id]: { pullRequestState: "open" },
    [draft.id]: { pullRequestState: "open", pullRequestDraft: true },
    [merged.id]: { pullRequestState: "merged" },
  };
  await openSignedIn(page, ada.api);
  await answering(page, /\/api\/v1\/tasks\?/, (answer) => ({
    ...answer,
    data: (answer.data as Task[]).map((at) => ({ ...at, ...states[at.id] })),
  }));
  const rows = main(page).getByRole("listitem");
  const expectOnly = async (...tasks: Task[]) => {
    await expect(rows).toHaveCount(tasks.length, { timeout: 15_000 });
    for (const each of tasks) await expect(taskLink(page, each)).toBeVisible();
  };
  await page.goto(`/teams/${key}`);
  await expectOnly(open, draft, merged, unknown, none);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Pull request" }).click();
  const choices = page
    .getByRole("menu", { name: "Pull request" })
    .getByRole("menuitemcheckbox");
  await expect(choices).toHaveText([
    "Open",
    "Draft",
    "Merged",
    "Closed",
    "No pull request",
  ]);
  await choices.filter({ hasText: "Merged" }).click();
  await expectOnly(merged);
  await choices.filter({ hasText: "No pull request" }).click();
  await expectOnly(merged, none);
  await choices.filter({ hasText: "No pull request" }).click();
  await page.keyboard.press("Escape");
  await conditions(page)
    .getByRole("button", { name: "Pull request is, switch to is not" })
    .click();
  await expectOnly(open, draft, unknown, none);
  await expect(page).toHaveURL(/\?pullRequest=(!|%21)merged$/);
  await page.reload();
  await expectOnly(open, draft, unknown, none);

  await main(page).getByRole("button", { name: "Save view" }).click();
  const dialog = page.getByRole("dialog", { name: "Save view" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("Not merged yet");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(heading(page)).toHaveText("Not merged yet");
  await expect(conditions(page)).toContainText("Pull request is not Merged");
  await expectOnly(open, draft, unknown, none);

  states[open.id] = { pullRequestState: "merged" };
  await ada.api.request(updateTaskRoute, {
    params: { ref: none.id },
    body: { priority: 1 },
  });
  await returnToWindow(page);
  await expectOnly(draft, unknown, none);

  await conditions(page).getByRole("button", { name: "Clear filters" }).click();
  await expectOnly(open, draft, merged, unknown, none);
  await expect(taskLink(page, open)).toHaveAccessibleDescription(
    /1 pull request, merged/,
  );
});

for (const width of widths)
  test(`a personal display follows its reader between tabs and devices at ${width} px`, async ({
    browser,
  }, testInfo) => {
    const { key, ada, ben, task, view } = await seed();
    await task("Inspect the dock");
    const first = await view(ada, "Harbor checks");
    const second = await view(ada, "Deliveries");
    const path = `/teams/${key}/views/${first.id}`;
    const device = {
      viewport: { width, height: 1050 },
      colorScheme: "light",
    };
    const initial = await openAs(browser, ben, path, device);
    const other = await initial.context().newPage();
    await other.goto(path);
    await expect(heading(other)).toHaveText(first.name);
    const mine = async () => (await storedView(ben, first.id)).personalDisplay;
    await button(initial, "Board").click();
    if (width === 1280)
      await expect.poll(mine).toEqual({ layout: "board", showTimeline: false });
    await displayBy(other, "Grouping", "Priority");
    await expect.poll(mine).toEqual({
      ...(width === 1280 && { layout: "board", showTimeline: false }),
      taskGrouping: "priority",
    });
    const defaults = {
      ...display,
      showTimeline: true,
      viewOrdering: "dateCreated" as const,
    };
    await ada.api.request(updateViewRoute, {
      params: { id: first.id },
      body: { display: defaults },
    });
    await initial.context().close();
    const page = await openAs(browser, ben, path, device);
    const currentLayout = width === 1280 ? "Board" : "List";
    await expect(button(page, currentLayout)).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const menu = () => button(page, "Display options").click();
    await menu();
    const reset = page.getByRole("menuitem", { name: "Reset to the view" });
    await expect(reset).toBeEnabled();
    for (const [group, name] of [
      ["Layout", currentLayout],
      ["Grouping", "Priority"],
      ["Ordering", "Newest created"],
    ] as const)
      await expect(
        page
          .getByRole("group", { name: group })
          .getByRole("menuitemradio", { name, exact: true }),
      ).toBeChecked();
    await reset.scrollIntoViewIfNeeded();
    await expectWholeText(page);
    await page.screenshot({
      path: testInfo.outputPath(`display-${width}.png`),
    });
    await page.keyboard.press("Escape");
    await tab(page).click();
    await page.getByRole("link", { name: second.name }).first().click();
    await expect(heading(page)).toHaveText(second.name);
    await menu();
    await expect(reset).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.goBack();
    await page.goBack();
    await expect(heading(page)).toHaveText(first.name);
    await menu();
    await reset.click();
    await expect.poll(mine).toEqual({});
    expect((await storedView(ada, first.id)).display).toEqual(defaults);
    await expect(
      button(page, width === 1280 ? "Timeline" : "List"),
    ).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 1280, height: 1050 });
    await button(page, "Board").click();
    await menu();
    await page.getByRole("menuitem", { name: "Save for everyone" }).click();
    await expect
      .poll(async () => (await storedView(ada, first.id)).display.layout)
      .toBe("board");
    expect(await mine()).toEqual({});
    await page.context().close();
  });

const displayAction = async (page: Page, name: string) => {
  await button(page, "Display options").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
};

test("personal choices return to Timeline and Time in status without a reset", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "By time", {
    display: { ...display, showTimeline: true, orderByTimeInStatus: true },
  });
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  const mine = async () => (await storedView(ben, id)).personalDisplay;
  await button(page, "Board").click();
  await expect.poll(mine).toMatchObject({ layout: "board" });
  await button(page, "Timeline").click();
  await expect.poll(mine).toEqual({});
  await displayBy(page, "Ordering", "Recently updated");
  await expect
    .poll(mine)
    .toMatchObject({ viewOrdering: "dateUpdated", orderReversed: false });
  await displayBy(page, "Ordering", "Time in status");
  await expect.poll(mine).toEqual({});
  await page.reload();
  await expect(button(page, "Timeline")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await button(page, "Display options").click();
  await expect(
    page.getByRole("menuitemradio", { name: "Time in status" }),
  ).toBeChecked();
});

test("personal choices stay out of filter drafts, links, resets and saves", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "By priority");
  const path = `/teams/${key}/views/${id}`;
  await stopFollowingChanges(page);
  await page.clock.install();
  await openSignedIn(page, ben.api, path);
  const mine = async () => (await storedView(ben, id)).personalDisplay;
  const board = button(page, "Board");
  await expect(board).toBeVisible();
  const older = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    oneView,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await fetchFromItsOwnAddress(route, page.context());
      expect((await response.json()).personalDisplay).toEqual({});
      older.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.clock.fastForward(30_000);
  await older.promise;
  const isViewRead = (request: { method(): string; url(): string }) =>
    request.method() === "GET" && oneView.test(request.url());
  const readSettled = Promise.race([
    page.waitForEvent("requestfinished", isViewRead),
    page.waitForEvent("requestfailed", isViewRead),
  ]);
  const written = answered(page, "PATCH", oneView);
  await board.click();
  expect((await (await written).json()).personalDisplay.layout).toBe("board");
  await expect.poll(mine).toMatchObject({ layout: "board" });
  release.resolve();
  await readSettled;
  await expect(button(page, "Save")).toHaveCount(0);
  const urgent = () => filterBy(page, "Priority", "Urgent");
  await urgent();
  await expect(bar(page)).toBeVisible();
  expect(draftOf(page)).not.toHaveProperty("display");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("Copy view link");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Link copied")).toBeVisible();
  expect(await page.evaluate("navigator.clipboard.readText()")).toBe(
    page.url(),
  );
  await button(page, "Reset").click();
  await expect(page).toHaveURL(path);
  await expect(board).toHaveAttribute("aria-pressed", "true");
  await urgent();
  await button(page, "Remove Priority filter").click();
  await expect(bar(page)).toHaveCount(0);
  await expect(page).toHaveURL(path);
  await urgent();
  await button(page, "Save").click();
  await expect(bar(page)).toHaveCount(0);
  expect(await storedView(ada, id)).toMatchObject({
    display: { layout: "list" },
    filter: [{ field: "priority", values: ["1"] }],
  });
  expect(await mine()).toMatchObject({ layout: "board" });
  await filterBy(page, "Priority", "Low");
  await displayAction(page, "Reset to the view");
  await expect.poll(mine).toEqual({});
  await expect(bar(page)).toBeVisible();
  await board.click();
  const published = Promise.withResolvers<void>();
  const following = Promise.withResolvers<void>();
  await page.route(oneView, async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH" || !request.postDataJSON()?.display)
      return route.fallback();
    const response = await fetchFromItsOwnAddress(route, page.context());
    published.resolve();
    await following.promise;
    await route.fulfill({ response });
  });
  try {
    await displayAction(page, "Save for everyone");
    await published.promise;
    const shared = await storedView(ada, id);
    expect(shared.display.layout).toBe("board");
    expect(shared.filter[0]?.values).toEqual(["1"]);
    await button(page, "Save").click();
    await expect(button(page, "Saving…")).toBeVisible();
  } finally {
    following.resolve();
  }
  await expect(page).toHaveURL(path);
  await expect(bar(page)).toHaveCount(0);
  expect((await storedView(ada, id)).filter[0]?.values).toEqual(["1", "4"]);
});

test("filter values stay open when choosing one moves the menu under a still pointer", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "By priority");
  await stopFollowingChanges(page);
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  const board = button(page, "Board");
  await expect(board).toBeVisible();
  const written = answered(page, "PATCH", oneView);
  await board.click();
  await written;
  await button(page, "Filter").focus();
  await page.keyboard.press("Enter");
  const assignee = page.getByRole("menuitem", {
    name: "Assignee",
    exact: true,
  });
  await expect(assignee).toBeVisible();
  const before = await assignee.boundingBox();
  if (!before) throw new Error("Missing Assignee item box");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.mouse.move(
    before.x + before.width / 2,
    before.y + before.height / 2,
  );
  await button(page, "Filter").focus();
  await page.keyboard.press("Enter");
  await walkTo(page, "menuitem", "Priority");
  await page.keyboard.press("ArrowRight");
  await walkTo(page, "menuitemcheckbox", "Urgent");
  await page.keyboard.press("Enter");
  await expect(bar(page)).toBeVisible();
  await expect
    .poll(async () => (await assignee.boundingBox())?.y)
    .not.toBe(before.y);
  await page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Urgent", exact: true }),
  ).toBeChecked();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "High", exact: true }),
  ).toBeChecked();
});

test("personal choices retry after a failed write", async ({ page }) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Docks");
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await expect(heading(page)).toHaveText("Docks");
  const fail = (route: Route) =>
    route.request().method() === "PATCH" ? route.abort() : route.fallback();
  await page.route(oneView, fail);
  await button(page, "Board").click();
  const warning = main(page).getByText("Not saved", { exact: true });
  await expect(warning).toBeVisible();
  await page.unroute(oneView, fail);
  const retry = await holding(page, "PATCH");
  try {
    await displayBy(page, "Grouping", "Priority");
    await retry.arrived;
    await expect(warning).toHaveCount(0);
    expect((await storedView(ben, id)).personalDisplay).toEqual({});
  } finally {
    retry.release();
  }
  await expect
    .poll(async () => (await storedView(ben, id)).personalDisplay)
    .toMatchObject({ layout: "board", taskGrouping: "priority" });
});

test("personal choices survive a visit to a link with its own display", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id, version } = await view(ada, "By day");
  const path = `/teams/${key}/views/${id}`;
  await openSignedIn(page, ben.api, path);
  await button(page, "Board").click();
  const mine = async () => (await storedView(ben, id)).personalDisplay;
  await expect.poll(mine).toMatchObject({ layout: "board" });
  await page.goto(
    withDraft(path, {
      version,
      filter: [{ field: "priority", operator: "is", values: ["1"] }],
      display,
    }),
  );
  await expect(button(page, "List")).toHaveAttribute("aria-pressed", "true");
  const writes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "PATCH" && oneView.test(r.url())) writes.push(r.url());
  });
  await button(page, "Timeline").click();
  await expect.poll(() => draftOf(page).display.showTimeline).toBe(true);
  await button(page, "Reset").click();
  await expect(page).toHaveURL(path);
  expect(writes).toEqual([]);
  await expect(button(page, "Board")).toHaveAttribute("aria-pressed", "true");
  expect(await mine()).toMatchObject({ layout: "board" });
});

test("a personal layout alone can be copied from Display or with the shortcut", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Original");
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await button(page, "Board").click();
  await expect
    .poll(async () => (await storedView(ben, id)).personalDisplay)
    .toMatchObject({ layout: "board" });
  await expect(bar(page)).toHaveCount(0);
  const name = "Save as new view";
  const dialog = page.getByRole("dialog", { name });
  await page.keyboard.press("Alt+KeyV");
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await displayAction(page, name);
  await dialog.getByLabel("Name").fill("My board");
  await dialog.getByRole("button", { name }).click();
  await expect(heading(page)).toHaveText("My board");
  await expect(button(page, "Board")).toHaveAttribute("aria-pressed", "true");
  expect((await storedView(ada, id)).display.layout).toBe("list");
});

test("a refused publish keeps a failed personal choice and the stored display", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id } = await view(ada, "Docks");
  await openSignedIn(page, ben.api, `/teams/${key}/views/${id}`);
  await button(page, "Timeline").click();
  const mine = async () => (await storedView(ben, id)).personalDisplay;
  await expect.poll(mine).toMatchObject({ showTimeline: true });
  await page.route(oneView, (route) =>
    route.request().method() === "PATCH" ? route.abort() : route.fallback(),
  );
  await button(page, "Board").click();
  const warning = main(page).getByText("Not saved", { exact: true });
  await expect(warning).toBeVisible();
  const refused = page.waitForEvent(
    "requestfailed",
    (request) =>
      request.method() === "PATCH" && !!request.postDataJSON().display,
  );
  await displayAction(page, "Save for everyone");
  await refused;
  await expect(warning).toBeVisible();
  await expect(button(page, "Board")).toHaveAttribute("aria-pressed", "true");
  expect(await mine()).toMatchObject({ showTimeline: true });
  expect((await storedView(ada, id)).display.layout).toBe("list");
});

test("a display link keeps its layout when the shared view matches it", async ({
  page,
}) => {
  const { key, ada, ben, view } = await seed();
  const { id, version } = await view(ada, "Docks");
  const path = `/teams/${key}/views/${id}`;
  await openSignedIn(page, ben.api, path);
  await button(page, "Timeline").click();
  const mine = async () => (await storedView(ben, id)).personalDisplay;
  await expect.poll(mine).toMatchObject({ showTimeline: true });
  const board = { ...display, layout: "board" as const };
  await ada.api.request(updateViewRoute, {
    params: { id },
    body: { display: board },
  });
  await page.goto(withDraft(path, { version, filter: [], display: board }));
  await expect(button(page, "Board")).toHaveAttribute("aria-pressed", "true");
  await button(page, "Reset").click();
  await expect(button(page, "Timeline")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(await mine()).toMatchObject({ showTimeline: true });
});
