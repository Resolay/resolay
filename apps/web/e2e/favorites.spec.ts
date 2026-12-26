import { randomBytes } from "node:crypto";
import {
  archiveTaskRoute,
  type CreateFavorite,
  createFavoriteRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listFavoritesRoute,
  maxFavorites,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateProjectRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { workspaceName } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function seed(visibility: "public" | "private" = "public") {
  const { api } = await workspace();
  const key = `F${randomBytes(3).toString("hex").toUpperCase()}`;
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
const star = (page: Page, name: "Add to favorites" | "Remove from favorites") =>
  page.getByRole("main").getByRole("button", { name, exact: true });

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
  await signIn(page, reader.credentials);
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
    await expect(favorites(page).locator("[aria-current=page]")).toHaveText(
      names.slice(-1),
    );
  }
  await expect(group).toBeVisible();
  await page.goto(`/teams/${key}/active`);
  await expect(favorites(page).locator("[aria-current=page]")).toHaveText(
    names.slice(0, 1),
  );

  for (const { path, name } of places) {
    await links(page).filter({ hasText: name }).click();
    await expect(page).toHaveURL(path);
    await expect(favorites(page).locator("[aria-current=page]")).toHaveText([
      new RegExp(name),
    ]);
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
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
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
  await signIn(page, reader.credentials);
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
  await signIn(page, reader.credentials);
  const other = await context.newPage();
  await stopFollowingChanges(other);
  let reads = 0;
  other.on("response", (response) => {
    if (new URL(response.url()).pathname === listFavoritesRoute.path) reads++;
  });
  await other.goto("/inbox");
  await expect.poll(() => reads, { timeout: 15_000 }).toBeGreaterThan(1);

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
  await signIn(page, reader.credentials);
  await expect(links(page)).toHaveText([new RegExp(team.name), task.title]);

  const inTime = { timeout: 15_000 };
  const name = `Quay ${team.key}`;
  await api.request(updateProjectRoute, {
    params: { key: team.key },
    body: { name },
  });
  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await expect(links(page)).toHaveText(
    [new RegExp(name), `${task.title}Archived`],
    inTime,
  );

  const membership = { key: team.key, actorId: reader.user.id };
  await api.request(removeProjectMemberRoute, { params: membership });
  await expect(links(page)).toHaveCount(0, inTime);
  await expect(page.getByText(task.title)).toHaveCount(0);
  await api.request(setProjectMemberRoute, {
    params: membership,
    body: { role: "member" },
  });
  await expect(links(page)).toHaveCount(2, inTime);
});

test("the 51st favorite is refused next to the star with the reason", async ({
  page,
}) => {
  const { reader, newTask, favor } = await seed();
  for (let count = 0; count < maxFavorites; count++) {
    await favor("task", (await newTask(`Knot ${count}`)).id);
  }
  const task = await newTask("One too many");
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await star(page, "Add to favorites").click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "A person has at most 50 favorites. Remove one first.",
  );
  await expect(star(page, "Add to favorites")).toBeVisible();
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
  await signIn(page, reader.credentials);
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
