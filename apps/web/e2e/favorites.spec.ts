import {
  archiveTaskRoute,
  type CreateFavorite,
  createFavoriteRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  deleteFavoriteRoute,
  type Favorite,
  listFavoritesRoute,
  maxFavorites,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateProjectRoute,
} from "@resolay/schema";
import {
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix, workspaceName } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function seed(visibility: "public" | "private" = "public") {
  const { api } = await workspace();
  const key = `F${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}`, visibility },
  });
  const reader = await newReader(api, team);
  const newTask = async (title: string) =>
    (
      await reader.api.request(createTaskRoute, {
        body: { projectId: team.id, title: `${title} ${key}` },
      })
    ).task;
  const favor = (type: CreateFavorite["type"], id: string) =>
    reader.api.request(createFavoriteRoute, {
      body: { type, id } as CreateFavorite,
    });
  const favorTasks = async (...titles: string[]) => {
    for (const title of titles) await favor("task", (await newTask(title)).id);
    return titles.map((title) => `${title} ${key}`);
  };
  return { api, key, team, reader, newTask, favor, favorTasks };
}

const sidebar = (page: Page | Locator) =>
  page.getByRole("navigation", { name: "Main" });
const favorites = (page: Page | Locator) =>
  sidebar(page).getByRole("list", { name: "Favorites" });
const links = (page: Page | Locator) => favorites(page).getByRole("link");
const actionsOf = (page: Page | Locator, name: string) =>
  favorites(page).getByRole("button", { name: `${name} actions`, exact: true });
const marked = (page: Page) => favorites(page).locator("[aria-current=page]");
const star = (page: Page, name: "Add to favorites" | "Remove from favorites") =>
  page.getByRole("main").getByRole("button", { name, exact: true });

const titleOf = (page: Page) => page.getByRole("heading", { level: 1 });
async function runFromTheCommandMenu(page: Page, command: string) {
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill("favorites");
  await expect(
    menu.getByRole("option", { selected: true }),
  ).toHaveAccessibleName(command);
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
}

test("the star of a team, a view, a project and a task adds it at the end of Favorites, the open one is marked, and the last one removed takes the group away", async ({
  page,
}) => {
  const { team, reader, newTask, key } = await seed();
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: `Triage ${key}`, shared: false },
  });
  const outcome = await reader.api.request(createOutcomeRoute, {
    body: { name: `Launch ${key}`, leadTeamId: team.id },
  });
  const task = await newTask("Tie the ropes");
  await openSignedIn(page, reader.api);
  const group = sidebar(page).getByRole("heading", { name: "Favorites" });
  await expect(sidebar(page).getByText(team.name)).toBeVisible();
  await expect(group).toHaveCount(0);

  const places = [
    { path: `/teams/${key}`, name: team.name },
    { path: `/teams/${key}/views/${view.id}`, name: view.name },
    { path: `/project/${outcome.id}`, name: outcome.name },
    { path: `/tasks/${task.identifier}`, name: task.title },
  ];
  const names: RegExp[] = [];
  for (const { path, name } of places) {
    await page.goto(path);
    await star(page, "Add to favorites").click();
    await expect(star(page, "Remove from favorites")).toBeVisible();
    names.push(new RegExp(name));
    await expect(links(page)).toHaveText(names);
    await expect(marked(page)).toHaveText(names.slice(-1));
  }
  await expect(group).toBeVisible();
  await page.goto(`/teams/${key}/active`);
  await expect(marked(page)).toHaveText(names.slice(0, 1));

  for (const { path, name } of places) {
    await links(page).filter({ hasText: name }).click();
    await expect(page).toHaveURL(path);
    await expect(marked(page)).toHaveText([new RegExp(name)]);
    await star(page, "Remove from favorites").click();
    await expect(star(page, "Add to favorites")).toBeVisible();
    await expect(links(page).filter({ hasText: name })).toHaveCount(0);
  }
  await expect(group).toHaveCount(0);
});

test("the command menu adds the open page to Favorites and removes it, and offers neither on a page that cannot be one", async ({
  page,
}) => {
  const { reader, newTask } = await seed();
  const task = await newTask("Paint the buoy");
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await expect(star(page, "Add to favorites")).toBeVisible();
  await runFromTheCommandMenu(page, "Add to favorites");
  await expect(links(page)).toHaveText([new RegExp(task.title)]);
  await runFromTheCommandMenu(page, "Remove from favorites");
  await expect(links(page)).toHaveCount(0);

  await page.goto("/inbox");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill("to favorites");
  await expect(
    menu.getByRole("option", { name: "Add to favorites" }),
  ).toHaveCount(0);
});

test("Move up and Move down change the order by mouse and by keyboard alone, keep the focus on the row, and last after a reload", async ({
  page,
}) => {
  const { reader, favorTasks } = await seed();
  const [first, second, third] = (await favorTasks(
    "First",
    "Second",
    "Third",
  )) as [string, string, string];
  await openSignedIn(page, reader.api);
  await expect(links(page)).toHaveText([first, second, third]);

  await actionsOf(page, third).click();
  await expect(
    page.getByRole("menuitem", { name: "Move down" }),
  ).toBeDisabled();
  await page.getByRole("menuitem", { name: "Move up" }).click();
  await expect(links(page)).toHaveText([first, third, second]);

  await links(page).first().focus();
  await page.keyboard.press("Tab");
  await expect(actionsOf(page, first)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Move down" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(links(page)).toHaveText([third, first, second]);
  await expect(actionsOf(page, first)).toBeFocused();

  await page.reload();
  await expect(links(page)).toHaveText([third, first, second]);
});

test("a second tab of the same browser shows an added and a removed favorite without its next read", async ({
  page,
  context,
}) => {
  const { reader, newTask } = await seed();
  const task = await newTask("Fill the lamp");
  await installApiSession(page, reader.api);
  const other = await context.newPage();
  await stopFollowingChanges(other);
  let reads = 0;
  other.on("response", (response) => {
    if (new URL(response.url()).pathname === listFavoritesRoute.path) reads++;
  });
  await other.goto("/inbox");
  await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(0);

  await page.goto(`/tasks/${task.identifier}`);
  await star(page, "Add to favorites").click();
  await expect(links(other)).toHaveText([task.title]);
  await star(page, "Remove from favorites").click();
  await expect(links(other)).toHaveCount(0);
});

test("a renamed favorite shows its new name, an archived task stays with the word Archived, and a private team that the person left is gone until they are back", async ({
  page,
}) => {
  const { api, reader, team, newTask, favor } = await seed("private");
  const task = await newTask("Sand the deck");
  await favor("team", team.id);
  await favor("task", task.id);
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api);
  await expect(links(page)).toHaveText([new RegExp(team.name), task.title]);
  await following;

  const inTime = { timeout: 15_000 };
  const name = `Quay ${team.key}`;
  await api.request(updateProjectRoute, {
    params: { key: team.key },
    body: { name },
  });
  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await nextChangeCheck(page);
  await expect(links(page)).toHaveText(
    [new RegExp(name), `${task.title}Archived`],
    inTime,
  );

  const membership = { key: team.key, actorId: reader.user.id };
  await api.request(removeProjectMemberRoute, { params: membership });
  await nextChangeCheck(page);
  await expect(links(page)).toHaveCount(0, inTime);
  await expect(page.getByText(task.title)).toHaveCount(0);
  await api.request(setProjectMemberRoute, {
    params: membership,
    body: { role: "member" },
  });
  await nextChangeCheck(page);
  await expect(links(page)).toHaveCount(2, inTime);
});

test("the 51st favorite is refused with the reason below the header, and the name of the project keeps its room at 390 px", async ({
  page,
}) => {
  const { reader, newTask, favor, team, key } = await seed();
  for (let count = 0; count < maxFavorites; count++) {
    await favor("task", (await newTask(`Knot ${count}`)).id);
  }
  const outcome = await reader.api.request(createOutcomeRoute, {
    body: { name: `One too many ${key}`, leadTeamId: team.id },
  });
  const task = await newTask("One too many");
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  const main = page.getByRole("main");
  for (const path of [
    `/teams/${key}`,
    `/tasks/${task.identifier}`,
    `/project/${outcome.id}`,
  ]) {
    await page.goto(path);
    const add = star(page, "Add to favorites");
    await expect(add).toBeVisible();
    const [before] = await boxesOf(titleOf(page));
    await add.click();
    await expect(main.getByRole("alert")).toHaveText(
      "A person has at most 50 favorites. Remove one first.",
    );
    const [after, warning] = await boxesOf(
      titleOf(page),
      main.getByRole("alert"),
    );
    expect(after).toEqual(before);
    expect(warning.y).toBeGreaterThanOrEqual(before.y + before.height);
    await expect(add).toBeVisible();
  }
  expect((await reader.api.request(listFavoritesRoute)).data).toHaveLength(
    maxFavorites,
  );
});

test("at 390 px the drawer lists favorites with whole menu buttons, moving one keeps the drawer open, opening one closes it, and nothing scrolls sideways", async ({
  page,
}) => {
  const { reader, favorTasks } = await seed();
  const long = "Varnish every plank of the long harbor pier before winter";
  const [first, second] = (await favorTasks(long, "Coil the hose")) as [
    string,
    string,
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: workspaceName });
  await expect(links(drawer)).toHaveText([first, second]);
  const box = await actionsOf(drawer, first).boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(24);
  expect((box?.x ?? 390) + (box?.width ?? 0)).toBeLessThanOrEqual(390);

  await actionsOf(drawer, second).click();
  await page.getByRole("menuitem", { name: "Move up" }).click();
  await expect(links(drawer)).toHaveText([second, first]);
  await expect(drawer).toBeVisible();
  await links(drawer).last().click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole("heading", { name: first })).toBeVisible();
  await expect(star(page, "Remove from favorites")).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("the app opens with the favorites in place, and opens without them when their first answer fails", async ({
  page,
}) => {
  const { team, reader, favorTasks } = await seed();
  const [title] = await favorTasks("Fetch the oars");
  await openSignedIn(page, reader.api);
  const teamLink = sidebar(page).getByRole("link", {
    name: team.name,
    exact: true,
  });
  const asked = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route(
    (url: URL) => url.pathname === "/api/v1/favorites",
    async (route) => {
      asked.resolve();
      await held.promise;
      await route.fallback();
    },
  );
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  const opening = page.goto("/inbox");
  await asked.promise;
  await expect(teamLink).toHaveCount(0);
  held.resolve();
  await opening;
  await expect(teamLink).toBeVisible();
  await expect(links(page)).toHaveText([title as string]);
  await page.clock.resume();

  await page.route(
    (url: URL) => url.pathname === "/api/v1/favorites",
    (route) => route.fulfill({ status: 503 }),
  );
  await page.reload();
  await expect(titleOf(page)).toBeVisible();
  await expect(teamLink).toBeVisible();
  await expect(links(page)).toHaveCount(0);
});

test("a team's tasks accept focus while favorites are still loading", async ({
  page,
}) => {
  const { team, reader, newTask, favor } = await seed();
  const task = await newTask("Check the mooring");
  await favor("task", task.id);
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  const favorite = links(page).filter({ hasText: task.title });
  await expect(favorite).toBeVisible();
  await page.goto("about:blank");

  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(
    (url: URL) => url.pathname === "/api/v1/favorites",
    async (route) => {
      reads++;
      asked.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 60_000);
  await page.goto(`/teams/${team.key}`);
  await asked.promise;

  const row = page
    .getByRole("main")
    .getByRole("link", { name: new RegExp(task.title) });
  try {
    await expect(row).toHaveCount(0);
    await page.clock.runFor(1_000);
    await page.clock.resume();
    await expect(row).toBeVisible();
    await row.focus();
    await expect(row).toBeFocused();
    await expect(favorite).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(favorite).toBeVisible();
  await expect(row).toBeFocused();
  expect(reads).toBe(1);
});

test("at 390 px the star of every header stands beside the title, the buttons stay in one row and the breadcrumb of a task keeps its own", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `F${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: {
      key,
      name: `Harbor maintenance and winter preparation of the north pier ${key}`,
      visibility: "public",
    },
  });
  const home = await api.request(createProjectRoute, {
    body: { key: `H${key.slice(1)}`, name: `Home ${key}` },
  });
  const reader = await newReader(api, home);
  const view = await api.request(createViewRoute, {
    body: {
      teamId: team.id,
      name: `Inspections that wait for the next low tide ${key}`,
      shared: true,
    },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Replacement of the south ramp ${key}`, leadTeamId: team.id },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Count the spare buffers ${key}` },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  const main = page.getByRole("main");
  for (const path of [
    `/teams/${key}`,
    `/teams/${key}/views/${view.id}`,
    `/project/${outcome.id}`,
    `/tasks/${task.identifier}`,
  ]) {
    await page.goto(path);
    await expect(star(page, "Add to favorites")).toBeVisible();
    const [title, own, crumbs] = await boxesOf(
      titleOf(page),
      star(page, "Add to favorites"),
      ...(path.startsWith("/tasks/")
        ? [main.getByRole("navigation", { name: "Breadcrumb" })]
        : []),
    );
    expect(own.x - (title.x + title.width), path).toBeLessThanOrEqual(48);
    expect(own.x, path).toBeGreaterThanOrEqual(title.x + title.width);
    expect(own.y, path).toBeLessThan(title.y + title.height);
    expect(own.y + own.height, path).toBeGreaterThan(title.y);
    await expectNoHorizontalScroll(page);
    if (path.startsWith("/teams/")) {
      const button = (name: string) =>
        main.getByRole("button", { name, exact: true }).first();
      const buttons = await boxesOf(
        button(`Join ${team.name}`),
        button("Display options"),
      );
      const rows = buttons.map(({ y, height }) => y + height / 2);
      expect(Math.abs((rows[0] ?? 0) - (rows[1] ?? 0)), path).toBeLessThan(8);
    }
    if (path.startsWith("/tasks/")) {
      if (!crumbs) throw new Error("The breadcrumb has no place on the page");
      expect(own.y).toBeGreaterThanOrEqual(crumbs.y + crumbs.height);
    }
  }
});

test("a double click on the star sends one request, says that it is busy and keeps the focus", async ({
  page,
}) => {
  const { reader, newTask } = await seed();
  const task = await newTask("Ring the bell");
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const sent: string[] = [];
  let held = Promise.withResolvers<void>();
  await page.route(/\/api\/v1\/favorites/, async (route) => {
    const method = route.request().method();
    if (method !== "GET") {
      sent.push(method);
      await held.promise;
    }
    await route.fallback();
  });
  for (const [before, after, method] of [
    ["Add to favorites", "Remove from favorites", "POST"],
    ["Remove from favorites", "Add to favorites", "DELETE"],
  ] as const) {
    sent.length = 0;
    held = Promise.withResolvers();
    await star(page, before).dblclick();
    await expect(star(page, before)).toHaveAttribute("aria-busy", "true");
    await expect(star(page, before)).toBeFocused();
    held.resolve();
    await expect(star(page, after)).toHaveAttribute("aria-busy", "false");
    await expect(star(page, after)).toBeFocused();
    expect(sent).toEqual([method]);
  }
});

test("exactly one favorite is marked at every moment while a chosen page is loading", async ({
  page,
}) => {
  const { team, reader, newTask, favor, key } = await seed();
  const task = await newTask("Read the gauge");
  await favor("team", team.id);
  await favor("task", task.id);
  await openSignedIn(page, reader.api, `/teams/${key}/active`);
  await expect(marked(page)).toHaveText([new RegExp(team.name)]);
  await expect(titleOf(page)).toHaveText(team.name);
  await page.evaluate(`{
    const list = document.querySelector('ul[aria-label="Favorites"]');
    window.marks = [];
    new MutationObserver(() => {
      window.marks.push(list.querySelectorAll("[aria-current=page]").length);
    }).observe(list, { attributeFilter: ["aria-current"], subtree: true });
  }`);
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${task.identifier}*`, async (route) => {
    await held.promise;
    await route.fallback();
  });
  await links(page).last().click();
  await expect(marked(page).filter({ hasText: task.title })).toHaveCount(1);
  held.resolve();
  await expect(titleOf(page).getByRole("textbox")).toHaveValue(task.title);
  await expect(marked(page)).toHaveText([task.title]);
  const marks = await page.evaluate<number[]>("window.marks");
  expect(new Set(marks)).toEqual(new Set([1]));
});

test("when a favorite goes away while its menu is open, the focus goes to the menu button of the next one, or of the one before the last", async ({
  page,
}) => {
  const { reader, favorTasks } = await seed();
  const titles = await favorTasks("First", "Second", "Third", "Fourth");
  await openSignedIn(page, reader.api);
  await expect(links(page)).toHaveText(titles);
  const { data } = await reader.api.request(listFavoritesRoute);
  const [first, second, third, fourth] = data as [
    Favorite,
    Favorite,
    Favorite,
    Favorite,
  ];
  const loseWithItsMenuOpen = async (row: Favorite, ...others: Favorite[]) => {
    await actionsOf(page, row.name).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    for (const { id } of [row, ...others])
      await reader.api.request(deleteFavoriteRoute, { params: { id } });
    await page.evaluate(
      `new BroadcastChannel("resolay-favorites").postMessage(null)`,
    );
    await expect(actionsOf(page, row.name)).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  };
  await loseWithItsMenuOpen(second, third);
  await expect(actionsOf(page, fourth.name)).toBeFocused();
  await loseWithItsMenuOpen(fourth);
  await expect(actionsOf(page, first.name)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
});
