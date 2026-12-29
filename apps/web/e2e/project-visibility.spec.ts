import {
  archiveTaskRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  problemType,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import { expect } from "./test.ts";

test("a member sees only the participating team and tasks available to them", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const visible = await api.request(createProjectRoute, {
    body: { key: `V${suffix}`, name: `Visible ${suffix}` },
  });
  const hidden = await api.request(createProjectRoute, {
    body: { key: `H${suffix}`, name: `Private ${suffix}` },
  });
  const reader = await newReader(api, visible);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Shared ${suffix}`,
      leadTeamId: hidden.id,
      teamIds: [visible.id, hidden.id],
    },
  });
  const hiddenOutcome = await api.request(createOutcomeRoute, {
    body: { name: `Hidden ${suffix}`, leadTeamId: hidden.id },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: visible.id,
      outcomeId: outcome.id,
      title: "Visible task",
    },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: hidden.id,
      outcomeId: outcome.id,
      title: "Private task",
    },
  });
  await openSignedIn(page, reader.api);
  const response = page.waitForResponse(
    (item) =>
      item.request().method() === "GET" &&
      new URL(item.url()).pathname === `/api/v1/outcomes/${outcome.id}`,
  );
  await page.goto(`/project/${outcome.id}`);
  expect((await response).status()).toBe(200);
  await expect(
    page.getByText(`${visible.name} (${visible.key})`).first(),
  ).toBeVisible();
  await expect(page.getByText("Visible task")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Project actions" }),
  ).toHaveCount(0);
  await expect(page.getByText("0 of 1 tasks done").first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText(hidden.name);
  await expect(page.locator("body")).not.toContainText(hidden.key);
  await expect(page.locator("body")).not.toContainText("Private task");
  const refused = page.waitForResponse(
    (item) =>
      item.request().method() === "GET" &&
      new URL(item.url()).pathname === `/api/v1/outcomes/${hiddenOutcome.id}`,
  );
  await page.goto(`/project/${hiddenOutcome.id}`);
  expect((await refused).status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
});

async function sharedProject(base?: URL) {
  const { api, project: lead } = await workspace(base);
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `T${suffix}`, name: `Contributors ${suffix}` },
  });
  const reader = await newReader(api, team, undefined, base);
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Shared ${suffix}`, leadTeamId: lead.id, teamIds: [team.id] },
  });
  return { api, lead, team, reader, outcome };
}

test("removing the last visible team clears the project before the list refreshes, even while detail reads fail", async ({
  emptyWorkspace: { page, url },
}) => {
  const { api, reader, outcome, team } = await sharedProject(url);
  await openSignedIn(page, reader.api, "/projects");
  const link = page.getByRole("link", { name: outcome.name });
  await link.click();
  await expect(
    page.getByRole("button", { name: `Remove ${team.name}` }),
  ).toBeVisible();
  await page.context().route(
    (url) => url.pathname === `/api/v1/outcomes/${outcome.id}`,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503 })
        : route.fallback(),
  );
  const held = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.context().route(
    (url) => url.pathname === "/api/v1/outcomes",
    async (route) => {
      requested.resolve();
      await held.promise;
      await route.fallback();
    },
  );
  const patch = answered(page, "PATCH", /\/outcomes\//);
  await page.getByRole("button", { name: `Remove ${team.name}` }).click();
  expect((await patch).status()).toBe(204);
  await requested.promise;
  await expect(page).toHaveURL("/projects");
  await expect(page.getByText("No projects yet")).toBeVisible();
  await expect(link).toHaveCount(0);
  const later = await api.request(createOutcomeRoute, {
    body: { name: `Later ${team.key}`, leadTeamId: team.id },
  });
  held.resolve();
  await expect(page.getByRole("link", { name: later.name })).toBeVisible();
  await expect(link).toHaveCount(0);
});

test("a refused team filter replaces previously visible projects with an error", async ({
  page,
}) => {
  const { api, reader, outcome, team } = await sharedProject();
  await openWithoutChanges(page, reader.api, `/projects?team=${team.key}`);
  const link = page.getByRole("link", { name: outcome.name });
  await expect(link).toBeVisible();
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  const refused = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/v1/outcomes" &&
      url.searchParams.get("team") === team.key
    );
  });
  await returnToWindow(page);
  expect((await refused).status()).toBe(404);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(link).toHaveCount(0);
});

test("returning from narrowed detail hides the old team and progress while the list refreshes", async ({
  page,
}) => {
  const { api, lead, outcome, reader, team } = await sharedProject();
  await api.request(setProjectMemberRoute, {
    params: { key: lead.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const statuses = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const done = statuses.data.find((status) => status.name === "Done");
  if (!done) throw new Error("Expected a Done status");
  await api.request(createTaskRoute, {
    body: { projectId: lead.id, outcomeId: outcome.id, title: "Lead work" },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      outcomeId: outcome.id,
      title: "Finished contribution",
      statusId: done.id,
    },
  });
  const teamOnly = await api.request(createOutcomeRoute, {
    body: { name: `Only ${team.key}`, leadTeamId: team.id },
  });
  await openWithoutChanges(page, reader.api, "/projects");
  const row = page.getByRole("row").filter({ hasText: outcome.name });
  const progress = row.getByRole("progressbar");
  const teamOnlyRow = page.getByRole("row").filter({ hasText: teamOnly.name });
  await expect(row).toContainText(team.key);
  await expect(progress).toHaveAttribute("value", "50");
  await expect(teamOnlyRow).toContainText(team.key);
  await row.getByRole("link").click();
  const removed = page.getByRole("button", { name: `Remove ${team.name}` });
  await expect(removed).toBeVisible();
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  const fresh = answered(page, "GET", new RegExp(`/outcomes/${outcome.id}$`));
  await returnToWindow(page);
  expect((await fresh).status()).toBe(200);
  await expect(removed).toHaveCount(0);
  await expect(page.getByText("0 of 1 tasks done").first()).toBeVisible();

  const held = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.context().route(
    (url) => url.pathname === "/api/v1/outcomes",
    async (route) => {
      requested.resolve();
      await held.promise;
      await route.fallback();
    },
  );
  const refreshed = answered(page, "GET", /\/outcomes$/);
  await page.getByRole("link", { name: "All projects" }).click();
  await requested.promise;
  await expect(row).toHaveCount(0);
  await expect(teamOnlyRow).toHaveCount(0);
  held.resolve();
  expect((await refreshed).status()).toBe(200);
  await expect(progress).toHaveAttribute("value", "0");
  await expect(row).not.toContainText(team.key);
  await expect(teamOnlyRow).toHaveCount(0);
});

test("a project that answered Not found stays Not found when a later read fails", async ({
  page,
}) => {
  const { api, reader, outcome, team } = await sharedProject();
  await openWithoutChanges(page, reader.api, `/project/${outcome.id}`);
  await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  const exact = new RegExp(`/outcomes/${outcome.id}$`);
  const refused = answered(page, "GET", exact);
  await returnToWindow(page);
  expect((await refused).status()).toBe(404);
  const notFound = page.getByRole("heading", { name: "Not found" });
  await expect(notFound).toBeVisible();
  let failedReads = 0;
  let seen503 = 0;
  page.on("response", (response) => {
    if (
      response.request().method() === "GET" &&
      exact.test(new URL(response.url()).pathname) &&
      response.status() === 503
    ) {
      seen503++;
    }
  });
  await page.context().route(
    (url) => url.pathname === `/api/v1/outcomes/${outcome.id}`,
    (route) => {
      failedReads++;
      return route.fulfill({ status: 503 });
    },
  );
  await expect
    .poll(async () => {
      if (seen503 < 2) await returnToWindow(page);
      return seen503;
    })
    .toBeGreaterThanOrEqual(2);
  expect(failedReads).toBeGreaterThan(1);
  await expect(notFound).toBeVisible();
  await expect(page.getByLabel("Project name")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(outcome.name);
});

test("a refused team edit shows its error when the project is still visible and stops offering that team", async ({
  page,
}) => {
  const { api, lead, reader, team } = await sharedProject();
  const spare = await api.request(createProjectRoute, {
    body: { key: `S${team.key.slice(1)}`, name: `Spare ${team.key}` },
  });
  for (const member of [lead, spare])
    await api.request(setProjectMemberRoute, {
      params: { key: member.key, actorId: reader.user.id },
      body: { role: "member" },
    });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Led by ${lead.key}`, leadTeamId: lead.id },
  });
  await openWithoutChanges(page, reader.api, `/project/${outcome.id}`);
  await page.getByRole("button", { name: "Add team" }).click();
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  const path = `/api/v1/outcomes/${outcome.id}`;
  const refusal = "The team could not be found.";
  await page.route(
    (url) => url.pathname === path,
    (route) =>
      route.request().method() === "PATCH"
        ? route.fulfill({
            status: 404,
            contentType: "application/problem+json",
            json: {
              type: problemType("not-found"),
              title: "Not found",
              status: 404,
              detail: refusal,
            },
          })
        : route.fallback(),
  );
  const exact = new RegExp(`${path}$`);
  const edited = answered(page, "PATCH", exact);
  const confirmed = answered(page, "GET", exact);
  const teamChoices = answered(page, "GET", /\/projects$/);
  const refusedChoice = page.getByRole("menuitem", {
    name: `${team.name} (${team.key})`,
  });
  await refusedChoice.click();
  expect((await edited).status()).toBe(404);
  expect((await confirmed).status()).toBe(200);
  await expect(page.getByRole("alert")).toContainText(refusal);
  await expect(page).toHaveURL(`/project/${outcome.id}`);
  await expect(page.getByLabel("Project name")).toHaveValue(outcome.name);
  expect((await teamChoices).status()).toBe(200);
  await page.getByRole("button", { name: "Add team" }).click();
  await expect(
    page.getByRole("menuitem", { name: `${spare.name} (${spare.key})` }),
  ).toBeVisible();
  await expect(refusedChoice).toHaveCount(0);
});

test("after a detail read fails, a new name shows at once and an added team stays while the teams wait for a read", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Only Chromium exposes the service worker's own requests for routing.",
  );
  const { api, lead, reader, team, outcome } = await sharedProject();
  const added = await api.request(createProjectRoute, {
    body: { key: `A${team.key.slice(1)}`, name: `Added ${team.key}` },
  });
  for (const member of [lead, added])
    await api.request(setProjectMemberRoute, {
      params: { key: member.key, actorId: reader.user.id },
      body: { role: "member" },
    });
  await openSignedIn(page, reader.api);
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
    .toBe(true);
  await page.goto(`/project/${outcome.id}`);
  const remove = page.getByRole("button", { name: `Remove ${team.name}` });
  await expect(remove).toBeEnabled();
  let failing = true;
  const path = `/api/v1/outcomes/${outcome.id}`;
  await expect
    .poll(() =>
      page.evaluate(
        async (path) =>
          !!(await caches.match(path, { cacheName: "resolay-api-2" })),
        path,
      ),
    )
    .toBe(true);
  await context.route(
    (url) => url.pathname === path,
    (route) =>
      failing &&
      route.request().serviceWorker() &&
      route.request().method() === "GET"
        ? route.fulfill({ status: 503 })
        : route.fallback(),
  );
  const addTeam = page.getByRole("button", { name: "Add team" });
  await addTeam.click();
  const fallback = answered(page, "GET", new RegExp(`${path}$`));
  await page
    .getByRole("menuitem", { name: `${added.name} (${added.key})` })
    .click();
  expect((await fallback).headers()["resolay-saved-answer"]).toBe("server");
  const name = page.getByLabel("Project name");
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(name).toBeEnabled();
  await expect(remove).toBeDisabled();
  await expect(addTeam).toBeDisabled();
  const renamed = `Renamed ${team.key}`;
  const saved = answered(page, "PATCH", new RegExp(`${path}$`));
  await name.fill(renamed);
  await name.press("Enter");
  expect((await saved).status()).toBe(200);
  await expect(name).toBeEnabled();
  await expect(retry).toBeVisible();
  await expect(name).toHaveValue(renamed);
  await expect(remove).toBeDisabled();
  failing = false;
  await retry.click();
  await expect(remove).toBeEnabled();
  await expect(
    page.getByRole("button", { name: `Remove ${added.name}` }),
  ).toBeEnabled();
  await expect(name).toHaveValue(renamed);
});

test.describe("with the service worker blocked", () => {
  test.use({ serviceWorkers: "block" });

  test("a team that left with its member is not offered again while the teams are read", async ({
    page,
  }) => {
    const { api, lead, reader, outcome, team } = await sharedProject();
    const spare = await api.request(createProjectRoute, {
      body: { key: `S${team.key.slice(1)}`, name: `Spare ${team.key}` },
    });
    for (const member of [lead, spare])
      await api.request(setProjectMemberRoute, {
        params: { key: member.key, actorId: reader.user.id },
        body: { role: "member" },
      });
    await openWithoutChanges(page, reader.api, `/project/${outcome.id}`);
    const remove = page.getByRole("button", { name: `Remove ${team.name}` });
    const addTeam = page.getByRole("button", { name: "Add team" });
    await expect(remove).toBeVisible();
    await expect(addTeam).toBeEnabled();
    const held = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === "/api/v1/projects",
      async (route) => {
        await held.promise;
        await route.fallback();
      },
    );
    await api.request(removeProjectMemberRoute, {
      params: { key: team.key, actorId: reader.user.id },
    });
    await returnToWindow(page);
    await expect(remove).toHaveCount(0);
    await expect(addTeam).toBeDisabled();
    held.resolve();
    await addTeam.click();
    await expect(
      page.getByRole("menuitem", { name: `${spare.name} (${spare.key})` }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: `${team.name} (${team.key})` }),
    ).toHaveCount(0);
  });
});

test("losing a team hides its removal count and tasks even while task reads are pending", async ({
  page,
}) => {
  const { api, lead, reader, outcome, team } = await sharedProject();
  await api.request(setProjectMemberRoute, {
    params: { key: lead.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      outcomeId: outcome.id,
      title: "Contributors only",
    },
  });
  const { task: archived } = await api.request(createTaskRoute, {
    body: { projectId: team.id, outcomeId: outcome.id, title: "Former work" },
  });
  await api.request(archiveTaskRoute, { params: { ref: archived.identifier } });
  await openWithoutChanges(
    page,
    reader.api,
    `/project/${outcome.id}?tasksTeam=${team.key}`,
  );
  const task = page.getByText("Contributors only");
  await expect(page.getByText(archived.title)).toBeVisible();
  await expect(task).toBeVisible();
  const refusal = answered(page, "PATCH", /\/outcomes\//);
  const remove = page.getByRole("button", { name: `Remove ${team.name}` });
  await remove.click();
  expect((await refusal).status()).toBe(409);
  const count = page.getByText(/Move this team's 2 tasks/);
  await expect(count).toBeVisible();
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  const held = Promise.withResolvers<void>();
  await page.route(
    (url) => url.searchParams.get("outcome") === outcome.id,
    async (route) => {
      await held.promise;
      await route.fallback();
    },
  );
  const fresh = answered(page, "GET", new RegExp(`/outcomes/${outcome.id}$`));
  await returnToWindow(page);
  expect((await fresh).status()).toBe(200);
  await expect(remove).toHaveCount(0);
  await expect(count).toHaveCount(0);
  await expect(task).toHaveCount(0);
  await expect(page.getByText(archived.title)).toHaveCount(0);
  const tasks = answered(page, "GET", /\/tasks$/);
  held.resolve();
  expect((await tasks).status()).toBe(200);
  await expect(page.getByText("No tasks yet")).toBeVisible();
});

test("View tasks waits for archived tasks and retries a refused request", async ({
  page,
}) => {
  const { api, reader, outcome, team } = await sharedProject();
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      outcomeId: outcome.id,
      title: "Archived blocker",
    },
  });
  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api, `/project/${outcome.id}`);
  const refusal = answered(page, "PATCH", /\/outcomes\//);
  await page.getByRole("button", { name: `Remove ${team.name}` }).click();
  expect((await refusal).status()).toBe(409);
  const held = Promise.withResolvers<void>();
  const archived = (url: URL) =>
    url.searchParams.get("outcome") === outcome.id &&
    url.searchParams.get("archived") === "true";
  await page.route(
    archived,
    async (route) => {
      await held.promise;
      await route.fulfill({ status: 403 });
    },
    { times: 1 },
  );
  const active = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("archived") === "false" &&
      new URL(response.url()).searchParams.get("outcome") === outcome.id,
  );
  const error = page.waitForResponse((response) =>
    archived(new URL(response.url())),
  );
  await page.getByRole("link", { name: "View tasks" }).click();
  expect((await active).status()).toBe(200);
  await expect(
    page.locator("#project-tasks").getByRole("status"),
  ).toBeVisible();
  await expect(page.getByText("No tasks yet")).toHaveCount(0);
  held.resolve();
  expect((await error).status()).toBe(403);
  await expect(page.getByRole("alert")).toBeVisible();
  const retry = page.waitForResponse((response) =>
    archived(new URL(response.url())),
  );
  await page.getByRole("button", { name: "Try again" }).click();
  expect((await retry).status()).toBe(200);
  await expect(page.getByText(task.title)).toBeVisible();
});
