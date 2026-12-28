import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getOutcomeRoute,
  meRoute,
  updateOutcomeRoute,
} from "@resolay/schema";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { confirmConversion } from "./input-method.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the control with the keyboard");
}

test("create, filter, edit, remove a team with tasks, archive and restore", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Coast ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Names Harbor ${suffix}` },
  });
  const onlyFirst = await api.request(createOutcomeRoute, {
    body: { name: `Coast only ${suffix}`, leadTeamId: first.id },
  });
  const me = await api.request(meRoute);
  await openSignedIn(page, api, `/projects?team=${first.key}`);
  const excluded = page.getByRole("link", { name: onlyFirst.name });
  await expect(excluded).toBeVisible();
  await page.getByRole("button", { name: "Create project" }).first().click();
  const dialog = page.getByRole("dialog", {
    name: "Create project",
    exact: true,
  });
  await dialog.getByLabel("Name", { exact: true }).fill(`Shared ${suffix}`);
  await dialog.getByLabel("Lead team", { exact: true }).selectOption(first.id);
  await dialog
    .getByLabel(`${second.name} (${second.key})`, { exact: true })
    .check();
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await dialog.getByRole("button", { name: "Create project" }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const outcome = await response.json();
  await expect(page).toHaveURL(`/project/${outcome.id}`);
  await expect(page.getByText("0% ", { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel("Project name")).toHaveValue(`Shared ${suffix}`);
  await page.goBack();
  await expect(page).toHaveURL(`/projects?team=${first.key}`);
  const row = page.getByRole("row").filter({ hasText: `Shared ${suffix}` });
  await expect(
    row.getByRole("progressbar", { name: `Shared ${suffix} progress` }),
  ).toHaveAttribute("value", "0");
  await expect(row).toContainText("0%");
  await row.getByRole("link", { name: `Shared ${suffix}` }).click();
  const patch = async (action: () => Promise<void>) => {
    const reply = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
    await action();
    expect((await reply).status()).toBe(200);
  };
  await patch(async () => {
    await page.getByLabel("Project name").fill(`Revised ${suffix}`);
    await page.getByLabel("Project name").press("Enter");
  });
  await patch(async () => {
    await page.getByRole("button", { name: "State: Backlog" }).click();
    await page.getByRole("menuitem", { name: "Planned" }).click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${first.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await patch(async () => {
    await page
      .getByRole("button", { name: `Lead team: ${second.name}` })
      .click();
    await page
      .getByRole("menuitem", { name: `${first.name} (${first.key})` })
      .click();
  });
  await patch(async () => {
    await page.getByRole("button", { name: "Lead: No lead" }).click();
    await page.getByRole("menuitem", { name: me.displayName }).click();
  });
  await patch(() => page.getByLabel("Start date").fill("2026-02-01"));
  await patch(() => page.getByLabel("Target date").fill("2026-03-01"));
  await patch(async () => {
    await page
      .getByRole("textbox", { name: "Description" })
      .fill("A shared goal");
    await page.getByRole("textbox", { name: "Description" }).blur();
  });
  await patch(() =>
    page.getByRole("button", { name: `Remove ${second.name}` }).click(),
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toHaveCount(0);
  await patch(async () => {
    await page.getByRole("button", { name: "Add team" }).click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
  });
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await api.request(createTaskRoute, {
    body: {
      projectId: second.id,
      outcomeId: outcome.id,
      title: "A linked task",
    },
  });
  const linked = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("outcome") === outcome.id,
  );
  await returnToWindow(page);
  expect((await linked).status()).toBe(200);
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await expect(page.getByRole("region", { name: "Board" })).toContainText(
    "A linked task",
  );
  await page.keyboard.press("Escape");
  const refusal = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await page.getByRole("button", { name: `Remove ${second.name}` }).click();
  expect((await refusal).status()).toBe(409);
  await expect(page.getByRole("alert")).toContainText(
    "Move this team's 1 tasks out of the project first.",
  );
  await expect(
    page.getByRole("button", { name: `Remove ${second.name}` }),
  ).toBeVisible();
  await page.getByRole("link", { name: "View tasks" }).click();
  await expect(page).toHaveURL(new RegExp(`tasksTeam=${second.key}`));
  await expect(page.getByText("A linked task")).toBeVisible();
  await page.getByRole("link", { name: "Show all tasks" }).click();
  await expect(page.getByRole("link", { name: "Show all tasks" })).toHaveCount(
    0,
  );
  const archived = answered(page, "POST", /\/archive$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  expect((await archived).status()).toBe(200);
  const revised = page.getByRole("link", { name: `Revised ${suffix}` });
  const filter = async (action: () => Promise<unknown>) => {
    const reply = answered(page, "GET", /\/api\/v1\/outcomes$/);
    await action();
    expect((await reply).status()).toBe(200);
  };
  await filter(() => page.getByRole("link", { name: "All projects" }).click());
  await expect(excluded).toBeVisible();
  await expect(revised).toHaveCount(0);
  await filter(() => page.getByLabel("Show archived").check());
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await revised.click();
  const restored = answered(page, "POST", /\/restore$/);
  await page.getByRole("button", { name: "Project actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  expect((await restored).status()).toBe(200);
  await filter(() => page.getByRole("link", { name: "All projects" }).click());
  await expect(revised).toBeVisible();
  await expect(excluded).toBeVisible();
  const team = page.getByLabel("Team", { exact: true });
  await filter(() => team.selectOption(second.key));
  await expect(page).toHaveURL(new RegExp(`team=${second.key}`));
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await filter(() => team.selectOption(first.key));
  await expect(excluded).toBeVisible();
  const state = page.getByLabel("State", { exact: true });
  await filter(() => state.selectOption("planned"));
  await expect(revised).toBeVisible();
  await expect(excluded).toHaveCount(0);
  await filter(() => state.selectOption("backlog"));
  await expect(excluded).toBeVisible();
  await expect(revised).toHaveCount(0);
});

test("the Enter that confirms a conversion neither saves the name of a project nor leaves the field", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `N${suffix}`, name: `Meadow ${suffix}` },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Before ${suffix}`, leadTeamId: team.id },
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const saved: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") saved.push(request.postDataJSON());
  });
  await name.fill("計画");
  await confirmConversion(name);
  await expect(name).toBeFocused();
  await name.fill("計画の名前");
  const answer = answered(page, "PATCH", /\/api\/v1\/outcomes\//);
  await name.press("Enter");
  expect((await answer).status()).toBe(200);
  await expect(name).not.toBeFocused();
  expect(saved).toEqual([expect.objectContaining({ name: "計画の名前" })]);
});

test("narrow navigation and creation work with a keyboard", async ({
  page,
}) => {
  const { api, project: team } = await workspace();
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  await tabTo(page, page.getByRole("button", { name: "Open navigation" }));
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Projects", exact: true }),
  );
  await page.keyboard.press("Enter");
  await tabTo(
    page,
    page.getByRole("button", { name: "Create project" }).first(),
  );
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Create project" }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  const dialog = page.getByRole("dialog", {
    name: "Create project",
    exact: true,
  });
  await tabTo(page, dialog.getByLabel("Name", { exact: true }));
  const name = `Keyboard ${uniqueSuffix()}`;
  await page.keyboard.type(name);
  await tabTo(page, dialog.getByRole("button", { name: "Create project" }));
  const created = answered(page, "POST", /\/api\/v1\/outcomes$/);
  await page.keyboard.press("Enter");
  expect((await created).status()).toBe(201);
  await expect(page).toHaveURL(/\/project\//);
  await tabTo(page, page.getByRole("button", { name: "Properties" }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByRole("button", { name: "State: Backlog" }));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Planned" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expectNoHorizontalScroll(page);
  await page.getByRole("link", { name: "All projects" }).click();
  const project = page.getByRole("listitem").filter({ hasText: name });
  await expect(project.getByRole("link", { name })).toBeVisible();
  await expect(
    project.getByRole("progressbar", { name: `${name} progress` }),
  ).toHaveAttribute("value", "0");
  await expect(project).toContainText("0%");
  await expectNoHorizontalScroll(page);
});

test("adding a team from an outdated page shows the conflict and keeps the team added elsewhere", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `C${suffix}`, name: `Coast ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `D${suffix}`, name: `Harbor ${suffix}` },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Shared ${suffix}`, leadTeamId: project.id },
  });
  await stopFollowingChanges(page);
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const refreshing = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let firstRead = true;
  await page.route(path, async (route) => {
    if (route.request().method() === "GET") {
      if (!firstRead) {
        refreshing.resolve();
        await refresh.promise;
      }
      firstRead = false;
    }
    await route.fallback();
  });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { teamIds: [project.id, first.id] },
  });
  const add = async (status: number) => {
    const reply = answered(page, "PATCH", path);
    await page.getByRole("button", { name: "Add team" }).click();
    await page
      .getByRole("menuitem", { name: `${second.name} (${second.key})` })
      .click();
    expect((await reply).status()).toBe(status);
  };
  const removal = (name: string) =>
    page.getByRole("button", { name: `Remove ${name}` });
  try {
    await returnToWindow(page);
    await refreshing.promise;
    await add(412);
  } finally {
    refresh.resolve();
  }
  await expect(page.getByRole("alert")).toContainText("The project changed");
  await expect(removal(first.name)).toBeVisible();
  await expect(removal(second.name)).toHaveCount(0);
  await add(200);
  await expect(removal(first.name)).toBeVisible();
  await expect(removal(second.name)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("clean fields follow the server and refused drafts require an explicit retry with Properties collapsed", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Starting name",
      leadTeamId: project.id,
      description: "Starting description",
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const name = page.getByLabel("Project name");
  const description = page.getByRole("textbox", { name: "Description" });
  await expect(description).toHaveText(outcome.description);
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const writes: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && path.test(request.url()))
      writes.push(request.postDataJSON());
  });
  const conflict = async (action: () => Promise<void>) => {
    const refused = answered(page, "PATCH", path);
    const refreshed = answered(page, "GET", path);
    await action();
    expect((await refused).status()).toBe(412);
    expect((await refreshed).status()).toBe(200);
    await expect(
      page.getByRole("button", { name: "Properties" }),
    ).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("alert")).toContainText(
      "Your changes were not saved",
    );
    await expectNoHorizontalScroll(page);
  };
  const retry = async () => {
    const result = answered(page, "PATCH", path);
    await page.getByRole("button", { name: "Retry save" }).click();
    expect((await result).status()).toBe(200);
    await expect(page.getByRole("alert")).toHaveCount(0);
  };
  await name.fill("My name");
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { name: "Another name", description: "Another description" },
  });
  const fresh = answered(page, "GET", path);
  await returnToWindow(page);
  expect((await fresh).status()).toBe(200);
  await expect(description).toHaveText("Another description");
  await expect(name).toHaveValue("My name");
  await conflict(() => name.press("Tab"));
  await expect(name).toHaveValue("My name");
  await expect(description).toHaveText("Another description");
  await description.focus();
  await description.press("Tab");
  await name.focus();
  await name.press("Tab");
  await retry();
  await description.fill("My description");
  await api.request(updateOutcomeRoute, {
    params: { id: outcome.id },
    body: { name: "Latest name", description: "Latest description" },
  });
  await conflict(() => description.blur());
  await expect(name).toHaveValue("Latest name");
  await expect(description).toHaveText("My description");
  await name.focus();
  await name.press("Tab");
  await description.focus();
  await description.blur();
  await retry();
  expect(writes).toEqual([
    { name: "My name" },
    { name: "My name" },
    { description: "My description" },
    { description: "My description" },
  ]);
});

test("status changes refresh progress on the project, its board, its list and after opening a task", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Progress ${uniqueSuffix(8)}`,
      leadTeamId: project.id,
    },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      outcomeId: outcome.id,
      title: "Measure progress",
    },
  });
  await openSignedIn(page, api, "/projects");
  const row = page.getByRole("row").filter({ hasText: outcome.name });
  await row.getByRole("link").click();
  const path = new RegExp(`/outcomes/${outcome.id}$`);
  const change = async (from: string, to: string) => {
    const reply = answered(
      page,
      "PATCH",
      new RegExp(`/tasks/${task.identifier}$`),
    );
    await page.getByRole("button", { name: `Status: ${from}` }).click();
    await page.getByRole("menuitem", { name: to, exact: true }).click();
    expect((await reply).status()).toBe(200);
  };
  const progress = page.getByRole("progressbar").first();
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  const started = answered(page, "GET", path);
  await change("Backlog", "In Progress");
  expect((await started).status()).toBe(200);
  await expect(progress).toHaveAttribute("value", "25");
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await page.keyboard.press("Escape");
  const done = answered(page, "GET", path);
  await change("In Progress", "Done");
  expect((await done).status()).toBe(200);
  await expect(progress).toHaveAttribute("value", "100");
  const list = answered(page, "GET", /\/api\/v1\/outcomes$/);
  await page.getByRole("link", { name: "All projects" }).click();
  expect((await list).status()).toBe(200);
  await expect(row.getByRole("progressbar")).toHaveAttribute("value", "100");
  await row.getByRole("link").click();
  await page.getByRole("link", { name: /Measure progress/ }).click();
  await expect(
    page.getByRole("heading", { name: task.title, level: 1 }),
  ).toBeVisible();
  await change("Done", "Backlog");
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  await page.goBack();
  await expect(progress).toHaveAttribute("value", "0");
});

test("a project description is saved when the focus moves to the formatting toolbar", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const { id } = await api.request(createOutcomeRoute, {
    body: { name: "Lay the path", leadTeamId: project.id },
  });
  await openSignedIn(page, api, `/project/${id}`);
  const description = page.getByRole("textbox", { name: "Description" });
  await description.fill("Sand and gravel");
  await description.press("ControlOrMeta+A");
  await expect(page.getByRole("button", { name: "Bold" })).toBeVisible();
  await description.press("Alt+F10");
  await expect
    .poll(
      async () =>
        (await api.request(getOutcomeRoute, { params: { id } })).description,
    )
    .toBe("Sand and gravel");
});
