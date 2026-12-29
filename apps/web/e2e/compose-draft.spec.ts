import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  deleteLabelRoute,
  deleteStatusRoute,
  listStatusesRoute,
  listTasksRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { installApiSession, signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return uniqueSuffix();
}

async function newProject(
  api: Client,
  name: string,
  visibility: "public" | "private" = "public",
): Promise<Project> {
  const key = `D${suffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}`, visibility },
  });
}

function composer(page: Page): Locator {
  return page.getByRole("dialog", { name: "New task" });
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

const storedDraft = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("resolay-compose-draft"));

test("reloading the tab keeps the started new task draft without reopening the dialog", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "DraftTeam");
  const reader = await newReader(api, team);
  const teammate = await newReader(api, team);
  const status = await api.request(createStatusRoute, {
    params: { key: team.key },
    body: { name: "Review", type: "started", color: "#5e6ad2", position: 99 },
  });
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "Urgent", color: "#e5484d" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Launch ${suffix()}`, leadTeamId: team.id },
  });

  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");

  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Check the valves");
  const description = dialog.getByRole("textbox", { name: "Description" });
  await description.click();
  await page.keyboard.type("Inspect both intake lines.");
  await chooseFromChip(propertyChip(dialog, "Status"), status.name);
  await chooseFromChip(propertyChip(dialog, "Priority"), "High");
  await chooseFromChip(
    propertyChip(dialog, "Assignee"),
    teammate.user.displayName,
  );
  await dialog.getByRole("button", { name: /^Labels\b/ }).click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Due date").fill("2027-03-15");
  await dialog.getByLabel("Project").selectOption(outcome.id);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Check the valves",
  );
  await expect(
    dialog.getByRole("textbox", { name: "Description" }),
  ).toContainText("Inspect both intake lines.");
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
    team.id,
  );
  await expect(propertyChip(dialog, "Status")).toContainText(status.name);
  await expect(propertyChip(dialog, "Priority")).toContainText("High");
  await expect(propertyChip(dialog, "Assignee")).toContainText(
    teammate.user.displayName,
  );
  await expect(dialog.getByRole("button", { name: /^Labels:/ })).toContainText(
    label.name,
  );
  await expect(dialog.getByLabel("Due date")).toHaveValue("2027-03-15");
  await expect(dialog.getByLabel("Project")).toHaveValue(outcome.id);
});

test("a draft begun in a board column keeps its status after reload in another team, and another column replaces it only while the dialog is open", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "BoardTeam");
  const otherTeam = await newProject(api, "OtherTeam");
  const reader = await newReader(api, team);
  await api.request(setProjectMemberRoute, {
    params: { key: otherTeam.key, actorId: reader.user.id },
    body: { role: "member" },
  });

  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}?view=board`);
  await page.getByRole("button", { name: "New task in In Progress" }).click();
  const dialog = composer(page);
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: In Progress",
  );
  await dialog.getByRole("textbox", { name: "Title" }).fill("Column draft");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await visit(page, `/teams/${otherTeam.key}`);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Column draft",
  );
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
    team.id,
  );
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: In Progress",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await visit(page, `/teams/${team.key}?view=board`);
  await page.getByRole("button", { name: "New task in Todo" }).click();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Column draft",
  );
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: Todo",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: In Progress",
  );
});

test("discard and create clear the draft, and retrying after a lost answer and reload does not create twice", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "RetryTeam");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  await title.fill("Throwaway draft");
  await page.keyboard.press("Escape");
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  await page.keyboard.press("c");
  await expect(title).toHaveValue("Throwaway draft");
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await storedDraft(page)).toBeNull();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(title).toHaveValue("");

  const keys: (string | undefined)[] = [];
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 1) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, context);
    expect(response.status()).toBe(201);
    await route.fulfill({ status: 500, body: "Answer lost" });
  });

  await title.fill("Single task only");
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(title).toHaveValue("Single task only");
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  expect(await storedDraft(page)).toBeNull();

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(title).toHaveValue("");

  expect(keys).toEqual([expect.any(String), keys[0]]);
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(tasks.map((task) => task.title)).toEqual(["Single task only"]);
});

test("sign-out and switching accounts after a session ends clear the earlier person's draft", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "PrivacyTeam");
  const ada = await newReader(api, team);
  const grace = await newReader(api, team);

  await signIn(page, ada.credentials);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");
  await composer(page)
    .getByRole("textbox", { name: "Title" })
    .fill("Ada private note");
  await page.keyboard.press("Escape");
  expect(await storedDraft(page)).not.toBeNull();

  const menu = await openWorkspaceMenu(page);
  await menu.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");
  expect(await storedDraft(page)).toBeNull();

  await signIn(page, ada.credentials);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");
  await expect(
    composer(page).getByRole("textbox", { name: "Title" }),
  ).toHaveValue("");
  await composer(page)
    .getByRole("textbox", { name: "Title" })
    .fill("Ada session note");
  await page.keyboard.press("Escape");
  expect(await storedDraft(page)).not.toBeNull();

  await page.context().clearCookies();
  await page.reload();
  await expect(page).toHaveURL(/\/sign-in/);
  await page.getByLabel("Email").fill(grace.credentials.email);
  await page.getByLabel("Password").fill(grace.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`/teams/${team.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  expect(await storedDraft(page)).toBeNull();

  await page.keyboard.press("c");
  await expect(
    composer(page).getByRole("textbox", { name: "Title" }),
  ).toHaveValue("");
});

test("another person signing in in a second tab clears the first tab's compose draft", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "TwoTabs");
  const ada = await newReader(api, team);
  const grace = await newReader(api, team);

  await signIn(page, ada.credentials);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");
  await composer(page)
    .getByRole("textbox", { name: "Title" })
    .fill("Ada in tab one");
  await page.keyboard.press("Escape");
  expect(await storedDraft(page)).not.toBeNull();

  const second = await context.newPage();
  await visit(second, `/teams/${team.key}`);
  await context.clearCookies();
  await signIn(second, grace.credentials);

  await expect.poll(() => storedDraft(page)).toBeNull();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(
    composer(page).getByRole("textbox", { name: "Title" }),
  ).toHaveValue("");
  await second.close();
});

test("chosen values that no longer exist disappear without error and without showing their names", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "PrivateTeam", "private");
  const otherTeam = await newProject(api, "FallbackTeam", "public");
  const ada = await newReader(api, team);
  const teammate = await newReader(api, team);
  await api.request(setProjectMemberRoute, {
    params: { key: otherTeam.key, actorId: ada.user.id },
    body: { role: "member" },
  });
  const status = await api.request(createStatusRoute, {
    params: { key: team.key },
    body: {
      name: "GoneStatus",
      type: "started",
      color: "#5e6ad2",
      position: 99,
    },
  });
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "GoneLabel", color: "#e5484d" },
  });

  await installApiSession(page, ada.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Stale draft");
  await chooseFromChip(propertyChip(dialog, "Status"), status.name);
  await chooseFromChip(
    propertyChip(dialog, "Assignee"),
    teammate.user.displayName,
  );
  await dialog.getByRole("button", { name: /^Labels\b/ }).click();
  await page.getByRole("menuitemcheckbox", { name: label.name }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const statuses = (
    await api.request(listStatusesRoute, { params: { key: team.key } })
  ).data;
  const moveTo = statuses.find((each) => each.id !== status.id)?.id;
  if (!moveTo) throw new Error("Expected a fallback status");
  await api.request(deleteStatusRoute, {
    params: { id: status.id },
    query: { moveTo },
  });
  await api.request(deleteLabelRoute, {
    params: { id: label.id },
  });
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: teammate.user.id },
  });

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Stale draft",
  );
  await expect(propertyChip(dialog, "Status")).toContainText("Default");
  await expect(
    dialog.getByRole("button", { name: "Labels", exact: true }),
  ).toHaveText("Labels");
  await expect(propertyChip(dialog, "Assignee")).toHaveText("Unassigned");
  await expect(dialog).not.toContainText(status.name);
  await expect(dialog).not.toContainText(label.name);
  await expect(dialog).not.toContainText(teammate.user.displayName);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: ada.user.id },
  });
  await visit(page, `/teams/${otherTeam.key}`);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Stale draft",
  );
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue("");
  await expect(dialog).not.toContainText(team.name);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0);
});

test("when sessionStorage cannot store, the draft still works in memory", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "BlockedStore");
  const reader = await newReader(api, team);
  await page.addInitScript(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === window.sessionStorage)
        throw new DOMException("Full", "QuotaExceededError");
      return original.call(this, key, value);
    };
  });

  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Memory fallback");
  const warning = dialog
    .getByRole("alert")
    .filter({ hasText: "This text is not saved" });
  await expect(warning).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Memory fallback",
  );
  await expect(warning).toHaveCount(1);
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByText("Memory fallback", { exact: true }),
  ).toBeVisible();
});

test("a member in a team without triage omits statusId from the request", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "NoTriage", "public");
  const member = await newReader(api, team);

  await installApiSession(page, member.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");

  const dialog = composer(page);
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: Default (Backlog)",
  );
  await dialog.getByRole("textbox", { name: "Title" }).fill("Plain backlog");
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/v1/tasks"),
  );
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  expect((await created).request().postDataJSON()).not.toHaveProperty(
    "statusId",
  );
  await expect(dialog).toHaveCount(0);
});

test("a team member starts new tasks and sub-tasks in Backlog even when the team has Triage, and changing teams updates the default", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "MemberTriage", "public");
  const other = await newProject(api, "OtherTriage", "public");
  await api.request(createStatusRoute, {
    params: { key: team.key },
    body: { name: "Triage", type: "triage", color: "#82868e", position: 0 },
  });
  await api.request(createStatusRoute, {
    params: { key: other.key },
    body: { name: "Triage", type: "triage", color: "#82868e", position: 0 },
  });
  const statuses = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const backlog = statuses.data.find((s) => s.type === "backlog");
  expect(backlog).toBeDefined();
  const member = await newReader(api, team);

  await installApiSession(page, member.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");

  const dialog = composer(page);
  const statusChip = propertyChip(dialog, "Status");
  await expect(statusChip).toHaveAccessibleName("Status: Default (Backlog)");

  await dialog.getByRole("combobox", { name: "Team" }).selectOption(other.id);
  await expect(statusChip).toHaveAccessibleName("Status: Default (Triage)");

  await dialog.getByRole("combobox", { name: "Team" }).selectOption(team.id);
  await expect(statusChip).toHaveAccessibleName("Status: Default (Backlog)");

  await dialog.getByRole("textbox", { name: "Title" }).fill("Member task");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Member task",
  );
  await expect(statusChip).toHaveAccessibleName("Status: Default (Backlog)");

  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);

  const tasks = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  const created = tasks.find((t) => t.title === "Member task");
  expect(created?.statusId).toBe(backlog?.id);

  await visit(page, `/tasks/${created?.identifier}`);
  await page.getByRole("button", { name: "Add sub-task" }).click();
  await page
    .getByRole("textbox", { name: "Sub-task title" })
    .fill("Member sub-task");
  await page.keyboard.press("Enter");
  await expect(
    page
      .getByRole("list", { name: "Sub-tasks" })
      .getByRole("link", { name: /Member sub-task/ }),
  ).toBeVisible();

  const updated = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  const subtask = updated.find((t) => t.title === "Member sub-task");
  expect(subtask?.statusId).toBe(backlog?.id);
});

test("a visitor of a public team starts new tasks and sub-tasks in Triage", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "PublicTriage", "public");
  const home = await newProject(api, "VisitorHome", "private");
  const triage = await api.request(createStatusRoute, {
    params: { key: team.key },
    body: { name: "Triage", type: "triage", color: "#82868e", position: 0 },
  });
  const visitor = await newReader(api, home);

  await installApiSession(page, visitor.api);
  await visit(page, `/teams/${team.key}`);
  await page.keyboard.press("c");

  const dialog = composer(page);
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: Default (Triage)",
  );

  await dialog.getByRole("textbox", { name: "Title" }).fill("Visitor task");
  await dialog
    .getByRole("button", { name: "Create task", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);

  const tasks = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  const created = tasks.find((t) => t.title === "Visitor task");
  expect(created?.statusId).toBe(triage.id);

  await visit(page, `/tasks/${created?.identifier}`);
  await page.getByRole("button", { name: "Add sub-task" }).click();
  await page
    .getByRole("textbox", { name: "Sub-task title" })
    .fill("Visitor sub-task");
  await page.keyboard.press("Enter");
  await expect(
    page
      .getByRole("list", { name: "Sub-tasks" })
      .getByRole("link", { name: /Visitor sub-task/ }),
  ).toBeVisible();

  const updated = await api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  const subtask = updated.find((t) => t.title === "Visitor sub-task");
  expect(subtask?.statusId).toBe(triage.id);
});
