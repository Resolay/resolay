import { randomBytes } from "node:crypto";
import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  problemType,
  updateOutcomeRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { admin } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the control with the keyboard");
}

async function setup() {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `T${suffix}`, name: `Team ${suffix}` },
  });
  const other = await api.request(createProjectRoute, {
    body: { key: `O${suffix}`, name: `Other ${suffix}` },
  });
  const first = await api.request(createOutcomeRoute, {
    body: { name: `First ${suffix}`, leadTeamId: team.id },
  });
  const second = await api.request(createOutcomeRoute, {
    body: { name: `Second ${suffix}`, leadTeamId: team.id },
  });
  const elsewhere = await api.request(createOutcomeRoute, {
    body: { name: `Elsewhere ${suffix}`, leadTeamId: other.id },
  });
  const shared = await api.request(createOutcomeRoute, {
    body: {
      name: `Shared ${suffix}`,
      leadTeamId: team.id,
      teamIds: [other.id],
    },
  });
  return { api, team, other, first, second, elsewhere, shared };
}

function projectsFor(team: string) {
  return (url: URL) =>
    url.pathname === "/api/v1/outcomes" &&
    url.searchParams.get("team") === team;
}

function projectsAnswered(page: Page, team: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      projectsFor(team)(new URL(response.url())),
  );
}

function teamComposerButton(page: Page) {
  return page
    .getByRole("main")
    .getByRole("button", { name: "New task", exact: true });
}

test("set, change and clear the project with the keyboard, and remove an archived option after refusal", async ({
  page,
}) => {
  const { api, team, first, second, elsewhere } = await setup();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Project property" },
  });
  await signIn(page, admin);
  await page.goto(`/tasks/${task.identifier}`);
  const picker = () => page.getByRole("button", { name: /^Project:/ });
  await tabTo(page, picker());
  const options = projectsAnswered(page, team.key);
  await page.keyboard.press("Enter");
  expect((await options).status()).toBe(200);
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: elsewhere.name }),
  ).toHaveCount(0);
  const selected = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeFocused();
  await page.keyboard.press("Enter");
  const selection = await selected;
  expect(selection.status()).toBe(200);
  expect(selection.request().headers()["if-match"]).toBe(`"${task.version}"`);
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
  await expect(page.getByText(`Added to project ${first.name}`)).toBeVisible();
  const changeOptions = projectsAnswered(page, team.key);
  await picker().press("Enter");
  expect((await changeOptions).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: second.name })).toBeVisible();
  const changed = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  expect((await changed).status()).toBe(200);
  await expect(page.getByRole("link", { name: second.name })).toBeVisible();
  await expect(
    page.getByText(`Removed from project ${first.name}`),
  ).toBeVisible();
  await expect(page.getByText(`Added to project ${second.name}`)).toBeVisible();
  await picker().press("Enter");
  const cleared = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  expect((await cleared).status()).toBe(200);
  await expect(picker()).toHaveText("No project");
  const archiveOptions = projectsAnswered(page, team.key);
  await picker().press("Enter");
  expect((await archiveOptions).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await api.request(archiveOutcomeRoute, { params: { id: first.id } });
  const refused = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  const problem = await refusal.json();
  expect(problem.type).toBe(problemType("outcome-archived"));
  await expect(page.getByRole("alert")).toContainText(
    problem.detail ?? problem.title,
  );
  await expect(picker()).toHaveText("No project");
  const refreshed = projectsAnswered(page, team.key);
  await picker().press("Enter");
  expect((await refreshed).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: second.name })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: first.name })).toHaveCount(0);
});

test("compose offers projects for the selected team and a move clears the link", async ({
  page,
}) => {
  const { team, other, first, elsewhere, shared } = await setup();
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}`);
  const initial = projectsAnswered(page, team.key);
  await teamComposerButton(page).click();
  expect((await initial).status()).toBe(200);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const teamSelect = dialog.getByRole("combobox", { name: "Team" });
  const projectSelect = dialog.getByRole("combobox", { name: "Project" });
  await expect(
    projectSelect.getByRole("option", { name: first.name }),
  ).toHaveCount(1);
  await expect(
    projectSelect.getByRole("option", { name: elsewhere.name }),
  ).toHaveCount(0);
  await projectSelect.selectOption(shared.id);
  const destination = projectsAnswered(page, other.key);
  await teamSelect.selectOption(other.id);
  expect((await destination).status()).toBe(200);
  await expect(projectSelect).toHaveValue(shared.id);
  await projectSelect.selectOption(elsewhere.id);
  const home = projectsAnswered(page, team.key);
  await teamSelect.selectOption(team.id);
  expect((await home).status()).toBe(200);
  await expect(projectSelect).toBeEnabled();
  await expect(projectSelect).toHaveValue("");
  await projectSelect.selectOption(first.id);
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Composed project task");
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  expect(creation.request().postDataJSON()).toMatchObject({
    projectId: team.id,
    outcomeId: first.id,
  });
  await expect(
    page.getByRole("button", { name: `Project: ${first.name}` }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const move = page.getByRole("dialog", { name: /Move/ });
  await move.getByLabel("Team").selectOption(other.id);
  const moved = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await move.getByRole("button", { name: "Move" }).click();
  expect((await moved).status()).toBe(200);
  await expect(
    page.getByRole("button", { name: "Project: No project" }),
  ).toBeVisible();
  await expect(
    page.getByText(`Removed from project ${first.name}`),
  ).toBeVisible();
  const afterMove = projectsAnswered(page, other.key);
  await page.getByRole("button", { name: "Project: No project" }).click();
  expect((await afterMove).status()).toBe(200);
  const menu = page.getByRole("menu");
  await expect(
    menu.getByRole("menuitem", { name: elsewhere.name }),
  ).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: shared.name })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: first.name })).toHaveCount(0);
});

test("compose blocks submission during a team switch and omits the incompatible project when ready", async ({
  page,
}) => {
  const { team, other, first } = await setup();
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}`);
  const initial = projectsAnswered(page, team.key);
  await teamComposerButton(page).click();
  expect((await initial).status()).toBe(200);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  const project = dialog.getByRole("combobox", { name: "Project" });
  const teamSelect = dialog.getByRole("combobox", { name: "Team" });
  const create = dialog.getByRole("button", { name: "Create task" });
  await title.fill("Task for the destination team");
  await project.selectOption(first.id);
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route(projectsFor(other.key), async (route) => {
    requested.resolve();
    await release.promise;
    await route.fallback();
  });
  const posts: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/tasks"
    )
      posts.push(request.postDataJSON());
  });
  const settled = projectsAnswered(page, other.key);
  try {
    await teamSelect.selectOption(other.id);
    await title.press("Enter");
    await requested.promise;
    await expect(teamSelect).toHaveValue(other.id);
    await expect(project).toHaveValue("");
    await expect(create).toBeDisabled();
    await dialog
      .locator("form")
      .evaluate((form: HTMLFormElement) => form.requestSubmit());
    expect(posts).toHaveLength(0);
  } finally {
    release.resolve();
  }
  expect((await settled).status()).toBe(200);
  await expect(create).toBeEnabled();
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await create.click();
  expect((await created).status()).toBe(201);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ projectId: other.id });
  expect(posts[0]).not.toHaveProperty("outcomeId");
});

test("a reopened draft keeps a shared project in the destination team and clears it after archive", async ({
  page,
}) => {
  const { api, team, other, shared } = await setup();
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}`);
  const open = teamComposerButton(page);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const project = dialog.getByRole("combobox", { name: "Project" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  const initial = projectsAnswered(page, team.key);
  await open.click();
  expect((await initial).status()).toBe(200);
  await title.fill("Keep this draft");
  await project.selectOption(shared.id);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("link", { name: other.name, exact: true }).click();
  await expect(
    page.getByRole("heading", { name: other.name, exact: true }),
  ).toBeVisible();
  const destination = projectsAnswered(page, other.key);
  await open.click();
  expect((await destination).status()).toBe(200);
  await expect(project).toHaveValue(shared.id);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await api.request(archiveOutcomeRoute, { params: { id: shared.id } });
  const refreshed = projectsAnswered(page, other.key);
  await open.click();
  expect((await refreshed).status()).toBe(200);
  await expect(project).toBeEnabled();
  await expect(project).toHaveValue("");
  await expect(project.getByRole("option", { name: shared.name })).toHaveCount(
    0,
  );
  await expect(title).toHaveValue("Keep this draft");
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  expect(creation.request().postDataJSON()).toMatchObject({
    projectId: other.id,
  });
  expect(creation.request().postDataJSON()).not.toHaveProperty("outcomeId");
});

test("a failed project lookup leaves compose usable and can be retried", async ({
  page,
}) => {
  const { team, first } = await setup();
  await signIn(page, admin);
  await page.goto(`/teams/${team.key}`);
  await page.route(
    projectsFor(team.key),
    (route) => route.fulfill({ status: 503, body: "Unavailable" }),
    { times: 1 },
  );
  const failed = projectsAnswered(page, team.key);
  await teamComposerButton(page).click();
  expect((await failed).status()).toBe(503);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const project = dialog.getByRole("combobox", { name: "Project" });
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(project).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await title.fill("Keep typing during a lookup failure");
  const retried = projectsAnswered(page, team.key);
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  expect((await retried).status()).toBe(200);
  await project.selectOption(first.id);
  await expect(title).toHaveValue("Keep typing during a lookup failure");
});

test("a team member can choose a long project name with the keyboard at 390 pixels and loses an option when the team leaves", async ({
  page,
}) => {
  const { api, team, other, first, elsewhere } = await setup();
  const reader = await newReader(api, team);
  const longName = "Fieldwork".repeat(25);
  const long = await api.request(createOutcomeRoute, {
    body: { name: longName, leadTeamId: other.id, teamIds: [team.id] },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Member project picker" },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const properties = page.getByRole("button", { name: "Properties" });
  await tabTo(page, properties);
  await page.keyboard.press("Enter");
  const picker = page.getByRole("button", { name: /^Project:/ });
  const menu = page.getByRole("menu");
  await tabTo(page, picker);
  const options = projectsAnswered(page, team.key);
  await page.keyboard.press("Enter");
  expect((await options).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: longName })).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: elsewhere.name }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      menu.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return (
          bounds.left >= 0 &&
          bounds.right <= window.innerWidth &&
          element.scrollWidth <= element.clientWidth
        );
      }),
    )
    .toBe(true);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: longName })).toBeFocused();
  const linked = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Enter");
  expect((await linked).status()).toBe(200);
  await expect(page.getByRole("link", { name: longName })).toBeVisible();
  const alternatives = projectsAnswered(page, team.key);
  await picker.press("Enter");
  expect((await alternatives).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeFocused();
  const changed = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Enter");
  expect((await changed).status()).toBe(200);
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
  const reopened = projectsAnswered(page, team.key);
  await picker.press("Enter");
  expect((await reopened).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: longName })).toBeVisible();
  await api.request(updateOutcomeRoute, {
    params: { id: long.id },
    body: { teamIds: [other.id] },
  });
  const refused = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: longName })).toBeFocused();
  await page.keyboard.press("Enter");
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  expect((await refusal.json()).type).toBe(problemType("team-not-in-outcome"));
  await expect(page.getByRole("alert")).toBeVisible();
  const refreshed = projectsAnswered(page, team.key);
  await picker.press("Enter");
  expect((await refreshed).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: longName })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
});
