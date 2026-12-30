import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  answered,
  changeCheckAnswered,
  nextChangeCheck,
  returnToWindow,
} from "./api.ts";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, type Request, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

async function projectPage() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `W${suffix}`, name: `Workshop ${suffix}` },
  });
  const project = await api.request(createOutcomeRoute, {
    body: { leadTeamId: team.id, name: `Market ${suffix}` },
  });
  const createTask = async (title: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, outcomeId: project.id, title },
      })
    ).task;
  return { api, team, project, createTask, path: `/project/${project.id}` };
}

async function poll(page: Page) {
  const checked = changeCheckAnswered(page);
  await nextChangeCheck(page);
  await checked;
}

test("a teammate's changes update the project and the list while an open edit stays in place", async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  const { api, team, project, path, createTask } = await projectPage();
  const reader = await newReader(api, team);
  const privateTeam = await api.request(createProjectRoute, {
    body: { key: `H${uniqueSuffix().toUpperCase()}`, name: "Private workshop" },
  });
  await api.request(updateOutcomeRoute, {
    params: { id: project.id },
    body: { teamIds: [team.id, privateTeam.id] },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: privateTeam.id,
      outcomeId: project.id,
      title: "Private work",
    },
  });
  for (let i = 1; i < 50; i++) {
    await api.request(createOutcomeRoute, {
      body: { leadTeamId: team.id, name: `Other project ${i}` },
    });
  }
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const started = statuses.find(({ type }) => type === "started");
  const done = statuses.find(({ type }) => type === "completed");
  if (!started || !done) throw new Error("Expected started and done statuses");

  await page.setViewportSize({ width: 1280, height: 850 });
  await page.clock.install();
  const ready = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, path);
  await ready;
  await expect(page.getByText("No tasks yet")).toBeVisible();
  await poll(page);
  const task = await createTask("Pack the samples");
  await poll(page);
  await expect(page.getByRole("link", { name: task.title })).toBeVisible();
  await expect(page.getByText("0 of 1 tasks done").first()).toBeVisible();

  const name = page.getByRole("textbox", { name: "Project name" });
  await name.fill("Keep the project title draft");
  const reads = new Map<Request, { path: string; status?: number }>();
  let collecting = false;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (collecting && url.pathname.startsWith("/api/v1/"))
      reads.set(request, { path: url.pathname + url.search });
  });
  page.on("response", (response) => {
    const read = reads.get(response.request());
    if (collecting && read) read.status = response.status();
  });
  const paths = () => Array.from(reads.values(), ({ path }) => path);
  const change = async (statusId: typeof done.id) =>
    api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { statusId },
    });
  const progressName = `${project.name} progress`;
  const progress = page.getByRole("progressbar", { name: progressName });
  const measure = async (screen: string, update: () => Promise<unknown>) => {
    reads.clear();
    await update();
    const teamsRead = page.waitForResponse(
      (response) =>
        reads.has(response.request()) &&
        new URL(response.url()).pathname === "/api/v1/projects",
    );
    collecting = true;
    await poll(page);
    await teamsRead;
    const responseStatuses = () =>
      Array.from(reads.values(), ({ status }) => status);
    await expect
      .poll(
        () =>
          responseStatuses().filter((status) => status === undefined).length,
      )
      .toBe(0);
    collecting = false;
    await info.attach(screen, {
      body: JSON.stringify({
        requests: paths(),
        responses: responseStatuses(),
      }),
      contentType: "application/json",
    });
    expect(
      responseStatuses().every(
        (status) => status !== undefined && status >= 200 && status < 300,
      ),
    ).toBe(true);
  };
  await measure("project detail", () => change(started.id));
  await expect(page.getByText("In Progress").first()).toBeVisible();
  expect(
    paths().filter((url) => url === `/api/v1/outcomes/${project.id}`),
  ).toHaveLength(1);
  await expect(progress).toHaveAttribute("value", "25");
  const explanation = /Only tasks from the teams shown count.*one quarter each/;
  await expect(progress).toHaveAccessibleDescription(explanation);
  await expect(page.getByText(explanation)).toHaveCount(1);
  await expect(page.getByRole("progressbar")).toHaveCount(2);
  await expect(
    page.getByRole("progressbar", {
      name: `${team.name} (${team.key}) progress`,
    }),
  ).toHaveAttribute("value", "25");
  await expect(name).toHaveValue("Keep the project title draft");
  await expect(name).toBeFocused();
  await name.fill(project.name);
  const description = page.getByRole("textbox", { name: "Description" });
  await description.fill("Keep the project description draft");
  await change(done.id);
  await poll(page);
  await expect(progress).toHaveAttribute("value", "100");
  await expect(description).toHaveText("Keep the project description draft");
  await expect(description).toBeFocused();
  const listPath = `/projects?team=${team.key}`;
  await page.goto(listPath);
  await expect(page.getByRole("progressbar")).toHaveCount(50);
  await poll(page);
  await measure("50-project list", () => change(started.id));
  await expect(progress).toHaveAttribute("value", "25");
  expect(
    paths().filter((url) => /^\/api\/v1\/outcomes\?/.test(url)),
  ).toHaveLength(1);
  expect(
    paths().filter((url) => url.startsWith("/api/v1/outcomes/")),
  ).toHaveLength(0);
  await page.getByRole("link", { name: project.name }).click();
  await expect(page.getByText("0 of 1 tasks done").first()).toBeVisible();
  const savedTask = page.getByRole("link", { name: task.title });
  await expect(savedTask).toBeVisible();
  await setWorkerOffline(page.context(), true);
  await page.goBack();
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await expect(progress).toHaveAttribute("value", "25");
  await page.getByRole("link", { name: project.name }).click();
  await expect(savedTask).toBeVisible();
  await expect(progress).toHaveAttribute("value", "25");
  await page.goBack();
  await page
    .getByRole("link", { name: "Other project 1", exact: true })
    .click();
  await expect(page.getByText("Not available offline")).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("archiving a project while its start date is open returns focus to the heading", async ({
  page,
  browser,
}) => {
  const { api, team, project, path } = await projectPage();
  const reader = await newReader(api, team);
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === `/api/v1/outcomes/${project.id}`
    )
      patches.push(request.postDataJSON());
  });
  try {
    await openSignedIn(page, reader.api, path);
    const start = page.getByRole("button", { name: /^Start date: / });
    const input = page.getByLabel("Start date", { exact: true });
    await start.focus();
    await page.keyboard.press("Enter");
    await input.fill("2026-02-01");
    await expect(input).toBeFocused();

    await openSignedIn(other, api, path);
    await other.getByRole("button", { name: "Project actions" }).click();
    await other.getByRole("menuitem", { name: "Archive", exact: true }).click();
    await expect(
      other.getByRole("textbox", { name: "Project name" }),
    ).toHaveJSProperty("readOnly", true);

    await returnToWindow(page);
    await expect(input).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: project.name, level: 1 }),
    ).toBeFocused();
    expect(patches).toEqual([]);
  } finally {
    await elsewhere.close();
  }
});

for (const width of [1280, 390]) {
  test(`at ${width}px project display persists across another project and a fresh address`, async ({
    page,
  }) => {
    const { api, team, project, path, createTask } = await projectPage();
    const other = await api.request(createOutcomeRoute, {
      body: { leadTeamId: team.id, name: `Other ${project.name}` },
    });
    const reader = await newReader(api, team);
    const task = await createTask("Wrap the display pieces");
    const address = `${path}?tasksTeam=${team.key}#project-tasks`;
    await page.setViewportSize({ width, height: 850 });
    await openSignedIn(page, reader.api, path);
    const display = page.getByRole("button", { name: "Display options" });
    await expect(display).toBeVisible();
    await expectNoHorizontalScroll(page);
    await display.press("Enter");
    const option = (name: string) =>
      page.getByRole("menuitemradio", { name, exact: true });
    const saved = answered(page, "POST", /\/api\/v1\/view-preferences$/);
    for (const name of ["Board", "Priority", "Newest created", "None"]) {
      const choice =
        name === "Priority"
          ? page
              .getByRole("group", { name: "Grouping" })
              .getByRole("menuitemradio", { name })
          : option(name);
      await choice.press("Enter");
    }
    const parent = page.getByRole("menuitemcheckbox", {
      name: "Parent",
      exact: true,
    });
    const wasChecked = await parent.getAttribute("aria-checked");
    await parent.press("Enter");
    await page.keyboard.press("Escape");
    expect((await saved).status()).toBe(201);
    await expect(page).toHaveURL(path);
    await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
    const taskLink = page.getByRole("link", { name: task.title });
    await taskLink.press("Enter");
    await expect(page).toHaveURL(`/tasks/${task.identifier}`);
    await expect(
      page.getByRole("heading", { name: task.title, level: 1 }),
    ).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
    await page.getByRole("link", { name: "All projects" }).click();
    await page.getByRole("link", { name: other.name, exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "Project name" }),
    ).toHaveValue(other.name);
    await page.goto(address);
    await expect(
      page.getByRole("textbox", { name: "Project name" }),
    ).toHaveValue(project.name);
    await expect(
      page.getByRole("link", { name: "Show all tasks" }),
    ).toBeVisible();
    if (width >= 1280) {
      await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
    } else {
      await expect(page.getByRole("region", { name: "Board" })).toHaveCount(0);
    }
    await display.press("Enter");
    for (const name of [
      ...(width >= 1280 ? ["Board"] : []),
      "Newest created",
      "None",
    ])
      await expect(option(name)).toHaveAttribute("aria-checked", "true");
    await expect(parent).toHaveAttribute(
      "aria-checked",
      wasChecked === "true" ? "false" : "true",
    );
    await expect(
      page
        .getByRole("group", { name: "Grouping" })
        .getByRole("menuitemradio", { name: "Priority" }),
    ).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
  });
}

test("project tasks group by assignee across two teams, Display fits at 1440x900, and New task sets the project unless archived or unjoined", async ({
  page,
}) => {
  const { api, team, project, path } = await projectPage();
  const second = await api.request(createProjectRoute, {
    body: { key: `B${uniqueSuffix().toUpperCase()}`, name: "Second workshop" },
  });
  await api.request(updateOutcomeRoute, {
    params: { id: project.id },
    body: { teamIds: [team.id, second.id] },
  });
  const reader = await newReader(api, team);
  const teammate = await newReader(api, second);
  await api.request(setProjectMemberRoute, {
    params: { key: second.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: teammate.user.id },
    body: { role: "member" },
  });
  const add = (
    projectId: typeof team.id,
    title: string,
    assigneeId?: typeof reader.user.id,
  ) =>
    api.request(createTaskRoute, {
      body: { projectId, outcomeId: project.id, title, assigneeId },
    });
  await add(team.id, "First team mine", reader.user.id);
  await add(second.id, "Second team mine", reader.user.id);
  await add(second.id, "Second team teammate", teammate.user.id);
  await add(team.id, "Unclaimed task");

  await page.setViewportSize({ width: 1440, height: 900 });
  await openSignedIn(page, reader.api, path);
  const tasksSection = page.locator("#project-tasks");
  const display = tasksSection.getByRole("button", { name: "Display options" });
  await display.focus();
  await page.keyboard.press("Shift+V");
  const menu = page.getByRole("menu", { name: "Display options" });
  await expect(menu).toBeVisible();
  const fits = await menu.evaluate((el) => el.scrollHeight <= el.clientHeight);
  expect(fits).toBe(true);
  const lastBox = await menu.locator('[role^="menuitem"]').last().boundingBox();
  expect(lastBox).not.toBeNull();
  expect((lastBox?.y ?? 901) + (lastBox?.height ?? 0)).toBeLessThanOrEqual(900);

  const saved = answered(page, "POST", /\/api\/v1\/view-preferences$/);
  await menu
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Assignee", exact: true })
    .click();
  await page.keyboard.press("Escape");
  expect((await saved).status()).toBe(201);

  await page.keyboard.press("Control+b");
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  const backToList = answered(page, "POST", /\/api\/v1\/view-preferences$/);
  await page.keyboard.press("Control+b");
  await expect(page.getByRole("region", { name: "Board" })).toHaveCount(0);
  expect((await backToList).status()).toBe(201);

  const headings = tasksSection.locator("section h2");
  await expect(headings).toHaveText([
    new RegExp(`^${reader.user.displayName}\\s*2$`),
    new RegExp(`^${teammate.user.displayName}\\s*1$`),
    /^Unassigned\s*1$/,
  ]);
  await expect(
    tasksSection.getByRole("link", { name: "First team mine" }),
  ).toBeVisible();
  await expect(
    tasksSection.getByRole("link", { name: "Second team mine" }),
  ).toBeVisible();

  const newTaskButton = tasksSection.getByRole("button", {
    name: "New task",
    exact: true,
  });
  await expect(newTaskButton).toBeVisible();
  await newTaskButton.click();
  const composer = page.getByRole("dialog", { name: "New task" });
  await expect(composer.getByLabel("Project", { exact: true })).toHaveValue(
    project.id,
  );
  await composer.getByRole("textbox", { name: "Title" }).fill("From button");
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await composer
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  expect((await created).status()).toBe(201);
  await expect(composer).toHaveCount(0);
  await expect(
    tasksSection.getByRole("link", { name: "From button" }),
  ).toBeVisible();

  await api.request(archiveOutcomeRoute, { params: { id: project.id } });
  await returnToWindow(page);
  await expect(newTaskButton).toHaveCount(0);

  const publicTeam = await api.request(createProjectRoute, {
    body: {
      key: `P${uniqueSuffix().toUpperCase()}`,
      name: "Public only",
      visibility: "public",
    },
  });
  const publicProject = await api.request(createOutcomeRoute, {
    body: { leadTeamId: publicTeam.id, name: "Public work" },
  });
  await page.goto(`/project/${publicProject.id}`);
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveValue(
    publicProject.name,
  );
  await expect(newTaskButton).toHaveCount(0);
});

test("the command menu opens a project by name and keeps the matching task", async ({
  page,
}) => {
  const { api, team, project, path, createTask } = await projectPage();
  const task = await createTask(`Pack for ${project.name}`);
  await api.request(updateOutcomeRoute, {
    params: { id: project.id },
    body: { state: "completed" },
  });
  const archived = await api.request(createOutcomeRoute, {
    body: { name: `Old ${project.name}`, leadTeamId: team.id },
  });
  await api.request(archiveOutcomeRoute, { params: { id: archived.id } });
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  const search = menu.getByRole("combobox");
  await search.fill(project.name);
  const jump = menu.getByRole("option", {
    name: `Go to project: ${project.name}`,
  });
  await expect(
    menu.getByRole("option", { name: new RegExp(task.title) }),
  ).toBeVisible();
  await expect(jump).toBeVisible();
  await expect(
    menu.getByRole("option", { name: new RegExp(archived.name) }),
  ).toHaveCount(0);
  await search.press("Enter");
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveValue(
    project.name,
  );
  await setWorkerOffline(page.context(), true);
  await page
    .getByRole("button", { name: "Display options" })
    .press("Control+k");
  await search.fill(project.name);
  await expect(jump).toBeVisible();
});

test("a blank task uses a participating team and a resumed draft keeps its choices", async ({
  page,
}) => {
  const { api, team, project, path } = await projectPage();
  const other = await api.request(createProjectRoute, {
    body: { key: `A${uniqueSuffix().toUpperCase()}`, name: "Assembly" },
  });
  const reader = await newReader(api, other);
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await openSignedIn(page, reader.api, `/teams/${other.key}`);
  const composer = page.getByRole("dialog", { name: "New task" });
  const title = composer.getByRole("textbox", { name: "Title" });
  const teamChoice = composer.getByLabel("Team");
  const projectChoice = composer.getByLabel("Project", { exact: true });
  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .press("Enter");
  await expect(teamChoice).toHaveValue(other.id);
  await title.fill("Arrange the shelves");
  await composer
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(composer).toHaveCount(0);
  await page.goto(path);
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveValue(
    project.name,
  );
  await page.getByRole("button", { name: "Display options" }).focus();
  await page.keyboard.press("c");
  await expect(teamChoice).toHaveValue(team.id);
  await expect(projectChoice).toHaveValue(project.id);
  await title.fill("Collect the price cards");
  const saved = answered(page, "POST", /\/api\/v1\/tasks$/);
  await composer
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  const response = await saved;
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({
    task: { projectId: team.id, outcomeId: project.id },
  });
  await expect(composer).toHaveCount(0);
  await page.getByRole("button", { name: "Display options" }).focus();
  await page.keyboard.press("c");
  await expect(projectChoice).toHaveValue(project.id);
  await projectChoice.selectOption("");
  await teamChoice.selectOption(other.id);
  await title.fill("Keep this task outside the project");
  await page.keyboard.press("Escape");
  await expect(composer).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(teamChoice).toHaveValue(other.id);
  await expect(projectChoice).toHaveValue("");
  await expect(title).toHaveValue("Keep this task outside the project");
  await composer.getByRole("button", { name: "Discard" }).click();
  const publicTeam = await api.request(createProjectRoute, {
    body: {
      key: `P${uniqueSuffix().toUpperCase()}`,
      name: "Public workshop",
      visibility: "public",
    },
  });
  const publicProject = await api.request(createOutcomeRoute, {
    body: { name: "Public market", leadTeamId: publicTeam.id },
  });
  await page.goto(`/project/${publicProject.id}`);
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveValue(
    publicProject.name,
  );
  await page.getByRole("button", { name: "Display options" }).press("c");
  await expect(teamChoice).toHaveValue(team.id);
  await expect(projectChoice).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(composer).toHaveCount(0);
  await page.goto(path);
  await expect(page.getByRole("textbox", { name: "Project name" })).toHaveValue(
    project.name,
  );
  await setWorkerOffline(page.context(), true);
  await page.getByRole("button", { name: "Display options" }).press("c");
  await expect(projectChoice).toHaveValue(project.id);
  await expect(
    composer.getByRole("button", { name: "Create task", exact: true }),
  ).toBeDisabled();
});

async function heldMissingProject(page: Page, id: string, queue = true) {
  const saveArrived = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const readArrived = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let saveReleased = false;
  await page.route(`**/api/v1/outcomes/${id}`, async (route) => {
    const request = route.request();
    if (request.method() === "PATCH" && request.postDataJSON().name) {
      saveArrived.resolve();
      await releaseSave.promise;
    } else if (request.method() === "PATCH") {
      settled.resolve();
      return route.fulfill({ status: 403 });
    } else {
      if (!saveReleased) return route.fallback();
      readArrived.resolve();
      await releaseRead.promise;
    }
    await route.fulfill({
      status: 404,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:not-found",
        title: "Not found",
        status: 404,
      },
    });
  });
  const name = page.getByRole("textbox", { name: "Project name" });
  await name.fill("Changed project");
  if (queue) {
    await page.getByRole("button", { name: "State: Backlog" }).click();
    await saveArrived.promise;
    await page.getByRole("menuitem", { name: "Planned", exact: true }).click();
  } else {
    await name.press("Enter");
    await saveArrived.promise;
  }
  return {
    releaseSave: () => {
      saveReleased = true;
      releaseSave.resolve();
    },
    readArrived: readArrived.promise,
    releaseRead: releaseRead.resolve,
    settled: settled.promise,
  };
}

test("a late missing project answer leaves the next project and its focus alone", async ({
  page,
}) => {
  const { api, team, project, path } = await projectPage();
  const next = await api.request(createOutcomeRoute, {
    body: { leadTeamId: team.id, name: `Next project ${team.key}` },
  });
  await openSignedIn(page, api, path);
  await expect(page.getByLabel("Project name")).toBeVisible();
  const held = await heldMissingProject(page, project.id);
  await page.getByRole("link", { name: "All projects" }).click();
  await page.getByRole("link", { name: next.name, exact: true }).click();
  const name = page.getByRole("textbox", { name: "Project name" });
  await name.focus();
  held.releaseSave();
  await held.readArrived;
  held.releaseRead();
  await held.settled;
  await expect(page).toHaveURL(`/project/${next.id}`);
  await expect(name).toBeFocused();
});

test("a late missing project answer does not cancel a task being opened", async ({
  page,
}) => {
  const { project, path, api, createTask } = await projectPage();
  const task = await createTask("Open the task");
  await openSignedIn(page, api, path);
  await expect(page.getByRole("link", { name: task.title })).toBeVisible();
  const held = await heldMissingProject(page, project.id, false);
  const taskArrived = Promise.withResolvers<void>();
  const releaseTask = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${task.identifier}?*`, async (route) => {
    taskArrived.resolve();
    await releaseTask.promise;
    await route.continue();
  });
  await page.getByRole("link", { name: task.title }).click();
  await taskArrived.promise;
  held.releaseSave();
  await held.readArrived;
  held.releaseRead();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  releaseTask.resolve();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    task.title,
  );
});

test("a missing project keeps its draft after its display changes", async ({
  page,
}) => {
  const { project, team, path, api } = await projectPage();
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api, path);
  await expect(page.getByLabel("Project name")).toBeVisible();
  const held = await heldMissingProject(page, project.id);
  held.releaseSave();
  await held.readArrived;
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  held.releaseRead();
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Unsent project text" }),
  ).toContainText("Changed project");
});

test("a missing project keeps its draft after it is opened again", async ({
  page,
}) => {
  const { project, path, api } = await projectPage();
  await openSignedIn(page, api, path);
  await expect(page.getByLabel("Project name")).toBeVisible();
  const held = await heldMissingProject(page, project.id);
  await page.getByRole("link", { name: "All projects" }).click();
  const reopened = answered(
    page,
    "GET",
    new RegExp(`/api/v1/outcomes/${project.id}$`),
  );
  await page.getByRole("link", { name: project.name, exact: true }).click();
  await reopened;
  await expect(page).toHaveURL(path);
  await expect(page.getByLabel("Project name")).toBeVisible();
  held.releaseSave();
  await held.readArrived;
  held.releaseRead();
  await expect(page).toHaveURL(path);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Unsent project text" }),
  ).toContainText("Changed project");
});
