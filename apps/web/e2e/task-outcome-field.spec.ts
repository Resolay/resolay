import {
  archiveOutcomeRoute,
  archiveTaskRoute,
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  deleteStatusRoute,
  listStatusesRoute,
  listTasksRoute,
  type Outcome,
  problemCatalog,
  problemMediaType,
  problemType,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the control with the keyboard");
}

async function focusMenuItem(page: Page, menu: Locator, name: string) {
  const items = menu.getByRole("menuitem");
  const target = menu.getByRole("menuitem", { name, exact: true });
  const count = await items.count();
  if ((await target.count()) !== 1)
    throw new Error(`Could not find exactly one menu item named "${name}"`);
  await page.keyboard.press("Home");
  await expect(items.nth(0)).toBeFocused();
  if (await target.evaluate((element) => element === document.activeElement))
    return;
  for (let position = 1; position < count; position++) {
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(position)).toBeFocused();
    if (await target.evaluate((element) => element === document.activeElement))
      return;
  }
  throw new Error(
    `Could not focus menu item named "${name}" with the keyboard`,
  );
}

async function createTeams() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `T${suffix}`, name: `Team ${suffix}` },
  });
  const other = await api.request(createProjectRoute, {
    body: { key: `O${suffix}`, name: `Other ${suffix}` },
  });
  return { api, team, other };
}

let teams: ReturnType<typeof createTeams> | undefined;
let created: Outcome[] = [];

test.afterEach(async () => {
  if (!teams) return;
  const { api, team, other } = await teams;
  const tasks = await Promise.all(
    [team, other].map(({ key }) =>
      api.requestAll(listTasksRoute, { query: { project: key } }),
    ),
  );
  await Promise.all(
    tasks
      .flat()
      .map(({ identifier }) =>
        api.request(archiveTaskRoute, { params: { ref: identifier } }),
      ),
  );
  await Promise.all(
    created.map(({ id }) =>
      api.request(archiveOutcomeRoute, { params: { id } }),
    ),
  );
  created = [];
});

async function setup() {
  teams ??= createTeams();
  const { api, team, other } = await teams;
  const suffix = uniqueSuffix().toUpperCase();
  async function create(
    body: Parameters<typeof api.request<typeof createOutcomeRoute>>[1]["body"],
  ) {
    const outcome = await api.request(createOutcomeRoute, { body });
    created.push(outcome);
    return outcome;
  }
  const first = await create({ name: `First ${suffix}`, leadTeamId: team.id });
  const second = await create({
    name: `Second ${suffix}`,
    leadTeamId: team.id,
  });
  const elsewhere = await create({
    name: `Elsewhere ${suffix}`,
    leadTeamId: other.id,
  });
  const shared = await create({
    name: `Shared ${suffix}`,
    leadTeamId: team.id,
    teamIds: [other.id],
  });
  return { api, team, other, first, second, elsewhere, shared };
}

function projectsFor(team?: string) {
  return (url: URL) =>
    url.pathname === "/api/v1/outcomes" &&
    url.searchParams.get("team") === (team ?? null);
}

function projectsAnswered(page: Page, team?: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      projectsFor(team)(new URL(response.url())),
  );
}

async function holdRequest(
  page: Page,
  matches: (url: URL) => boolean,
  method = "GET",
) {
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route(matches, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    requested.resolve();
    await release.promise;
    await route.fallback();
  });
  return { requested: requested.promise, release: release.resolve };
}

async function projectRead(
  page: Page,
  project: Outcome,
  backlog?: number,
): Promise<Outcome> {
  const response = await page.waitForResponse(async (response) => {
    if (
      response.request().method() !== "GET" ||
      new URL(response.url()).pathname !== `/api/v1/outcomes/${project.id}`
    )
      return false;
    return (
      backlog === undefined ||
      (response.ok() && (await response.json()).taskCounts.backlog === backlog)
    );
  });
  expect(response.status()).toBe(200);
  return response.json();
}

async function projectRows(
  read: ReturnType<typeof projectsAnswered>,
): Promise<Outcome[]> {
  const response = await read;
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}

function totals(project: Outcome, backlog: number) {
  return {
    id: project.id,
    taskCounts: { backlog },
    progress: backlog ? 0 : null,
  };
}

async function checkRefusedOption(
  page: Page,
  team: string,
  refused: string,
  kept: string,
) {
  const lookup = await holdRequest(page, projectsFor(team));
  const refreshed = projectsAnswered(page, team);
  const menu = page.getByRole("menu");
  const option = menu.getByRole("menuitem", { name: refused });
  try {
    await page.getByRole("button", { name: /^Project:/ }).press("Enter");
    await lookup.requested;
    await expect(
      menu.getByRole("menuitem", { name: "No project" }),
    ).toBeVisible();
    await expect(option).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link")
      .click();
    if (page.viewportSize()?.width === 390) {
      await expect(
        page.getByRole("group", { name: "Team views" }),
      ).toBeVisible();
      await page.getByRole("button", { name: / actions$/ }).click();
      await page.getByRole("menuitem", { name: "Projects" }).click();
    } else
      await page
        .getByRole("main")
        .getByRole("link", { name: "Projects", exact: true })
        .click();
    await expect(page.getByRole("link", { name: kept })).toBeVisible();
    await expect(page.getByRole("link", { name: refused })).toHaveCount(0);
  } finally {
    lookup.release();
  }
  expect((await refreshed).status()).toBe(200);
  await expect(page.getByRole("link", { name: refused })).toHaveCount(0);
}

async function failRead(page: Page, pathname: string) {
  const matches = (url: URL) => url.pathname === pathname;
  await page.route(matches, (route) =>
    route.fulfill({
      status: 429,
      contentType: problemMediaType,
      json: {
        type: problemType("rate-limited"),
        ...problemCatalog["rate-limited"],
      },
    }),
  );
  return {
    failed: answered(page, "GET", new RegExp(`^${pathname}$`)),
    recover: () => page.unroute(matches),
  };
}

async function expectOnlyFailedRead(
  dialog: Locator,
  failed: "Status" | "Assignee",
) {
  await expect(dialog.getByRole("combobox", { name: "Project" })).toBeEnabled();
  for (const name of ["Status", "Assignee"] as const)
    await expect(propertyChip(dialog, name)).toBeEnabled({
      enabled: name !== failed,
    });
  await expect(propertyChip(dialog, failed)).toHaveAccessibleDescription(
    "Couldn't load options.",
  );
  await expect(dialog.getByRole("button", { name: "Retry" })).toHaveCount(1);
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeDisabled();
}

function teamComposerButton(page: Page) {
  return page
    .locator("main header")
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
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link")
    .focus();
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
  const selectedRead = projectRead(page, first);
  await focusMenuItem(page, menu, first.name);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeFocused();
  await page.keyboard.press("Enter");
  const selection = await selected;
  expect(selection.status()).toBe(200);
  expect(selection.request().headers()["if-match"]).toBe(`"${task.version}"`);
  expect(await selectedRead).toMatchObject({ id: first.id });
  await expect(picker()).toBeFocused();
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
  await expect(
    page.getByText(`added the task to project ${first.name}`),
  ).toBeVisible();
  const changeOptions = projectsAnswered(page, team.key);
  await page.keyboard.press("Enter");
  expect((await changeOptions).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: second.name })).toBeVisible();
  const changed = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  const confirmed = projectRead(page, second);
  await focusMenuItem(page, menu, second.name);
  await page.keyboard.press("Enter");
  expect((await changed).status()).toBe(200);
  expect(await confirmed).toMatchObject({ id: second.id });
  await expect(picker()).toBeFocused();
  await expect(page.getByRole("link", { name: second.name })).toBeVisible();
  await expect(
    page.getByText(`removed the task from project ${first.name}`),
  ).toBeVisible();
  await expect(
    page.getByText(`added the task to project ${second.name}`),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  const cleared = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  expect((await cleared).status()).toBe(200);
  await expect(picker()).toHaveText("No project");
  await expect(picker()).toBeFocused();
  const archiveOptions = projectsAnswered(page, team.key);
  await page.keyboard.press("Enter");
  expect((await archiveOptions).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await api.request(archiveOutcomeRoute, { params: { id: first.id } });
  const refused = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await focusMenuItem(page, menu, first.name);
  await page.keyboard.press("Enter");
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  const problem = await refusal.json();
  expect(problem.type).toBe(problemType("outcome-archived"));
  await expect(page.getByRole("alert")).toContainText(
    problem.detail ?? problem.title,
  );
  await expect(picker()).toHaveText("No project");
  await checkRefusedOption(page, team.key, first.name, second.name);
});

test("compose waits to create during a team switch and omits the incompatible project", async ({
  page,
}) => {
  const { api, team, other, first } = await setup();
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
  const lookup = await holdRequest(page, projectsFor(other.key));
  const writes: Promise<unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/tasks"
    )
      writes.push(
        request.response().then(async (response) => {
          await response?.finished();
          return { status: response?.status(), body: request.postDataJSON() };
        }),
      );
  });
  const settled = projectsAnswered(page, other.key);
  try {
    await teamSelect.selectOption(other.id);
    await title.press("Enter");
    await lookup.requested;
    await expect(teamSelect).toHaveValue(other.id);
    await expect(project).toHaveValue("");
    await expect(create).toBeDisabled();
    await title.press("Control+Enter");
    expect(writes).toHaveLength(0);
  } finally {
    lookup.release();
  }
  expect((await settled).status()).toBe(200);
  await expect(dialog).toBeHidden();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Task for the destination team" }),
  ).toBeVisible();
  const posts = await Promise.all(writes);
  expect(posts).toMatchObject([{ status: 201, body: { projectId: other.id } }]);
  expect(posts[0]).not.toHaveProperty("body.outcomeId");
  const tasks = await Promise.all(
    [team, other].map(({ key }) =>
      api.requestAll(listTasksRoute, { query: { project: key } }),
    ),
  );
  expect(tasks).toMatchObject([
    [],
    [{ title: "Task for the destination team", outcomeId: null }],
  ]);
});

test("a draft reopened from another team keeps its team and shared project and clears the project after archive", async ({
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
  const reopened = projectsAnswered(page, team.key);
  await open.click();
  expect((await reopened).status()).toBe(200);
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
    team.id,
  );
  await expect(project).toHaveValue(shared.id);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await api.request(archiveOutcomeRoute, { params: { id: shared.id } });
  const refreshed = projectsAnswered(page, team.key);
  await open.click();
  expect((await refreshed).status()).toBe(200);
  await expect(project).toBeEnabled();
  await expect(project).toHaveValue("");
  await expect(project.getByRole("option", { name: shared.name })).toHaveCount(
    0,
  );
  await expect(title).toHaveValue("Keep this draft");
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  const creation = await created;
  expect(creation.status()).toBe(201);
  expect(creation.request().postDataJSON()).toMatchObject({
    projectId: team.id,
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
  await expect(project).toHaveAccessibleDescription("Couldn't load options.");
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
  created.push(long);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Member project picker" },
  });
  await openSignedIn(page, reader.api);
  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto("/projects");
  const longLink = page.getByRole("link", { name: longName });
  await expect(longLink).toHaveAttribute("title", longName);
  await expect
    .poll(() =>
      longLink.evaluate((link) => {
        const table = link.closest("table");
        if (!table) return false;
        const bounds = table.getBoundingClientRect();
        return (
          link.scrollWidth > link.clientWidth &&
          bounds.right <= window.innerWidth &&
          table.scrollWidth <= table.clientWidth
        );
      }),
    )
    .toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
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
  await focusMenuItem(page, menu, longName);
  await expect(menu.getByRole("menuitem", { name: longName })).toBeFocused();
  const linked = answered(page, "PATCH", /\/api\/v1\/tasks\//);
  await page.keyboard.press("Enter");
  expect((await linked).status()).toBe(200);
  await expect(page.getByRole("link", { name: longName })).toBeVisible();
  const alternatives = projectsAnswered(page, team.key);
  await picker.press("Enter");
  expect((await alternatives).status()).toBe(200);
  await expect(menu.getByRole("menuitem", { name: first.name })).toBeVisible();
  await focusMenuItem(page, menu, first.name);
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
  await focusMenuItem(page, menu, longName);
  await expect(menu.getByRole("menuitem", { name: longName })).toBeFocused();
  await page.keyboard.press("Enter");
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  expect((await refusal.json()).type).toBe(problemType("team-not-in-outcome"));
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("link", { name: first.name })).toBeVisible();
  await checkRefusedOption(page, team.key, longName, first.name);
});

test.describe("Compose lookup failures", () => {
  const messageText =
    "Loading team options. Your task will be created when they finish.";

  for (const lookupName of ["projects", "statuses", "members"] as const) {
    test(`Enter queues a create while the ${lookupName} lookup settles`, async ({
      page,
    }) => {
      const { team } = await setup();
      await signIn(page, admin);
      await page.goto("/my-tasks/assigned");
      const matches =
        lookupName === "projects"
          ? projectsFor(team.key)
          : (url: URL) =>
              url.pathname === `/api/v1/projects/${team.key}/${lookupName}`;
      const lookup = await holdRequest(page, matches);
      const settled = page.waitForResponse((response) =>
        matches(new URL(response.url())),
      );
      const created = answered(page, "POST", /\/api\/v1\/tasks$/);
      await page.getByRole("button", { name: "Create new task" }).click();
      const dialog = page.getByRole("dialog", { name: "New task" });
      const title = dialog.getByRole("textbox", { name: "Title" });
      const create = dialog.getByRole("button", { name: "Create task" });
      const message = dialog
        .getByRole("status")
        .filter({ hasText: "Your task will be created" });
      try {
        await dialog
          .getByRole("combobox", { name: "Team" })
          .selectOption(team.id);
        await lookup.requested;
        await title.fill("Create after lookup");
        await title.press("Enter");
        await expect(message).toBeVisible();
        await title.fill("Edited while loading");
        await expect(message).toHaveCount(0);
        await title.fill("Create after lookup");
        await title.press("Control+Enter");
        await expect(title).toBeEditable();
        await expect(create).toBeDisabled();
        await expect(message).toBeVisible();
        await expect(create).toHaveAccessibleDescription(messageText);
      } finally {
        lookup.release();
      }
      expect((await settled).status()).toBe(200);
      const response = await created;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        projectId: team.id,
        title: "Create after lookup",
      });
      const { task } = await response.json();
      await expect(message).toHaveCount(0);
      await page.getByRole("link", { name: "Open", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
      await expect(
        page.getByRole("heading", { name: "Create after lookup" }),
      ).toBeVisible();
    });
  }

  test("a failed lookup cancels a waiting create even when Retry finishes before another lookup", async ({
    page,
  }) => {
    const { api, team } = await setup();
    await signIn(page, admin);
    await page.goto("/my-tasks/assigned");
    const statuses = await holdRequest(
      page,
      (url) => url.pathname === `/api/v1/projects/${team.key}/statuses`,
    );
    const failed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      projectsFor(team.key),
      async (route) => {
        failed.resolve();
        await release.promise;
        await route.fulfill({ status: 503 });
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Create new task" }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const title = dialog.getByRole("textbox", { name: "Title" });
    const create = dialog.getByRole("button", { name: "Create task" });
    try {
      await dialog
        .getByRole("combobox", { name: "Team" })
        .selectOption(team.id);
      await Promise.all([failed.promise, statuses.requested]);
      await title.fill("Keep the title after Retry");
      await title.press("Enter");
      release.resolve();
      const retry = dialog.getByRole("button", { name: "Retry" });
      await expect(retry).toBeVisible();
      const retryAnswer = projectsAnswered(page, team.key);
      await retry.click();
      expect((await retryAnswer).status()).toBe(200);
    } finally {
      release.resolve();
      statuses.release();
    }
    await expect(create).toBeEnabled();
    await expect(title).toHaveValue("Keep the title after Retry");
    expect(
      await api.requestAll(listTasksRoute, { query: { project: team.key } }),
    ).toHaveLength(0);
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await title.press("Enter");
    expect((await created).status()).toBe(201);
  });

  test("Escape cancels a waiting create and preserves the draft", async ({
    page,
  }) => {
    const { api, team } = await setup();
    await signIn(page, admin);
    await page.goto("/my-tasks/assigned");
    const lookup = await holdRequest(page, projectsFor(team.key));
    const open = page.getByRole("button", { name: "Create new task" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const title = dialog.getByRole("textbox", { name: "Title" });
    try {
      await dialog
        .getByRole("combobox", { name: "Team" })
        .selectOption(team.id);
      await lookup.requested;
      await title.fill("Keep this draft");
      await title.press("Control+Enter");
      await title.press("Escape");
      await expect(dialog).toBeHidden();
    } finally {
      lookup.release();
    }
    await open.click();
    await expect(title).toHaveValue("Keep this draft");
    await expect(
      dialog.getByRole("button", { name: "Create task" }),
    ).toBeEnabled();
    expect(
      await api.requestAll(listTasksRoute, { query: { project: team.key } }),
    ).toHaveLength(0);
  });

  test("compose retains an assignee when the members refresh fails", async ({
    page,
  }) => {
    const { api, team } = await setup();
    const reader = await newReader(api, team);
    await signIn(page, admin);
    const open = page.getByRole("button", { name: "Create new task" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const membersPath = `/api/v1/projects/${team.key}/members`;
    const membersLoaded = page.waitForResponse(
      (response) => new URL(response.url()).pathname === membersPath,
    );
    await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
    expect((await membersLoaded).status()).toBe(200);
    await dialog
      .getByRole("textbox", { name: "Title" })
      .fill("Keep the assignee");
    const assignee = propertyChip(dialog, "Assignee");
    await chooseFromChip(assignee, reader.user.displayName);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const { failed, recover } = await failRead(page, membersPath);
    await open.click();
    expect((await failed).status()).toBe(429);
    await expect(assignee).toHaveAccessibleName(
      `Assignee: ${reader.user.displayName}`,
    );
    await expectOnlyFailedRead(dialog, "Assignee");
    const create = dialog.getByRole("button", { name: "Create task" });
    await recover();
    const retried = page.waitForResponse(
      (response) => new URL(response.url()).pathname === membersPath,
    );
    await dialog
      .locator('[data-field="assigneeId"]')
      .getByRole("button", { name: "Retry" })
      .click();
    expect((await retried).status()).toBe(200);
    await expect(assignee).toHaveAccessibleName(
      `Assignee: ${reader.user.displayName}`,
    );
    await expect(create).toBeEnabled();
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await create.click();
    const response = await created;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).toMatchObject({
      assigneeId: reader.user.id,
    });
  });

  test("compose retains the draft and retries a failed status lookup", async ({
    page,
  }) => {
    const { team } = await setup();
    await signIn(page, admin);
    await page.getByRole("button", { name: "Create new task" }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const path = `/api/v1/projects/${team.key}/statuses`;
    const { failed, recover } = await failRead(page, path);
    await dialog.getByRole("textbox", { name: "Title" }).fill("Keep the title");
    await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
    expect((await failed).status()).toBe(429);
    const status = propertyChip(dialog, "Status");
    await expectOnlyFailedRead(dialog, "Status");
    const create = dialog.getByRole("button", { name: "Create task" });
    await recover();
    const retried = page.waitForResponse(
      (response) => new URL(response.url()).pathname === path,
    );
    await dialog
      .locator('[data-field="statusId"]')
      .getByRole("button", { name: "Retry" })
      .click();
    expect((await retried).status()).toBe(200);
    await expect(status).toBeEnabled();
    await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Keep the title",
    );
    await expect(create).toBeEnabled();
  });

  test("compose replaces a status deleted during a failed lookup with the default status", async ({
    page,
  }) => {
    const { api, team } = await setup();
    const params = { key: team.key };
    const { data: kept } = await api.request(listStatusesRoute, { params });
    const deleted = await api.request(createStatusRoute, {
      params,
      body: { name: "Waiting", type: "started", color: "#5e6ad2" },
    });
    await signIn(page, admin);
    const open = page.getByRole("button", { name: "Create new task" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
    await dialog.getByRole("textbox", { name: "Title" }).fill("Keep going");
    const status = propertyChip(dialog, "Status");
    await chooseFromChip(status, deleted.name);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const { failed, recover } = await failRead(
      page,
      `/api/v1/projects/${team.key}/statuses`,
    );
    await page.clock.setFixedTime(Date.now() + 31_000);
    await open.click();
    expect((await failed).status()).toBe(429);
    await expect(status).toHaveAccessibleName(`Status: ${deleted.name}`);
    await expectOnlyFailedRead(dialog, "Status");
    const moveTo = kept.find(({ type }) => type === "started")?.id;
    if (moveTo === undefined) throw new Error("The team has no started status");
    await api.request(deleteStatusRoute, {
      params: { id: deleted.id },
      query: { moveTo },
    });
    await recover();
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(status).toBeEnabled();
    await expect(status).toHaveAccessibleName("Status: Default (Backlog)");
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await dialog.getByRole("button", { name: "Create task" }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).not.toHaveProperty("statusId");
  });

  test("compose keeps its fields and description when the first members lookup fails", async ({
    page,
  }) => {
    const { api, team } = await setup();
    const reader = await newReader(api, team);
    await signIn(page, admin);
    await page.getByRole("button", { name: "Create new task" }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const { failed, recover } = await failRead(
      page,
      `/api/v1/projects/${team.key}/members`,
    );
    await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
    expect((await failed).status()).toBe(429);
    await expectOnlyFailedRead(dialog, "Assignee");
    const description = dialog.getByRole("textbox", { name: "Description" });
    await description.fill("Ask ");
    await recover();
    await dialog.getByRole("button", { name: "Retry" }).click();
    await expect(propertyChip(dialog, "Assignee")).toBeEnabled();
    await expect(
      dialog.getByRole("button", { name: "Create task" }),
    ).toBeEnabled();
    await expect(description).toHaveText("Ask");
    await description.pressSequentially(`@${reader.user.handle}`);
    await expect(
      dialog
        .getByRole("listbox", { name: "Mentions" })
        .getByRole("option", { name: reader.user.displayName }),
    ).toBeVisible();
  });
});

test("compose clears a refused project even when it remains eligible", async ({
  page,
}) => {
  const { team, first } = await setup();
  await signIn(page, admin);
  await page.getByRole("button", { name: "Create new task" }).click();
  const dialog = page.getByRole("dialog", { name: "New task" });
  const options = projectsAnswered(page, team.key);
  await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
  expect((await options).status()).toBe(200);
  await dialog
    .getByRole("textbox", { name: "Title" })
    .fill("Retry without a project");
  const project = dialog.getByRole("combobox", { name: "Project" });
  await project.selectOption(first.id);
  const slug = "team-not-in-outcome";
  await page.route(
    "**/api/v1/tasks",
    (route) =>
      route.fulfill({
        status: 422,
        contentType: problemMediaType,
        json: { type: problemType(slug), ...problemCatalog[slug] },
      }),
    { times: 1 },
  );
  const create = dialog.getByRole("button", { name: "Create task" });
  await expect(create).toBeEnabled();
  const refused = answered(page, "POST", /\/api\/v1\/tasks$/);
  const refreshed = projectsAnswered(page, team.key);
  await create.click();
  const refusal = await refused;
  expect(refusal.status()).toBe(422);
  expect(refusal.request().postDataJSON()).toMatchObject({
    outcomeId: first.id,
  });
  expect((await refreshed).status()).toBe(200);
  await expect(project.getByRole("option", { name: first.name })).toHaveCount(
    1,
  );
  await expect(project).toHaveValue("");
  await expect(create).toBeEnabled();
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await create.click();
  const response = await created;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).not.toHaveProperty("outcomeId");
});

for (const slug of ["team-not-in-outcome", "outcome-archived"] as const) {
  test(`compose clears a refused project and keeps the draft after ${slug}`, {
    tag: slug === "team-not-in-outcome" ? "@full" : [],
  }, async ({ page }) => {
    const { api, team, other, shared, elsewhere } = await setup();
    await signIn(page, admin);
    await page.goto(`/teams/${other.key}`);
    const initial = projectsAnswered(page, other.key);
    await teamComposerButton(page).click();
    expect((await initial).status()).toBe(200);
    const dialog = page.getByRole("dialog", { name: "New task" });
    const title = dialog.getByRole("textbox", { name: "Title" });
    const project = dialog.getByRole("combobox", { name: "Project" });
    const create = dialog.getByRole("button", { name: "Create task" });
    await title.fill("Keep the rest of the task");
    await chooseFromChip(propertyChip(dialog, "Priority"), "High");
    await project.selectOption(shared.id);
    if (slug === "outcome-archived") {
      await api.request(archiveOutcomeRoute, { params: { id: shared.id } });
    } else {
      await api.request(updateOutcomeRoute, {
        params: { id: shared.id },
        body: { teamIds: [team.id] },
      });
    }
    const problem = { type: problemType(slug), ...problemCatalog[slug] };
    await page.route(
      "**/api/v1/tasks",
      (route) =>
        route.fulfill({
          status: 422,
          contentType: problemMediaType,
          json: problem,
        }),
      { times: 1 },
    );
    await expect(create).toBeEnabled();
    const lookup = await holdRequest(page, projectsFor(other.key));
    const refreshed = projectsAnswered(page, other.key);
    const refused = answered(page, "POST", /\/api\/v1\/tasks$/);
    try {
      await create.click();
      const response = await refused;
      expect(response.status()).toBe(422);
      expect(response.request().postDataJSON()).toMatchObject({
        outcomeId: shared.id,
      });
      await lookup.requested;
      await expect(project).toHaveAccessibleDescription(problem.title);
      await expect(project).toHaveValue("");
      await expect(
        project.getByRole("option", { name: shared.name }),
      ).toHaveCount(0);
      await expect(create).toBeDisabled();
    } finally {
      lookup.release();
    }
    expect((await refreshed).status()).toBe(200);
    await expect(project).toBeEnabled();
    await expect(project).toHaveValue("");
    await expect(
      project.getByRole("option", { name: shared.name }),
    ).toHaveCount(0);
    await expect(
      project.getByRole("option", { name: elsewhere.name }),
    ).toHaveCount(1);
    await expect(project).toHaveAccessibleDescription(problem.title);
    await expect(title).toHaveValue("Keep the rest of the task");
    await expect(create).toBeEnabled();
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await create.click();
    const creation = await created;
    expect(creation.status()).toBe(201);
    const body = creation.request().postDataJSON();
    expect(body).toMatchObject({
      projectId: other.id,
      priority: 2,
      title: "Keep the rest of the task",
    });
    expect(body).not.toHaveProperty("outcomeId");
  });
}

test("returning to a task hides the cached project until access is confirmed", async ({
  page,
}) => {
  const { api, team, other, shared } = await setup();
  const reader = await newReader(api, other);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: other.id,
      title: "Check project access",
      outcomeId: shared.id,
    },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const link = page.locator(`a[href="/project/${shared.id}"]`);
  await expect(link).toHaveText(shared.name);
  await page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: other.name })
    .click();
  await expect(page.getByRole("heading", { name: other.name })).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: null },
  });
  await api.request(updateOutcomeRoute, {
    params: { id: shared.id },
    body: { teamIds: [team.id] },
  });
  const path = `/api/v1/outcomes/${shared.id}`;
  const lookup = await holdRequest(page, (url) => url.pathname === path);
  const denied = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path,
  );
  try {
    await page.goBack();
    await lookup.requested;
    await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Project: loading", exact: true }),
    ).toHaveText("");
    await expect(link).toHaveCount(0);
    await expect(page.getByText(shared.name, { exact: false })).toHaveCount(0);
  } finally {
    lookup.release();
  }
  expect((await denied).status()).toBe(404);
  await expect(link).toHaveCount(0);
  await expect(page.getByText(shared.name, { exact: false })).toHaveCount(0);
});

test.describe("Requests held during task edits", () => {
  test("compose offers projects for the selected team and a move clears the link", async ({
    page,
  }) => {
    const { team, other, first, elsewhere, shared } = await setup();
    await signIn(page, admin);
    const detail = projectRead(page, first);
    await page.goto(`/project/${first.id}`);
    expect(await detail).toMatchObject(totals(first, 0));
    await expect(page.getByText("0 of 0 tasks done").first()).toBeVisible();
    await expect(page.getByText("No tasks yet", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create new task" }).click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const teamSelect = dialog.getByRole("combobox", { name: "Team" });
    const projectSelect = dialog.getByRole("combobox", { name: "Project" });
    const initial = projectsAnswered(page, team.key);
    await teamSelect.selectOption(team.id);
    const choices = await projectRows(initial);
    expect(choices.find(({ id }) => id === first.id)).toMatchObject(
      totals(first, 0),
    );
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
    await expect(
      dialog.getByRole("button", { name: "Create task" }),
    ).toBeEnabled();
    const afterCreate = projectRead(page, first);
    const refreshed = projectsAnswered(page, team.key);
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    const taskList = await holdRequest(
      page,
      (url) =>
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("outcome") === first.id &&
        url.searchParams.get("archived") === "false",
    );
    try {
      await dialog.getByRole("button", { name: "Create task" }).click();
      await taskList.requested;
      const creation = await created;
      expect(creation.status()).toBe(201);
      expect(creation.request().postDataJSON()).toMatchObject({
        projectId: team.id,
        outcomeId: first.id,
      });
      expect(await afterCreate).toMatchObject(totals(first, 1));
      const updated = await projectRows(refreshed);
      expect(updated.find(({ id }) => id === first.id)).toMatchObject(
        totals(first, 1),
      );
    } finally {
      taskList.release();
    }
    await page.getByRole("link", { name: "Open", exact: true }).click();
    await expect(
      page.getByRole("button", { name: `Project: ${first.name}` }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Move to team…" }).click();
    const move = page.getByRole("dialog", { name: /Move/ });
    await move.getByLabel("Team").selectOption(other.id);
    const nextTask = await holdRequest(page, (url) =>
      url.pathname.startsWith(`/api/v1/tasks/${other.key}-`),
    );
    const cleared = projectRead(page, first, 0);
    const moved = answered(page, "PATCH", /\/api\/v1\/tasks\//);
    try {
      await move.getByRole("button", { name: "Move" }).click();
      expect((await moved).status()).toBe(200);
      await nextTask.requested;
      expect(await cleared).toMatchObject(totals(first, 0));
    } finally {
      nextTask.release();
    }
    await expect(
      page.getByRole("button", { name: "Project: No project" }),
    ).toBeVisible();
    await expect(
      page.getByText(`removed the task from project ${first.name}`),
    ).toBeVisible();
    const afterMove = projectsAnswered(page, other.key);
    await page.getByRole("button", { name: "Project: No project" }).click();
    expect((await afterMove).status()).toBe(200);
    const menu = page.getByRole("menu");
    await expect(
      menu.getByRole("menuitem", { name: elsewhere.name }),
    ).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: shared.name }),
    ).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: first.name })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");
    const list = projectsAnswered(page);
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    const rows = await projectRows(list);
    expect(rows.find(({ id }) => id === first.id)).toMatchObject(
      totals(first, 0),
    );
  });

  test("reopening compose during a team switch waits for members and drops an incompatible assignee", async ({
    page,
  }) => {
    const { api, team, other } = await setup();
    const reader = await newReader(api, team);
    await signIn(page, admin);
    const open = page.getByRole("button", { name: "Create new task" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    const teamSelect = dialog.getByRole("combobox", { name: "Team" });
    const assignee = propertyChip(dialog, "Assignee");
    const create = dialog.getByRole("button", { name: "Create task" });
    await teamSelect.selectOption(team.id);
    await dialog
      .getByRole("textbox", { name: "Title" })
      .fill("Recheck the assignee");
    await chooseFromChip(assignee, reader.user.displayName);
    const path = `/api/v1/projects/${other.key}/members`;
    const lookup = await holdRequest(page, (url) => url.pathname === path);
    const members = page.waitForResponse(
      (response) => new URL(response.url()).pathname === path,
    );
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    try {
      await teamSelect.selectOption(other.id);
      await lookup.requested;
      await expect(propertyChip(dialog, "Status")).toHaveCount(1);
      await expect(assignee).toHaveCount(1);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      const options = projectsAnswered(page, other.key);
      await open.click();
      expect((await options).status()).toBe(200);
      await expect(
        dialog.getByRole("combobox", { name: "Project" }),
      ).toBeEnabled();
      await expect(teamSelect).toHaveValue(other.id);
      await expect(create).toBeDisabled();
      await dialog.getByRole("textbox", { name: "Title" }).press("Enter");
    } finally {
      lookup.release();
    }
    expect((await members).status()).toBe(200);
    await expect(dialog).toBeHidden();
    const response = await created;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).not.toHaveProperty("assigneeId");
    expect((await response.json()).task).toMatchObject({
      projectId: other.id,
      assigneeId: null,
      title: "Recheck the assignee",
    });
  });

  test("linking, changing and clearing a project refresh the affected detail and list totals", async ({
    page,
  }) => {
    const { api, team, first, second } = await setup();
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title: "Check project totals",
        outcomeId: first.id,
      },
    });
    for (const outcomeId of [second.id, null]) {
      await api.request(updateTaskRoute, {
        params: { ref: task.id },
        body: { outcomeId },
      });
    }
    await signIn(page, admin);
    const primed = [projectRead(page, first), projectRead(page, second)];
    await page.goto(`/tasks/${task.identifier}`);
    expect(await Promise.all(primed)).toMatchObject([
      totals(first, 0),
      totals(second, 0),
    ]);
    const picker = page.getByRole("button", { name: /^Project:/ });
    const open = async () => {
      const options = projectsAnswered(page, team.key);
      await picker.click();
      await expect(
        page.getByRole("menuitem", { name: first.name }),
      ).toBeVisible();
      return projectRows(options);
    };
    for (const [from, to] of [
      [null, first],
      [first, second],
      [second, null],
    ] as const) {
      const before = await open();
      for (const project of [first, second]) {
        expect(before.find(({ id }) => id === project.id)).toMatchObject(
          totals(project, project === from ? 1 : 0),
        );
      }
      const patch = await holdRequest(
        page,
        (url) => url.pathname === `/api/v1/tasks/${task.identifier}`,
        "PATCH",
      );
      const written = answered(page, "PATCH", /\/api\/v1\/tasks\//);
      try {
        await page
          .getByRole("menuitem", { name: to?.name ?? "No project" })
          .click();
        await patch.requested;
        await open();
      } finally {
        patch.release();
      }
      const list = projectsAnswered(page, team.key);
      const affected = [first, second].filter(
        (project) => project === from || project === to,
      );
      const details = affected.map((project) => ({
        project,
        response: projectRead(page, project),
      }));
      expect((await written).status()).toBe(200);
      const rows = await projectRows(list);
      for (const { project, response } of details) {
        const expected = totals(project, project === to ? 1 : 0);
        expect(rows.find(({ id }) => id === project.id)).toMatchObject(
          expected,
        );
        expect(await response).toMatchObject(expected);
      }
      await page.keyboard.press("Escape");
      await expect(picker).toHaveAccessibleName(
        `Project: ${to?.name ?? "No project"}`,
      );
    }
  });
});
