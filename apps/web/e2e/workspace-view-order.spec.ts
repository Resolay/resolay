import {
  createProjectRoute,
  createTaskRoute,
  createWorkspaceViewRoute,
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
  expect(saved.personalDisplay).toEqual(other);
  expect(writes).toBe(2);
});

test("a Save of an order keeps the other choices that the person saved elsewhere", async ({
  page,
}) => {
  const { reader, view } = await seed(three);
  const { id, version } = await view({ layout: "list", taskGrouping: "team" });
  const params = { id };
  await openSignedIn(page, reader.api, `/views/${id}`);
  await shows(page, "alpha", "cobalt", "bravo");
  await choose(page, "Newest created");
  await shows(page, "cobalt", "bravo", "alpha");
  const headers = { "if-match": `"${version}"` };
  const personalDisplay = { fieldPriority: false };
  const body = { personalDisplay };
  await reader.api.request(updateWorkspaceViewRoute, { params, headers, body });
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
