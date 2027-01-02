import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createWorkspaceViewRoute,
  getTaskRoute,
  getWorkspaceViewRoute,
  listStatusesRoute,
  updateTaskRoute,
  updateWorkspaceViewRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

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
  const { api, team, reader, tasks, view } = await seed(titles);
  const { data } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const statusId = data.find(({ type }) => type === "completed")?.id;
  for (const task of [tasks[4], tasks[3]]) {
    const params = { ref: `${task?.identifier}` };
    await api.request(updateTaskRoute, { params, body: { statusId } });
  }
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

test("a view groups by assignee, priority and Project in List and Board", async ({
  page,
}) => {
  const titles = ["Mine old", "Theirs", "Loose", "Mine new"];
  const { api, team, reader, tasks, view } = await seed(titles, []);
  const other = await newReader(api, team, `Aaron ${team.key}`);
  const outcome = async (name: string) => {
    const body = { name, leadTeamId: team.id, teamIds: [team.id] };
    return (await api.request(createOutcomeRoute, { body })).id;
  };
  const zulu = await outcome("Zulu");
  const aardvark = await outcome("Aardvark");
  const mine = { assigneeId: reader.user.id, priority: 1, outcomeId: zulu };
  const theirs = { assigneeId: other.user.id, priority: 3 };
  const moved = { ...theirs, outcomeId: aardvark };
  const changes = [mine, moved, { priority: 0 }, mine];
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
    [
      "Project",
      ["Aardvark", "Zulu", "No project"],
      ["Theirs", "Mine new", "Mine old", "Loose"],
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
  await card.dragTo(column("Zulu"));
  await expect(column("No project")).toContainText("Loose");
  await expect(page.getByRole("alert")).toHaveCount(0);
  for (const [name, target] of [
    ["Priority", "Urgent"],
    ["Assignee", "Aaron"],
  ] as const) {
    await grouping(page, name).click();
    await card.dragTo(column(target));
    await expect(column(target)).toContainText("Loose");
  }
  const params = { ref: `${tasks[2]?.identifier}` };
  await expect
    .poll(() => api.request(getTaskRoute, { params, query: {} }))
    .toMatchObject({ priority: 1, assigneeId: other.user.id, outcomeId: null });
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

  await grouping(page, "Project").click();
  await page.goBack();
  await expect(headings(page)).toHaveText([/^High/]);
  await grouping(page, "Project").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  const elsewhere = await browser.newPage();
  await openSignedIn(elsewhere, reader.api, `/views/${id}`);
  await expect(headings(elsewhere)).toHaveText([/^No project/]);
  await elsewhere.close();
  expect(await stored()).toMatchObject({
    display: { taskGrouping: "priority" },
    personalDisplay: { taskGrouping: "none", groupByProject: true },
  });

  await grouping(page, "Team").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  expect((await stored()).personalDisplay).toEqual({ taskGrouping: "team" });
  for (const [name, saved, heading] of [
    ["Project", { taskGrouping: "none", groupByProject: true }, /^No project/],
    ["Assignee", { taskGrouping: "assignee" }, /^Unassigned/],
  ] as const) {
    await grouping(page, name).click();
    await button(page, "Save").click();
    await expect(button(page, "Save")).toHaveCount(0);
    await page.reload();
    await expect(headings(page)).toHaveText([heading]);
    const { display, personalDisplay } = await stored();
    expect(display).toMatchObject(saved);
    expect("groupByProject" in display).toBe(name === "Project");
    expect(personalDisplay).toEqual({});
  }

  const byProject = { taskGrouping: "none", groupByProject: true } as const;
  const { version, display } = await stored();
  await reader.api.request(updateWorkspaceViewRoute, {
    params: { id },
    headers: { "if-match": `"${version}"` },
    body: {
      display: { ...display, taskGrouping: "none", groupByProject: false },
      personalDisplay: byProject,
      saveTogether: true,
    },
  });
  await page.reload();
  await expect(headings(page)).toHaveText([/^No project/]);
  await expect(button(page, "Save")).toHaveCount(0);
  await grouping(page, "Status type").click();
  await button(page, "Save for me").click();
  await expect(button(page, "Save for me")).toHaveCount(0);
  await grouping(page, "Project").click();
  await button(page, "Save").click();
  await expect(button(page, "Save")).toHaveCount(0);
  expect(await stored()).toMatchObject({
    display: byProject,
    personalDisplay: {},
  });
});
