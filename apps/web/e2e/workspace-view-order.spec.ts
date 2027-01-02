import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createWorkspaceViewRoute,
  getTaskRoute,
  getWorkspaceViewRoute,
  listStatusesRoute,
  type OutcomeId,
  type Project,
  type StatusType,
  type Task,
  updateOutcomeRoute,
  updateTaskRoute,
  updateWorkspaceViewRoute,
  ViewId,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function seed(titles: string[], priorities = [1, 4, 3]) {
  const { api } = await workspace();
  const key = `V${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { name: key, key, visibility: "private" },
  });
  const reader = await newReader(api, team);
  const tasks = [];
  for (const [at, title] of titles.entries()) {
    const body = { projectId: team.id, title, priority: priorities[at] ?? 2 };
    tasks.push((await api.request(createTaskRoute, { body })).task);
  }
  const view = (display: object) =>
    reader.api.request(createWorkspaceViewRoute, {
      body: {
        name: "Ordered",
        shared: true,
        filter: [{ field: "team", operator: "is", values: [team.id] }],
        display,
      },
    });
  return { api, team, reader, view, tasks };
}

async function finish(
  key: Project["key"],
  task: Task | undefined,
  type: StatusType = "completed",
) {
  const { api } = await workspace();
  const { data } = await api.request(listStatusesRoute, { params: { key } });
  const statusId = data.find((status) => status.type === type)?.id;
  const params = { ref: `${task?.identifier}` };
  await api.request(updateTaskRoute, { params, body: { statusId } });
}

const three = ["Order alpha", "Order bravo", "Order cobalt"];
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const rows = (page: Page) => page.getByRole("main").locator("a[data-row]");
const shows = (page: Page, ...titles: string[]) =>
  expect(rows(page)).toHaveText(titles.map((title) => new RegExp(title)));
async function choose(page: Page, ordering: string) {
  await button(page, "Display options").click();
  await page.getByRole("menuitemradio", { name: ordering }).click();
  await page.keyboard.press("Escape");
}
const grouping = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Group by" })
    .getByRole("link", { name, exact: true });

test("a workspace view shows its saved order in List and Board", async ({
  page,
}) => {
  const titles = [...three, "Done early", "Done late"];
  const { team, reader, tasks, view } = await seed(titles);
  for (const task of [tasks[4], tasks[3]]) await finish(team.key, task);
  const { id } = await view({ viewOrdering: "dateCreated" });
  await openSignedIn(page, reader.api, `/views/${id}`);
  for (const layout of ["List", "Board"]) {
    await page.getByRole("link", { name: layout, exact: true }).click();
    await shows(page, "cobalt", "bravo", "alpha", "late", "early");
  }
});

test("a person saves an order for everybody or only for themselves", async ({
  page,
  browser,
}) => {
  const { api, reader, view, tasks } = await seed(three);
  const params = { ref: `${tasks[0]?.identifier}` };
  await api.request(updateTaskRoute, { params, body: { description: "New" } });
  const grouped = { layout: "list", taskGrouping: "team" };
  const { id, filter } = await view(grouped);
  const stored = () =>
    reader.api.request(getWorkspaceViewRoute, { params: { id } });
  const asked = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks?*sort=priority*", async (route) => {
    asked.resolve(route.request());
    await release.promise;
    await route.fallback();
  });
  await openSignedIn(page, reader.api, `/views/${id}`);
  const first = await asked.promise;
  const ended = Promise.race([
    page.waitForEvent("requestfinished", (request) => request === first),
    page.waitForEvent("requestfailed", (request) => request === first),
  ]);
  await choose(page, "Newest created");
  await shows(page, "cobalt", "bravo", "alpha");
  release.resolve();
  await ended;
  await page.unrouteAll({ behavior: "wait" });
  await shows(page, "cobalt", "bravo", "alpha");
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  await page.reload();
  await shows(page, "cobalt", "bravo", "alpha");
  expect(await stored()).toMatchObject({
    filter,
    display: { ...grouped, viewOrdering: "dateCreated" },
    personalDisplay: {},
  });

  await choose(page, "Recently updated");
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  await choose(page, "Priority");
  await choose(page, "Newest created");
  await shows(page, "cobalt", "bravo", "alpha");
  await page.goBack();
  await shows(page, "alpha", "cobalt", "bravo");
  await expect(button(page, "Save for me")).toHaveCount(0);
  expect(await stored()).toMatchObject({
    display: { viewOrdering: "dateCreated" },
    personalDisplay: { viewOrdering: "dateUpdated" },
  });
  const other = await browser.newPage();
  await openSignedIn(other, reader.api, `/views/${id}`);
  await shows(other, "alpha", "cobalt", "bravo");
  await other.close();
  await grouping(page, "Assignee").click();
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  expect(await stored()).toMatchObject({
    display: { taskGrouping: "assignee" },
    personalDisplay: { viewOrdering: "dateUpdated" },
  });
  await choose(page, "Newest created");
  await button(page, "Save").click();
  await expect.poll(async () => (await stored()).personalDisplay).toEqual({});
});

test("an order that meets a newer version says so and saves on the next press", async ({
  page,
}) => {
  const { api, reader, view } = await seed(three);
  const { id } = await view({ layout: "list", taskGrouping: "team" });
  const stored = () => api.request(getWorkspaceViewRoute, { params: { id } });
  const renameByAnother = async () => {
    const { version } = await stored();
    const headers = { "if-match": `"${version}"` };
    const body = { name: `Renamed ${version}` };
    await api.request(updateWorkspaceViewRoute, {
      params: { id },
      headers,
      body,
    });
  };
  let interfere = false;
  await page.route(`**/api/v1/workspace-views/${id}`, async (route) => {
    if (interfere && route.request().method() === "PATCH") {
      interfere = false;
      await renameByAnother();
    }
    await route.fallback();
  });
  await openSignedIn(page, reader.api, `/views/${id}`);
  for (const [ordering, name] of [
    ["Newest created", "Save"],
    ["Recently updated", "Save for me"],
  ] as const) {
    await choose(page, ordering);
    const before = await stored();
    interfere = true;
    await button(page, name).click();
    await expect(page.getByRole("alert")).toHaveText(
      /This view changed meanwhile/,
    );
    expect((await stored()).display).toEqual(before.display);
    await expect(button(page, name)).toBeEnabled();
    await button(page, name).click();
    await expect(button(page, name)).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});

test("a Save that fails changes nothing and the next press saves", async ({
  page,
}) => {
  const { reader, view } = await seed(three);
  const grouped = { layout: "list", taskGrouping: "team" };
  const { id, version, filter } = await view(grouped);
  const headers = { "if-match": `"${version}"` };
  const other = { fieldPriority: false };
  const body = {
    personalDisplay: { viewOrdering: "dateCreated" as const, ...other },
  };
  const params = { id };
  const before = await reader.api.request(updateWorkspaceViewRoute, {
    params,
    headers,
    body,
  });
  const stored = () => reader.api.request(getWorkspaceViewRoute, { params });
  const urgent = { field: "priority", operator: "is", values: ["1"] };
  const draft = { filter: [urgent], removeFields: [], version };
  const link = encodeURIComponent(JSON.stringify(draft));
  await openSignedIn(page, reader.api, `/views/${id}?draft=${link}`);
  await choose(page, "Priority");
  await grouping(page, "Assignee").click();
  let writes = 0;
  await page.route(`**/api/v1/workspace-views/${id}`, (route) =>
    route.request().method() === "PATCH" && ++writes === 1
      ? route.fulfill({ status: 503 })
      : route.fallback(),
  );
  await button(page, "Save").click();
  await expect(page.getByRole("alert")).toBeVisible();
  expect(await stored()).toEqual(before);
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  const saved = await stored();
  expect(saved.filter).toEqual([...filter, urgent]);
  expect(saved.display.taskGrouping).toBe("assignee");
  expect(saved.personalDisplay).toEqual(other);
  expect(writes).toBe(2);
});

test("a Save keeps the other choices that the person saved elsewhere", async ({
  page,
}) => {
  const { reader, view } = await seed(three);
  const { id, version } = await view({ layout: "list", taskGrouping: "team" });
  const params = { id };
  await openSignedIn(page, reader.api, `/views/${id}`);
  await shows(page, "alpha", "cobalt", "bravo");
  await choose(page, "Newest created");
  await shows(page, "cobalt", "bravo", "alpha");
  const saveElsewhere = (personalDisplay: object, version: number) =>
    reader.api.request(updateWorkspaceViewRoute, {
      params,
      headers: { "if-match": `"${version}"` },
      body: { personalDisplay },
    });
  const personalDisplay = { fieldPriority: false };
  await saveElsewhere(personalDisplay, version);
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes += 1;
  });
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  const saved = await reader.api.request(getWorkspaceViewRoute, { params });
  expect(saved.display.viewOrdering).toBe("dateCreated");
  expect(saved.personalDisplay).toEqual(personalDisplay);
  expect(writes).toBe(1);

  await grouping(page, "Priority").click();
  await expect(button(page, "Save")).toBeVisible();
  const order = { viewOrdering: "dateUpdated" };
  await saveElsewhere(order, saved.version);
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  const regrouped = await reader.api.request(getWorkspaceViewRoute, { params });
  expect(regrouped.display).toMatchObject({
    viewOrdering: "dateCreated",
    taskGrouping: "priority",
  });
  expect(regrouped.personalDisplay).toMatchObject({
    ...personalDisplay,
    ...order,
  });
  expect(writes).toBe(2);
});

test("51 tied tasks page without gaps in both directions", async ({ page }) => {
  const titles = Array.from({ length: 51 }, (_, at) => `Tie ${at}`);
  const { reader, view } = await seed(titles, []);
  const { id } = await view({ layout: "list", taskGrouping: "team" });
  await openSignedIn(page, reader.api, `/views/${id}`);
  const everyPage = async () => {
    await expect(rows(page)).toHaveCount(50);
    await button(page, "Load more").click();
    await expect(rows(page)).toHaveCount(51);
    return rows(page).first().textContent();
  };
  const first = await everyPage();
  await button(page, "Display options").click();
  await page.getByRole("menuitem", { name: /priority first/ }).click();
  expect(await everyPage()).not.toBe(first);
});

const headings = (page: Page) =>
  page.getByRole("main").getByRole("heading", { level: 2 });

test("a view groups by assignee and priority in List and Board", async ({
  page,
}) => {
  const titles = ["Mine old", "Theirs", "Loose", "Mine new"];
  const { api, team, reader, tasks, view } = await seed(titles, []);
  const other = await newReader(api, team, `Aaron ${team.key}`);
  const mine = { assigneeId: reader.user.id, priority: 1 };
  const theirs = { assigneeId: other.user.id, priority: 3 };
  const changes = [mine, theirs, { priority: 0 }, mine];
  for (const [at, body] of changes.entries()) {
    const params = { ref: `${tasks[at]?.identifier}` };
    await api.request(updateTaskRoute, { params, body });
  }
  const { id } = await view({ viewOrdering: "dateCreated" });
  await page.setViewportSize({ width: 2400, height: 900 });
  await openSignedIn(page, reader.api, `/views/${id}`);
  const inOrder = ["Mine new", "Mine old", "Theirs", "Loose"];
  for (const [name, groups, shown, columns = groups] of [
    ["Assignee", [reader.user.displayName, "Aaron", "Unassigned"], inOrder],
    [
      "Priority",
      ["Urgent", "Medium", "No priority"],
      inOrder,
      ["Urgent", "High", "Medium", "Low", "No priority"],
    ],
  ] as const) {
    await grouping(page, name).click();
    for (const [layout, expected] of [
      ["List", groups],
      ["Board", columns],
    ] as const) {
      await page.getByRole("link", { name: layout, exact: true }).click();
      await expect(headings(page)).toHaveText(
        expected.map((group) => new RegExp(`^${group}`)),
      );
      await shows(page, ...shown);
    }
  }
  const card = page.getByRole("main").locator("[data-row]", {
    hasText: "Loose",
  });
  const column = (name: string) =>
    page.getByRole("region", { name: new RegExp(`^${name}`) });
  for (const [name, target] of [
    ["Priority", "Urgent"],
    ["Assignee", "Aaron"],
  ] as const) {
    await grouping(page, name).click();
    await expect(
      page.getByRole("main").getByRole("listitem").filter({ hasText: "Loose" }),
    ).toHaveAttribute("draggable", "true");
    await card.dragTo(column(target));
    await expect(column(target)).toContainText("Loose");
  }
  await expect(column("Unassigned")).toBeVisible();
  const params = { ref: `${tasks[2]?.identifier}` };
  await expect
    .poll(() => api.request(getTaskRoute, { params, query: {} }))
    .toMatchObject({ priority: 1, assigneeId: other.user.id });
});

test("a grouping adds a second page to its groups and is saved", async ({
  page,
  browser,
}) => {
  const titles = Array.from({ length: 51 }, (_, at) => `Page ${at}`);
  const { reader, view } = await seed(titles, []);
  const grouped = { layout: "list", taskGrouping: "team" };
  const { id } = await view(grouped);
  const stored = () =>
    reader.api.request(getWorkspaceViewRoute, { params: { id } });
  await openSignedIn(page, reader.api, `/views/${id}`);
  await grouping(page, "Priority").click();
  await page.reload();
  await expect(headings(page)).toHaveText([/High.*Loaded 50$/]);
  await expect(button(page, "Save for me")).toBeVisible();
  await button(page, "Load more").click();
  await expect(headings(page)).toHaveText([/^High\s*51$/]);
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  await page.reload();
  await expect(headings(page)).toHaveText([/High/]);
  expect(await stored()).toMatchObject({
    display: { taskGrouping: "priority" },
    personalDisplay: {},
  });

  await grouping(page, "Assignee").click();
  await page.goBack();
  await expect(headings(page)).toHaveText([/^High/]);
  await grouping(page, "Assignee").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  const elsewhere = await browser.newPage();
  await openSignedIn(elsewhere, reader.api, `/views/${id}`);
  await expect(headings(elsewhere)).toHaveText([/^Unassigned/]);
  await elsewhere.close();
  expect(await stored()).toMatchObject({
    display: { taskGrouping: "priority" },
    personalDisplay: { taskGrouping: "assignee" },
  });

  await grouping(page, "Team").click();
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  expect(await stored()).toMatchObject({
    display: { taskGrouping: "team" },
    personalDisplay: {},
  });
});

const byProject = { taskGrouping: "none", groupByProject: true } as const;
const ungrouped = { taskGrouping: "none", groupByProject: false } as const;
async function openGrouped(page: Page, shared: object, own = {}) {
  const { api, team, reader, view } = await seed(["Lantern"]);
  const other = await newReader(api, team);
  const { id, version } = await view({ layout: "list", ...shared });
  await reader.api.request(updateWorkspaceViewRoute, {
    params: { id },
    headers: { "if-match": `"${version}"` },
    body: { personalDisplay: { fieldTimeInStatus: false, ...own } },
  });
  await openSignedIn(page, reader.api, `/views/${id}`);
  await shows(page, "Lantern");
  const stored = (by = reader) =>
    by.api.request(getWorkspaceViewRoute, { params: { id } });
  return { id, other, stored };
}

for (const [title, shared, own] of [
  ["by project", byProject, {}],
  [
    "by project and by team for the person",
    byProject,
    { taskGrouping: "team" },
  ],
  [
    "by nothing and by team for the person",
    ungrouped,
    { taskGrouping: "team" },
  ],
] as const)
  test(`a view grouped ${title} is saved by status type for everyone`, async ({
    page,
    browser,
  }) => {
    const { id, other, stored } = await openGrouped(page, shared, own);
    await expect(button(page, "Save")).toHaveCount(0);
    await grouping(page, "Status type").click();
    await button(page, "Save").click();
    await expect(button(page, "Save")).toHaveCount(0);
    await page.reload();
    await expect(grouping(page, "Status type")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(button(page, "Save")).toHaveCount(0);
    const saved = await stored();
    expect(saved.display).toMatchObject({ taskGrouping: "statusType" });
    expect(saved.display).not.toHaveProperty("groupByProject");
    expect(saved.personalDisplay).toEqual({ fieldTimeInStatus: false });
    expect(await stored(other)).toMatchObject({
      display: saved.display,
      personalDisplay: {},
    });
    const elsewhere = await browser.newPage();
    await openSignedIn(elsewhere, other.api, `/views/${id}`);
    await expect(grouping(elsewhere, "Status type")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await elsewhere.close();
  });

test("a grouping by project stays for the others and with a new order", async ({
  page,
}) => {
  const { stored } = await openGrouped(page, byProject);
  await choose(page, "Newest created");
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  const ordered = await stored();
  expect(ordered).toMatchObject({
    display: { ...byProject, viewOrdering: "dateCreated" },
    personalDisplay: { fieldTimeInStatus: false },
  });
  for (const [name, taskGrouping] of [
    ["Team", "team"],
    ["Status type", "statusType"],
  ] as const) {
    await grouping(page, name).click();
    await button(page, "Save for me").click();
    await expect(button(page, "Save for me")).toHaveCount(0);
    const saved = await stored();
    expect(saved.display).toEqual(ordered.display);
    expect(saved.personalDisplay).toEqual({
      fieldTimeInStatus: false,
      taskGrouping,
    });
  }
});

for (const [title, shared, first, then, left, group, saved] of [
  ["from", byProject, "Team", "Status type", "team", "statusType", {}],
  [
    "to",
    { taskGrouping: "team" },
    "Priority",
    "Project",
    "priority",
    "project",
    byProject,
  ],
] as const)
  test(`a grouping chosen on the way ${title} project while another one saves stays unsaved`, async ({
    page,
  }) => {
    const { id, stored } = await openGrouped(page, shared);
    await grouping(page, first).click();
    const save = await holdNextSave(page, id);
    await button(page, "Save").click();
    await save.asked;
    await grouping(page, then).click();
    await expect(page).toHaveURL(`/views/${id}?group=${group}`);
    save.release();
    await expect(button(page, "Save")).toBeEnabled();
    await expect(page).toHaveURL(`/views/${id}?group=${group}`);
    expect((await stored()).display).toMatchObject({ taskGrouping: left });
    await button(page, "Save").click();
    await expect(button(page, "Save")).toHaveCount(0);
    const { display } = await stored();
    expect(display).toMatchObject({ taskGrouping: group, ...saved });
    expect(display.groupByProject).toBe(saved === byProject || undefined);
  });

async function seedProjects(titles: string[], links: [string, number[]][]) {
  const seeded = await seed(titles, []);
  const { api, team, tasks } = seeded;
  const ids: OutcomeId[] = [];
  for (const [name, members] of links) {
    const { id } = await api.request(createOutcomeRoute, {
      body: { name, leadTeamId: team.id },
    });
    ids.push(id);
    for (const at of members)
      await api.request(updateTaskRoute, {
        params: { ref: `${tasks[at]?.identifier}` },
        body: { outcomeId: id },
      });
  }
  return { ...seeded, ids };
}

test("a view groups by project in List and Board and follows a new name", async ({
  page,
}) => {
  const { api, reader, view, ids } = await seedProjects(
    ["Loose", "Beacon old", "Anchor only", "Beacon new"],
    [
      ["Beacon", [1, 3]],
      ["Anchor", [2]],
      ["Empty", []],
    ],
  );
  const [beacon, anchor] = ids.map((id) => ({ id }));
  if (!beacon || !anchor) throw new Error("The projects are missing.");
  await api.request(archiveOutcomeRoute, { params: anchor });
  const { id } = await view({ viewOrdering: "dateCreated" });
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 800 });
  await openSignedIn(page, reader.api, `/views/${id}`);
  await grouping(page, "Project").click();
  for (const layout of ["List", "Board"]) {
    await page.getByRole("link", { name: layout, exact: true }).click();
    await expect(headings(page)).toHaveText([
      /^Anchor\s*1$/,
      /^Beacon\s*2$/,
      /^No project\s*1$/,
    ]);
    await shows(page, "Anchor only", "Beacon new", "Beacon old", "Loose");
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
  }
  await expect(page.locator('[draggable="true"]')).toHaveCount(0);
  await api.request(updateOutcomeRoute, {
    params: beacon,
    headers: {},
    body: { name: "Zenith" },
  });
  await page.clock.fastForward(30_000);
  await expect(headings(page)).toHaveText([
    /^Anchor/,
    /^Zenith/,
    /^No project/,
  ]);
});

test("a grouping by project waits for the names and offers another try", async ({
  page,
}) => {
  const { reader, view } = await seedProjects(["Lantern"], [["Beacon", [0]]]);
  const { id } = await view({ layout: "list", ...byProject });
  const names = "**/api/v1/outcomes?*archived=true*";
  await page.route(names, (route) => route.fulfill({ status: 403 }));
  await openSignedIn(page, reader.api, `/views/${id}`);
  await expect(button(page, "Try again")).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await page.unroute(names);
  await button(page, "Try again").click();
  await expect(headings(page)).toHaveText([/^Beacon/]);
});

test("project groups keep their names and order when the names cannot be read again", async ({
  page,
}) => {
  const { reader, view, ids } = await seedProjects(
    ["In beacon", "In anchor", "Loose"],
    [
      ["Beacon", [0]],
      ["Anchor", [1]],
      ["Retired", []],
    ],
  );
  const [, , retired] = ids;
  if (!retired) throw new Error("The projects are missing.");
  const { id, version } = await view({ layout: "list", ...byProject });
  await reader.api.request(updateWorkspaceViewRoute, {
    params: { id },
    headers: { "if-match": `"${version}"` },
    body: {
      filter: [{ field: "project", operator: "isNot", values: [retired] }],
    },
  });
  await page.clock.install();
  await openSignedIn(page, reader.api, `/views/${id}`);
  const groups = [/^Anchor\s*1$/, /^Beacon\s*1$/, /^No project\s*1$/];
  await expect(headings(page)).toHaveText(groups);
  const condition = page.getByRole("main").getByText(/^(Retired|…)$/);
  await expect(condition).toHaveText("Retired");
  await page.route("**/api/v1/outcomes?*", (route) =>
    route.fulfill({ status: 503 }),
  );
  await page.clock.fastForward(30_000);
  await expect(condition).toHaveText("…", { timeout: 15_000 });
  await expect(headings(page)).toHaveText(groups);
  await shows(page, "In anchor", "In beacon", "Loose");
});

test("task changes read the project names again only for a project the page does not know", async ({
  page,
}) => {
  const { api, team, reader, view, tasks, ids } = await seedProjects(
    ["Lantern", "Harbor"],
    [["Beacon", [0]]],
  );
  const [lantern, harbor] = tasks.map(({ identifier }) => ({
    ref: identifier,
  }));
  const [beacon] = ids.map((id) => ({ id }));
  if (!lantern || !harbor || !beacon) throw new Error("The seed is missing.");
  const { id } = await view({ layout: "list", ...byProject });
  const reads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/outcomes?")) reads.push(request.url());
  });
  await page.clock.install();
  await openSignedIn(page, reader.api, `/views/${id}`);
  await expect(headings(page)).toHaveText([/^Beacon/, /^No project/]);
  const change = async (body: object, seconds: number) => {
    await api.request(updateTaskRoute, { params: lantern, body });
    await page.clock.fastForward(seconds * 1000);
  };
  for (const title of ["Lantern one", "Lantern two"]) {
    await change({ title }, 5);
    await shows(page, title, "Harbor");
  }
  expect(reads).toHaveLength(2);

  const { id: outcomeId } = await api.request(createOutcomeRoute, {
    body: { name: "Anchor", leadTeamId: team.id },
  });
  await api.request(updateTaskRoute, { params: harbor, body: { outcomeId } });
  await page.clock.fastForward(5_000);
  await expect(headings(page)).toHaveText([/^Anchor/, /^Beacon/]);
  expect(reads).toHaveLength(4);

  await api.request(updateOutcomeRoute, {
    params: beacon,
    headers: {},
    body: { name: "Zenith" },
  });
  await change({ title: "Lantern three" }, 20);
  await shows(page, "Harbor", "Lantern three");
  await page.clock.fastForward(10_000);
  await expect(headings(page)).toHaveText([/^Anchor/, /^Zenith/]);
});

test("a grouping by project pages, is saved and copied, and a person returns to it", async ({
  page,
}) => {
  const titles = Array.from({ length: 51 }, (_, at) => `Page ${at}`);
  const { reader, view } = await seedProjects(titles, [
    ["Anchor", [0]],
    ["Beacon", [50]],
  ]);
  const { id } = await view({
    layout: "list",
    taskGrouping: "team",
    viewOrdering: "dateCreated",
  });
  const stored = (at = id) =>
    reader.api.request(getWorkspaceViewRoute, { params: { id: at } });
  await openSignedIn(page, reader.api, `/views/${id}`);
  await grouping(page, "Project").click();
  await expect(headings(page)).toHaveText([
    /^Beacon\s*Loaded 1$/,
    /^No project\s*Loaded 49$/,
  ]);
  await button(page, "Load more").click();
  const all = [/^Anchor\s*1$/, /^Beacon\s*1$/, /^No project\s*49$/];
  await expect(headings(page)).toHaveText(all);
  await expect(rows(page).first()).toBeFocused();
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  await page.reload();
  await expect(headings(page)).toHaveText([/^Beacon/, /^No project/]);
  await expect(grouping(page, "Project")).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(await stored()).toMatchObject({
    display: byProject,
    personalDisplay: {},
  });

  await grouping(page, "Team").click();
  await button(page, "Reset").click();
  await expect(headings(page)).toHaveText([/^Beacon/, /^No project/]);
  await grouping(page, "Team").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  expect((await stored()).personalDisplay).toEqual({ taskGrouping: "team" });
  await grouping(page, "Project").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  await expect(headings(page)).toHaveText([/^Beacon/, /^No project/]);
  expect(await stored()).toMatchObject({ version: 2, personalDisplay: {} });

  await button(page, "Save as new view").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("By project");
  await dialog.getByRole("button", { name: "Save as new view" }).click();
  await expect(page.getByRole("heading", { name: "By project" })).toBeVisible();
  await expect(headings(page)).toHaveText([/^Beacon/, /^No project/]);
  const copy = ViewId.parse(new URL(page.url()).pathname.split("/").at(-1));
  expect(copy).not.toBe(id);
  expect((await stored(copy)).display).toMatchObject(byProject);
});

async function chooseCompleted(page: Page, name: "All" | "None") {
  await button(page, "Display options").click();
  await page
    .getByRole("group", { name: "Completed tasks" })
    .getByRole("menuitemradio", { name })
    .click();
  await page.keyboard.press("Escape");
}

test("a view without completed tasks pages and groups only open ones", async ({
  page,
}) => {
  const open = Array.from({ length: 51 }, (_, at) => `Open ${at}`);
  const titles = ["Closed done", "Closed canceled", ...open];
  const { team, reader, tasks, view } = await seed(titles, [1, 1]);
  await finish(team.key, tasks[0]);
  await finish(team.key, tasks[1], "canceled");
  const { id, version, filter } = await view({
    layout: "list",
    taskGrouping: "team",
    showCompletedTasks: "none",
  });
  const draftOf = (field: string, operator: string, value: string) => {
    const condition = { field, operator, values: [value] };
    const draft = { filter: [condition], removeFields: [], version };
    return `/views/${id}?draft=${encodeURIComponent(JSON.stringify(draft))}`;
  };
  const closed = rows(page).filter({ hasText: "Closed" });
  await openSignedIn(page, reader.api);
  for (const path of [`/views/${id}`, draftOf("priority", "isNot", "4")]) {
    await page.goto(path);
    await expect(rows(page)).toHaveCount(50);
    await expect(closed).toHaveCount(0);
    await button(page, "Load more").click();
    await expect(rows(page)).toHaveCount(51);
    await expect(closed).toHaveCount(0);
    await expect(button(page, "Load more")).toHaveCount(0);
    await grouping(page, "Status type").click();
    for (const layout of ["List", "Board"]) {
      await page.getByRole("link", { name: layout, exact: true }).click();
      await expect(rows(page).first()).toBeVisible();
      await expect(closed).toHaveCount(0);
      await expect(
        headings(page).filter({ hasText: /^(Done|Canceled)/ }),
      ).toHaveCount(0);
    }
  }
  await page.goto(draftOf("statusType", "is", "completed"));
  for (const group of ["Team", "Status type"]) {
    await grouping(page, group).click();
    await expect(page.getByText("No tasks match")).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
  }
  const params = { id };
  const stored = await reader.api.request(getWorkspaceViewRoute, { params });
  expect(stored.filter).toEqual(filter);
});

test("completed tasks are hidden, saved and copied without the person's own order", async ({
  page,
}) => {
  const { team, reader, tasks, view } = await seed(three);
  await finish(team.key, tasks[0]);
  const { id, version } = await view({ layout: "list", taskGrouping: "team" });
  const params = { id };
  const own = { viewOrdering: "dateCreated" } as const;
  await reader.api.request(updateWorkspaceViewRoute, {
    params,
    headers: { "if-match": `"${version}"` },
    body: { personalDisplay: own },
  });
  const stored = () => reader.api.request(getWorkspaceViewRoute, { params });
  const all = ["cobalt", "bravo", "alpha"];
  const open = ["cobalt", "bravo"];
  await openSignedIn(page, reader.api, `/views/${id}`);
  await shows(page, ...all);
  await chooseCompleted(page, "None");
  await shows(page, ...open);
  await page.goBack();
  await shows(page, ...all);
  await page.goForward();
  await page.reload();
  await shows(page, ...open);
  await button(page, "Reset").click();
  await shows(page, ...all);
  await expect(page).toHaveURL(`/views/${id}`);

  await chooseCompleted(page, "None");
  const before = await stored();
  let writes = 0;
  await page.route(`**/api/v1/workspace-views/${id}`, (route) =>
    route.request().method() === "PATCH" && ++writes === 1
      ? route.fulfill({ status: 503 })
      : route.fallback(),
  );
  await button(page, "Save").click();
  await expect(page.getByRole("alert")).toBeVisible();
  await shows(page, ...open);
  expect(await stored()).toEqual(before);
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  await expect(page).toHaveURL(`/views/${id}`);
  expect(writes).toBe(2);
  const saved = await stored();
  expect(saved.display).toEqual({
    ...before.display,
    showCompletedTasks: "none",
  });
  expect(saved.personalDisplay).toEqual(before.personalDisplay);

  await chooseCompleted(page, "All");
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  await page.reload();
  await shows(page, ...all);
  expect(await stored()).toMatchObject({
    display: { showCompletedTasks: "none" },
    personalDisplay: { ...own, showCompletedTasks: "all" },
  });

  await chooseCompleted(page, "None");
  await button(page, "Save as new view").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("Open work");
  await dialog.getByRole("button", { name: "Save as new view" }).click();
  await expect(page.getByRole("heading", { name: "Open work" })).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(id));
  await expect(page).not.toHaveURL(/completed/);
  await shows(page, ...open);
  await choose(page, "Recently finished");
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).first()).toHaveText(/alpha/);
});

for (const name of ["Save", "Save for me"])
  test(`${name} leaves completed tasks that are shown again meanwhile unsaved`, async ({
    page,
  }) => {
    const { team, reader, tasks, view } = await seed(three);
    await finish(team.key, tasks[0]);
    const { id } = await view({ layout: "list", taskGrouping: "team" });
    const path = `/views/${id}`;
    await openSignedIn(page, reader.api, path);
    await chooseCompleted(page, "None");
    await shows(page, "cobalt", "bravo");
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(`**/api/v1/workspace-views/${id}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      const response = await fetchFromItsOwnAddress(route, page.context());
      asked.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await button(page, name).click();
      await asked.promise;
      await chooseCompleted(page, "All");
      await expect(page).toHaveURL(`${path}?completed=all`);
    } finally {
      release.resolve();
    }
    const expectUnsaved = async () => {
      await expect(button(page, name)).toBeEnabled();
      await expect(page).toHaveURL(`${path}?completed=all`);
      await shows(page, "alpha", "cobalt", "bravo");
    };
    await expectUnsaved();
    await page.goBack();
    await shows(page, "cobalt", "bravo");
    await expect(button(page, name)).toHaveCount(0);
    await page.goForward();
    await page.reload();
    await expectUnsaved();
    await button(page, name).click();
    await expect(button(page, name)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await shows(page, "alpha", "cobalt", "bravo");
  });

const property = (page: Page, name: string) =>
  page
    .getByRole("group", { name: "Display properties" })
    .getByRole("menuitemcheckbox", { name, exact: true });
async function toggle(page: Page, ...names: string[]) {
  await button(page, "Display options").click();
  for (const name of names) await property(page, name).click();
  await page.keyboard.press("Escape");
}
async function showsFields(page: Page, priority: boolean, time: boolean) {
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "Lantern" })).toBeVisible();
  await expect(
    main.getByRole("button", { name: "Priority: Urgent", exact: true }),
  ).toBeVisible({ visible: priority });
  await expect(main.getByText(/^In this status since /)).toBeVisible({
    visible: time,
  });
}

test("the priority and time in status are hidden, saved and copied", async ({
  page,
}) => {
  const { reader, view } = await seed(["Lantern"]);
  const { id, version } = await view({
    layout: "list",
    taskGrouping: "team",
    fieldParent: false,
  });
  const params = { id };
  const own = { viewOrdering: "dateCreated" } as const;
  await reader.api.request(updateWorkspaceViewRoute, {
    params,
    headers: { "if-match": `"${version}"` },
    body: { personalDisplay: own },
  });
  const stored = () => reader.api.request(getWorkspaceViewRoute, { params });
  await openSignedIn(page, reader.api, `/views/${id}`);
  await showsFields(page, true, true);
  await toggle(page, "Priority");
  await showsFields(page, false, true);
  await toggle(page, "Time in status");
  await showsFields(page, false, false);
  await page.getByRole("link", { name: "Board", exact: true }).click();
  await showsFields(page, false, false);
  await page.goBack();
  await page.goBack();
  await showsFields(page, false, true);
  await page.goForward();
  await page.reload();
  await showsFields(page, false, false);
  await button(page, "Reset").click();
  await showsFields(page, true, true);
  await expect(page).toHaveURL(`/views/${id}`);
  await toggle(page, "Priority", "Priority");
  await expect(page).toHaveURL(`/views/${id}`);
  await expect(button(page, "Save")).toHaveCount(0);

  await toggle(page, "Priority");
  const before = await stored();
  let writes = 0;
  await page.route(`**/api/v1/workspace-views/${id}`, (route) =>
    route.request().method() === "PATCH" && ++writes === 1
      ? route.fulfill({ status: 503 })
      : route.fallback(),
  );
  await button(page, "Save").click();
  await expect(page.getByRole("alert")).toBeVisible();
  await showsFields(page, false, true);
  expect(await stored()).toEqual(before);
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  await expect(page).toHaveURL(`/views/${id}`);
  await showsFields(page, false, true);
  const saved = await stored();
  expect(saved.display).toEqual({ ...before.display, fieldPriority: false });
  expect(saved.personalDisplay).toEqual(before.personalDisplay);

  await toggle(page, "Priority", "Time in status");
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  await page.reload();
  await showsFields(page, true, false);
  const mine = await stored();
  expect(mine.display).toEqual(saved.display);
  expect(mine.personalDisplay).toMatchObject({
    ...own,
    fieldPriority: true,
    fieldTimeInStatus: false,
  });

  await toggle(page, "Priority");
  await button(page, "Save as new view").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("With times");
  await dialog.getByRole("button", { name: "Save as new view" }).click();
  await expect(page.getByRole("heading", { name: "With times" })).toBeVisible();
  await expect(page).not.toHaveURL(new RegExp(`${id}|fields`));
  await showsFields(page, false, false);
  const copyId = ViewId.parse(new URL(page.url()).pathname.split("/").at(-1));
  const copy = await reader.api.request(getWorkspaceViewRoute, {
    params: { id: copyId },
  });
  expect(copy.display).toMatchObject({
    fieldPriority: false,
    fieldTimeInStatus: false,
  });
  expect(copy.personalDisplay).toEqual({});
});

async function holdNextSave(page: Page, id: string, refused = false) {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  await page.route(`**/api/v1/workspace-views/${id}`, async (route) => {
    if (held || route.request().method() !== "PATCH") return route.fallback();
    held = true;
    const response = refused
      ? { status: 503 }
      : { response: await fetchFromItsOwnAddress(route, page.context()) };
    asked.resolve();
    await release.promise;
    await route.fulfill(response);
  });
  return { asked: asked.promise, release: release.resolve };
}
const withFields = (path: string, fields: object) =>
  `${path}&fields=${encodeURIComponent(JSON.stringify(fields))}`;

async function openWithOwnTime(page: Page) {
  const { reader, view } = await seed(["Lantern"]);
  const { id, version } = await view({ layout: "list", taskGrouping: "team" });
  await reader.api.request(updateWorkspaceViewRoute, {
    params: { id },
    headers: { "if-match": `"${version}"` },
    body: { personalDisplay: { fieldTimeInStatus: false } },
  });
  const path = `/views/${id}?layout=board`;
  await openSignedIn(page, reader.api, path);
  await showsFields(page, true, false);
  await toggle(page, "Priority");
  return { id, path };
}

for (const name of ["Save", "Save for me"]) {
  test(`${name} leaves only newer properties in the link`, async ({ page }) => {
    const { id, path } = await openWithOwnTime(page);
    const first = await holdNextSave(page, id);
    try {
      await button(page, name).click();
      await first.asked;
      await toggle(page, "Time in status", "Time in status");
      await showsFields(page, false, false);
    } finally {
      first.release();
    }
    await expect(button(page, name)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await showsFields(page, false, false);

    await toggle(page, "Time in status");
    const second = await holdNextSave(page, id);
    try {
      await button(page, name).click();
      await second.asked;
      await toggle(page, "Time in status", "Priority");
      await showsFields(page, true, false);
    } finally {
      second.release();
    }
    await expect(button(page, name)).toBeEnabled();
    const newer = { fieldPriority: true, fieldTimeInStatus: false };
    await expect(page).toHaveURL(withFields(path, newer));
    await page.goBack();
    await showsFields(page, false, false);
    await page.goForward();
    await page.reload();
    await showsFields(page, true, false);
    await button(page, name).click();
    await expect(button(page, name)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await showsFields(page, true, false);
  });

  test(`${name} that fails leaves only unsaved properties in the link`, async ({
    page,
  }) => {
    const { id, path } = await openWithOwnTime(page);
    const first = await holdNextSave(page, id, true);
    try {
      await button(page, name).click();
      await first.asked;
      await toggle(page, "Priority", "Time in status");
      await showsFields(page, true, true);
    } finally {
      first.release();
    }
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page).toHaveURL(withFields(path, { fieldTimeInStatus: true }));
    await page.reload();
    await showsFields(page, true, true);

    const second = await holdNextSave(page, id, true);
    try {
      await button(page, name).click();
      await second.asked;
      await toggle(page, "Time in status");
      await showsFields(page, true, false);
    } finally {
      second.release();
    }
    await expect(button(page, name)).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await showsFields(page, true, false);
  });
}

for (const [title, fields, time] of [
  ["a property of the wrong type", { fieldPriority: "yes" }, true],
  [
    "an unknown property",
    { fieldColor: false, fieldTimeInStatus: false },
    false,
  ],
] as const)
  test(`a link with ${title} keeps the saved priority`, async ({ page }) => {
    const { reader, view } = await seed(["Lantern"]);
    const { id } = await view({
      layout: "list",
      taskGrouping: "team",
      fieldPriority: false,
    });
    const path = `/views/${id}?layout=list`;
    await openSignedIn(page, reader.api, withFields(path, fields));
    await showsFields(page, false, time);
    await expect(button(page, "Save")).toHaveCount(time ? 0 : 1);
    await toggle(page, "Priority");
    await button(page, "Save").click();
    await expect(button(page, "Save")).toHaveCount(0);
    await expect(page).toHaveURL(path);
    await showsFields(page, true, time);
  });

test("late and failed reads of completed tasks do not reach a view without them", async ({
  page,
}) => {
  const { team, reader, tasks, view } = await seed(three);
  await finish(team.key, tasks[0]);
  const { id } = await view({ layout: "list", taskGrouping: "team" });
  const asked = Promise.withResolvers<unknown>();
  const release = Promise.withResolvers<void>();
  const typesRead = (url: URL) =>
    url.pathname === "/api/v1/tasks" && url.searchParams.getAll("statusType");
  await page.route(
    (url) => typesRead(url) && !url.searchParams.has("statusType"),
    async (route) => {
      asked.resolve(route.request());
      await release.promise;
      await route.fallback();
    },
  );
  await openSignedIn(page, reader.api, `/views/${id}`);
  const first = await asked.promise;
  const ended = Promise.race([
    page.waitForEvent("requestfinished", (request) => request === first),
    page.waitForEvent("requestfailed", (request) => request === first),
  ]);
  await chooseCompleted(page, "None");
  await shows(page, "cobalt", "bravo");
  release.resolve();
  await ended;
  await page.unrouteAll({ behavior: "wait" });
  await shows(page, "cobalt", "bravo");

  await page.route(
    (url) => String(typesRead(url)) === "completed",
    (route) => route.fulfill({ status: 503 }),
  );
  await grouping(page, "Status type").click();
  await shows(page, "cobalt", "bravo");
  await page.reload();
  await shows(page, "cobalt", "bravo");
});

test("a task that is finished leaves a view without completed tasks until Undo", async ({
  page,
}) => {
  const { reader, view } = await seed(three);
  const { id } = await view({
    layout: "list",
    taskGrouping: "team",
    showCompletedTasks: "none",
  });
  await openSignedIn(page, reader.api, `/views/${id}`);
  for (const group of ["Team", "Status type"]) {
    await grouping(page, group).click();
    await shows(page, "alpha", "cobalt", "bravo");
    await rows(page).first().focus();
    await page.keyboard.press("s");
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
    await shows(page, "cobalt", "bravo");
    await expect(rows(page).first()).toBeFocused();
    await page.keyboard.press("Control+z");
    await shows(page, "alpha", "cobalt", "bravo");
  }
});

for (const [showCompletedTasks, invalid] of [
  ["all", "later"],
  ["none", "true"],
] as const)
  test(`a link with an unknown choice of completed tasks keeps the saved ${showCompletedTasks}`, async ({
    page,
  }) => {
    const { team, reader, tasks, view } = await seed(three);
    await finish(team.key, tasks[0]);
    const saved = { layout: "list", taskGrouping: "team", showCompletedTasks };
    const { id, display } = await view(saved);
    const shown = ["alpha", "cobalt", "bravo"].slice(
      showCompletedTasks === "all" ? 0 : 1,
    );
    const writes: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH") writes.push(request.postDataJSON());
    });
    const link = `/views/${id}?completed=${invalid}&source=mail`;
    await openSignedIn(page, reader.api, link);
    await shows(page, ...shown);
    await expect(button(page, "Save")).toHaveCount(0);
    await grouping(page, "Priority").click();
    await expect(button(page, "Save for me")).toBeVisible();
    await page.goBack();
    await expect(button(page, "Save for me")).toHaveCount(0);
    await shows(page, ...shown);
    await page.goForward();
    await button(page, "Save for me").click();
    await expect(button(page, "Save for me")).toHaveCount(0);
    await grouping(page, "Assignee").click();
    await button(page, "Save").click();
    await expect(button(page, "Save")).toHaveCount(0);
    await shows(page, ...shown);
    await expect(page).toHaveURL(`/views/${id}?source=mail`);
    const taskGrouping = "assignee";
    expect(writes).toEqual([
      { personalDisplay: { taskGrouping: "priority" } },
      {
        personalDisplay: { taskGrouping },
        saveTogether: true,
        display: { ...display, taskGrouping },
      },
    ]);
  });
