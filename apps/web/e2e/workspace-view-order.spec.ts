import {
  createProjectRoute,
  createTaskRoute,
  createWorkspaceViewRoute,
  getWorkspaceViewRoute,
  listStatusesRoute,
  updateTaskRoute,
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
