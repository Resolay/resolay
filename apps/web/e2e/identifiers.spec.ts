import {
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  updateOutcomeRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { signedInApi } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { admin } from "./instance.ts";
import { newReader } from "./people.ts";
import { openSignedIn, openWithoutChanges } from "./sign-in.ts";
import { expect } from "./test.ts";

test("a project admin changes the key, and the old task and project URLs open under the new key", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const project = await api.request(createProjectRoute, {
    body: { key: "BEFORE", name: "Billing" },
  });
  await api.request(createProjectRoute, {
    body: { key: "OTHER", name: "Other" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Send the invoices" },
  });
  expect(task.identifier).toBe("BEFORE-1");

  await openSignedIn(page, api, "/teams/BEFORE/settings");
  const nameAndKey = page.getByRole("region", { name: "Name and key" });
  await expect(nameAndKey).toContainText(
    "Changing the key changes the identifier of every task in this team",
  );
  await expect(nameAndKey).toContainText(
    "Old identifiers and links keep working.",
  );

  await nameAndKey.getByLabel("Key").fill("OTHER");
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(
    nameAndKey.getByText("Another team uses this key or used it before."),
  ).toBeVisible();
  await expect(page).toHaveURL("/teams/BEFORE/settings");

  await nameAndKey.getByLabel("Name").fill("Invoicing");
  await nameAndKey.getByLabel("Key").fill("AFTER");
  await nameAndKey.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL("/teams/AFTER/settings");
  await expect(
    page.getByRole("link", { name: "AFTER · Invoicing" }),
  ).toBeVisible();
  await expect(nameAndKey.getByLabel("Key")).toHaveValue("AFTER");

  await page.goto("/tasks/BEFORE-1");
  await expect(page).toHaveURL("/tasks/AFTER-1");
  await expect(
    page.getByRole("heading", { name: "Send the invoices" }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/teams/AFTER/settings");

  await page.goto("/teams/BEFORE?view=board");
  await expect(page).toHaveURL("/teams/AFTER?view=board");
  await expect(page.getByRole("link", { name: "AFTER-1" })).toContainText(
    "Send the invoices",
  );
  await page.goBack();
  await expect(page).toHaveURL("/teams/AFTER/settings");
});

test("a task moved to another project takes that project's next number, and its old URL opens it", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const source = await api.request(createProjectRoute, {
    body: { key: "FROM", name: "Support" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "INTO", name: "Platform" },
  });
  await api.request(createTaskRoute, {
    body: { projectId: target.id, title: "Already in the target" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Rotate the certificates" },
  });
  expect(task.identifier).toBe("FROM-1");

  await openSignedIn(page, api, "/tasks/FROM-1");
  await page.getByRole("button", { name: "Task actions" }).click();
  const actions = page.getByRole("menu", { name: "Task actions" });
  await expect(actions.getByRole("menuitem")).toHaveText([
    "Move to team…",
    "Find in comments",
    "Delegate to…",
    "Set parent…",
    "Add blocker…",
    "Add blocked task…",
    "Copy identifier",
    "Copy link",
    "Copy git branch name",
    "Archive task",
    "Add related task…",
    "Mark as duplicate of…",
  ]);
  await actions.getByRole("menuitem", { name: "Move to team…" }).click();
  const move = page.getByRole("dialog");
  await expect(move).toContainText("FROM-1 keeps opening it");
  await expect(move.getByLabel("Team")).not.toContainText("Support (FROM)");
  await move.getByLabel("Team").selectOption({ label: "Platform (INTO)" });
  await move.getByRole("button", { name: "Move", exact: true }).click();

  await expect(page).toHaveURL("/tasks/INTO-2");
  await expect(move).toBeHidden();
  const heading = page.getByRole("heading", {
    name: "Rotate the certificates",
  });
  await expect(heading).toBeVisible();
  const timeline = page.getByRole("region", { name: "Activity" });
  await expect(timeline).toContainText(
    "Ada Admin moved the task from FROM-1 to INTO-2",
  );
  await expect(timeline).not.toContainText("deleted status");

  await page.goto("/tasks/FROM-1");
  await expect(page).toHaveURL("/tasks/INTO-2");
  await expect(heading).toBeVisible();
});

test("moving a task warns when it leaves its project", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const source = await api.request(createProjectRoute, {
    body: { key: "SOURCE", name: "Source" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "TARGET", name: "Target" },
  });
  const participant = await api.request(createProjectRoute, {
    body: { key: "SHARED", name: "Shared" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Launch", leadTeamId: source.id, teamIds: [participant.id] },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: outcome.id },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).toContainText("leaves the project Launch");
  await dialog.getByLabel("Team").selectOption(participant.id);
  await expect(dialog).not.toContainText("leaves the project Launch");
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).toContainText("leaves the project Launch");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes++;
  });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Task actions" }),
  ).toBeFocused();
  expect(writes).toBe(0);
  const { task: unlinked } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Unlinked" },
  });
  await page.goto(`/tasks/${unlinked.identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  await dialog.getByLabel("Team").selectOption(target.id);
  await expect(dialog).not.toContainText("The task leaves the project");
});

test("the move warning waits for the project to load", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const source = await api.request(createProjectRoute, {
    body: { key: "WAIT", name: "Source" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "DEST", name: "Destination" },
  });
  const project = await api.request(createOutcomeRoute, {
    body: { name: "Launch", leadTeamId: source.id },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: project.id },
  });
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const matches = (url: URL) =>
    url.pathname === `/api/v1/outcomes/${project.id}`;
  await page.context().route(matches, async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await openSignedIn(page, api, `/tasks/${task.identifier}`);
    await requested.promise;
    await page.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Move to team…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Team").selectOption(target.id);
    await expect(
      dialog.getByText(
        "The task may leave its project if the destination team does not participate.",
      ),
    ).toHaveCount(0);
    release.resolve();
    await expect(dialog.getByRole("status")).toHaveText(
      "The task leaves the project Launch.",
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.context().unroute(matches);
    const refresh = Promise.withResolvers<void>();
    const refreshing = Promise.withResolvers<void>();
    await page.context().route(matches, async (route) => {
      refreshing.resolve();
      await refresh.promise;
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: "Task actions" }).click();
      await page.getByRole("menuitem", { name: "Move to team…" }).click();
      await dialog.getByLabel("Team").selectOption(target.id);
      await refreshing.promise;
      await expect(dialog.getByRole("status")).toHaveText(
        "The task leaves the project Launch.",
      );
    } finally {
      refresh.resolve();
    }
  } finally {
    release.resolve();
  }
});

test("the move warning handles a project the person cannot read", async ({
  emptyWorkspace: { page, url },
}) => {
  const api = await signedInApi(admin, undefined, url);
  const source = await api.request(createProjectRoute, {
    body: { key: "READ", name: "Source", visibility: "private" },
  });
  const target = await api.request(createProjectRoute, {
    body: { key: "NEXT", name: "Destination", visibility: "public" },
  });
  const lead = await api.request(createProjectRoute, {
    body: { key: "LEAD", name: "Lead", visibility: "private" },
  });
  const reader = await newReader(api, source, undefined, url);
  const project = await api.request(createOutcomeRoute, {
    body: { name: "Launch", leadTeamId: lead.id, teamIds: [source.id] },
  });
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: source.id, title: "Prepare", outcomeId: project.id },
  });
  await openWithoutChanges(page, reader.api, `/tasks/${task.identifier}`);
  await expect(
    page.getByRole("link", { name: "Launch", exact: true }),
  ).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { outcomeId: null },
  });
  await api.request(updateOutcomeRoute, {
    params: { id: project.id },
    body: { teamIds: [lead.id] },
  });
  const denied = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/outcomes/${project.id}`,
  );
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Team").selectOption(target.id);
  expect((await denied).status()).toBe(404);
  await expect(dialog.getByRole("status")).toHaveText(
    "The task may leave its project if the destination team does not participate.",
  );
});
