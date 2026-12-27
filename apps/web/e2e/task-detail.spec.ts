import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createCommentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listNotificationsRoute,
  type Project,
  problemType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { expectEllipsis, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

const offlineMessage = "You're offline. This change was not saved.";

function suffix() {
  return randomBytes(3).toString("hex");
}

async function newProject(api: Client, name: string): Promise<Project> {
  const key = `D${suffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
}

async function newTask(
  api: Client,
  project: Project,
  title: string,
  assignee?: Reader,
): Promise<Task> {
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title,
      ...(assignee ? { assigneeId: assignee.user.id } : {}),
    },
  });
  return task;
}

async function serverTask(api: Client, task: Task) {
  return api.request(getTaskRoute, {
    params: { ref: task.id },
    query: {},
  });
}

function header(page: Page) {
  return page.getByRole("navigation", { name: "Breadcrumb" });
}

function activity(page: Page) {
  return page.getByRole("region", { name: "Activity" });
}

function entries(page: Page) {
  return activity(page).locator(":scope > ol > li");
}

function properties(page: Page) {
  return page.getByRole("region", { name: "Properties" });
}

async function box(locator: Locator) {
  const laidOut = await locator.boundingBox();
  if (laidOut === null) throw new Error("The element is not laid out");
  return laidOut;
}

const top = async (locator: Locator) => (await box(locator)).y;
const left = async (locator: Locator) => (await box(locator)).x;

test("a direct link and a previous identifier open the task under its project, identifier and title, and Back returns focus to the row it was opened from in the project list and My tasks", async ({
  page,
}) => {
  const { api } = await workspace();
  const before = await newProject(api, "Harbour");
  const reader = await newReader(api, before);
  const after = await newProject(api, "Lighthouse");
  await api.request(setProjectMemberRoute, {
    params: { key: after.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const title = `Paint the lamp room ${suffix()}`;
  const original = await newTask(api, before, title, reader);
  const {
    task: { identifier },
  } = await api.request(updateTaskRoute, {
    params: { ref: original.identifier },
    body: { projectId: after.id },
  });
  expect(identifier).not.toBe(original.identifier);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${identifier}`);
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await expect(
    header(page).getByRole("link", { name: after.name }),
  ).toBeVisible();
  await expect(
    header(page).getByText(identifier, { exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    page
      .locator("header")
      .filter({ has: header(page) })
      .getByRole("button", { name: "Task actions" }),
  ).toBeVisible();

  await page.goto("/my-tasks/assigned");
  await page.goto(`/tasks/${original.identifier}`);
  await expect(page).toHaveURL(`/tasks/${identifier}`);
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");

  const fromMyTasks = page.getByRole("link", { name: identifier });
  await fromMyTasks.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/tasks/${identifier}`);
  await page.goBack();
  await expect(page.getByRole("link", { name: identifier })).toBeFocused();

  await page.goto(`/tasks/${identifier}`);
  const crumb = header(page).getByRole("link", { name: after.name });
  await expect(crumb).toHaveAttribute("href", `/teams/${after.key}`);
  await crumb.click();
  await expect(page).toHaveURL(`/teams/${after.key}`);
  await page.getByRole("link", { name: identifier }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/teams/${after.key}`);
  await expect(page.getByRole("link", { name: identifier })).toBeFocused();
});

test("Task actions offers no move to a member with no other project to move the task to", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Greenhouse");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Water the seedlings ${suffix()}`);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(header(page)).toContainText(task.identifier);
  await page.getByRole("button", { name: "Task actions" }).click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Set parent…",
    "Add blocker…",
    "Add blocked task…",
    "Copy git branch name",
    "Archive task",
  ]);
});

test("at 390 pixels a long team name ends in an ellipsis and Task actions stays on screen", async ({
  page,
}) => {
  const { api, project: other } = await workspace();
  const name = "東京本社製品開発部門横断品質改善推進担当者連絡会".repeat(4);
  const project = await api.request(createProjectRoute, {
    body: { key: `D${suffix().toUpperCase()}`, name },
  });
  const reader = await newReader(api, project);
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const task = await newTask(api, project, `Water the seedlings ${suffix()}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const actions = page.getByRole("button", { name: "Task actions" });
  await expect(actions).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  await expectEllipsis(header(page).getByRole("link", { name: project.name }));
  await expect(header(page).getByText(task.identifier)).toBeInViewport({
    ratio: 1,
  });
});

test("a notification opens its task from the Inbox with the comment in Activity, and Back returns focus to that notification", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const title = `Restock the pantry ${suffix()}`;
  const task = await newTask(api, project, title, reader);
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Flour is on the top shelf." },
  });
  await expect
    .poll(
      async () =>
        (
          await reader.api.requestAll(listNotificationsRoute, {
            query: { limit: 200 },
          })
        ).map((each) => each.type),
      { timeout: 15_000 },
    )
    .toEqual(["taskNewComment"]);

  await signIn(page, reader.credentials);
  await page.goto("/inbox");
  const notification = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: title });
  await expect(notification).toBeVisible();
  await page.keyboard.press("j");
  await expect(notification).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(activity(page)).toContainText("Flour is on the top shelf.");

  await page.goBack();
  await expect(page).toHaveURL("/inbox");
  await expect(notification).toBeFocused();
});

test("Activity lists changes and comments oldest first, keeps each hand-off note with its change, folds only adjacent progress updates, and at 1440 pixels the Relay trail is open under Properties without a toggle", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Observatory");
  const reader = await newReader(api, project);
  const agent = await api.request(createAgentRoute, {
    body: { handle: `planner-${suffix()}`, displayName: "Planner" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const asAgent = await agentApi(agent);
  const title = `Align the telescope ${suffix()}`;
  const task = await newTask(api, project, title, reader);
  const ref = { ref: task.identifier };
  const progress = (body: string) =>
    asAgent.request(createCommentRoute, {
      params: ref,
      body: { type: "agent_progress", body },
    });
  await api.request(updateTaskRoute, { params: ref, body: { priority: 2 } });
  await api.request(updateTaskRoute, {
    params: ref,
    body: { delegateId: agent.id, handoffNote: "Plan it first." },
  });
  await progress("Reading the star charts.");
  await progress("Drafting the alignment plan.");
  await api.request(createCommentRoute, {
    params: ref,
    body: { body: "Looks good so far." },
  });
  await progress("Plan posted.");
  await asAgent.request(updateTaskRoute, {
    params: ref,
    body: { delegateId: null, handoffNote: "Over to you." },
  });
  await reader.api.request(createCommentRoute, {
    params: ref,
    body: { body: "Thanks, starting tonight." },
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(entries(page)).toHaveCount(8);
  const expected = [
    ["created the task", "assigned the task to"],
    ["set the priority to High"],
    ["delegated the task to Planner", "Plan it first."],
    ["Planner posted 2 progress updates"],
    ["Looks good so far."],
    ["Planner posted a progress update"],
    ["handed the task back to the assignee", "Over to you."],
    ["Thanks, starting tonight."],
  ];
  for (const [index, texts] of expected.entries()) {
    for (const text of texts) {
      await expect(entries(page).nth(index)).toContainText(text);
    }
  }
  await expect(activity(page).getByRole("article")).toHaveCount(2);
  await expect(
    activity(page).getByText("Reading the star charts."),
  ).toBeHidden();
  await entries(page)
    .nth(3)
    .getByText("Planner posted 2 progress updates")
    .click();
  await expect(
    activity(page).getByText("Reading the star charts."),
  ).toBeVisible();
  await expect(
    activity(page)
      .getByRole("article")
      .getByText("Drafting the alignment plan."),
  ).toBeVisible();
  await expect(activity(page).getByRole("article")).toHaveCount(4);

  const relay = page.getByRole("region", { name: "Relay trail" });
  await expect(page.getByRole("button", { name: "Relay trail" })).toBeHidden();
  await expect(relay.getByRole("listitem")).toHaveCount(3);
  await expect(relay).toContainText("Plan it first.");
  await expect(relay).toContainText("Over to you.");
  await expect(relay.getByText("Plan it first.")).toBeVisible();
  await expect(relay.getByText("Over to you.")).toBeVisible();
  await expect(
    activity(page).getByRole("region", { name: "Relay trail" }),
  ).toHaveCount(0);
  await expect(
    properties(page).getByRole("region", { name: "Relay trail" }),
  ).toHaveCount(0);
  const composer = page.getByLabel("Comment", { exact: true });
  await expect(async () => {
    expect(await top(relay)).toBeGreaterThan(await top(properties(page)));
    expect(await left(relay)).toBe(await left(properties(page)));
    expect(await left(properties(page))).toBeGreaterThan(
      await left(activity(page)),
    );
    expect(await top(composer)).toBeGreaterThan(
      await top(entries(page).last()),
    );
  }).toPass();
});

test("Activity names visible projects and keeps a project from the former team anonymous", async ({
  page,
}) => {
  const { api } = await workspace();
  const source = await newProject(api, "Source");
  const target = await newProject(api, "Target");
  const reader = await newReader(api, target);
  const visible = await api.request(createOutcomeRoute, {
    body: { name: "Launch", leadTeamId: target.id },
  });
  const hidden = await api.request(createOutcomeRoute, {
    body: { name: "Internal delivery", leadTeamId: source.id },
  });
  const task = await newTask(api, source, "Prepare the release");
  const params = { ref: task.id };
  await api.request(updateTaskRoute, {
    params,
    body: { outcomeId: hidden.id },
  });
  const { task: moved } = await api.request(updateTaskRoute, {
    params,
    body: { projectId: target.id },
  });
  await api.request(updateTaskRoute, {
    params,
    body: { outcomeId: visible.id },
  });
  await api.request(updateTaskRoute, { params, body: { outcomeId: null } });

  await signIn(page, reader.credentials);
  const timeline = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/timeline"),
  );
  const lookup = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/v1/outcomes/${visible.id}`,
  );
  await page.goto(`/tasks/${moved.identifier}`);
  const [history, project] = await Promise.all([timeline, lookup]);
  expect(history.ok()).toBe(true);
  expect(await history.text()).not.toContain(hidden.id);
  expect(project.ok()).toBe(true);
  await expect(
    activity(page).getByText("Added to project Launch"),
  ).toBeVisible();
  await expect(
    activity(page).getByText("Removed from project Launch"),
  ).toBeVisible();
  await expect(
    activity(page).getByText("Removed from a project"),
  ).toBeVisible();
  await expect(activity(page)).not.toContainText(hidden.name);
  await expect(activity(page)).not.toContainText(hidden.id);
});

test("the Comment button sits below the editor inside the field at 1440 and 390 pixels, follows the editor in tab order, and the editor shortcut posts the comment", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Pottery");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Glaze the bowls ${suffix()}`);
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const editor = page.getByRole("textbox", { name: "Comment", exact: true });
  const submit = page.getByRole("button", { name: "Comment", exact: true });
  const field = page.locator(".border-field-boundary").filter({ has: editor });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(async () => {
      const [frame, text, button] = await Promise.all([
        box(field),
        box(editor),
        box(submit),
      ]);
      expect(button.x).toBeGreaterThan(frame.x);
      expect(button.x + button.width).toBeLessThan(frame.x + frame.width);
      expect(button.y).toBeGreaterThanOrEqual(text.y + text.height);
      expect(button.y + button.height).toBeLessThan(frame.y + frame.height);
      expect(frame.x + frame.width - (button.x + button.width)).toBeLessThan(
        button.x - frame.x,
      );
    }).toPass();
  }

  await editor.fill("The blue glaze is ready.");
  await page.keyboard.press("Tab");
  await expect(submit).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(activity(page)).toContainText("The blue glaze is ready.");
  await expect(editor).toHaveText("");
});

test("while the server is slow, a description save, a status change and two label toggles all save in turn: none is refused and no label is lost", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Studio");
  const reader = await newReader(api, project);
  for (const name of ["Lighting", "Sound"]) {
    await api.request(createLabelRoute, {
      body: { name, color: "#82868e", projectId: project.id },
    });
  }
  const task = await newTask(api, project, `Tune the piano ${suffix()}`);
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const save = Promise.withResolvers<void>();
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") {
      await save.promise;
    }
    await route.fallback();
  });

  try {
    await page.getByRole("textbox", { name: "Description" }).click();
    await page.keyboard.type("Check every string.");
    await properties(page)
      .getByRole("button", { name: "Status: Backlog" })
      .click();
    await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
    await properties(page)
      .getByRole("button", { name: /^Labels:/ })
      .click();
    await page.getByRole("menuitemcheckbox", { name: "Lighting" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Sound" }).press("Space");
    await expect(page.getByRole("menu")).toBeVisible();
  } finally {
    save.resolve();
  }

  await expect
    .poll(
      async () => {
        const saved = await serverTask(api, task);
        return {
          description: saved.description,
          labels: saved.labelIds.length,
          status: saved.statusId === task.statusId,
        };
      },
      { timeout: 15_000 },
    )
    .toEqual({
      description: "Check every string.",
      labels: 2,
      status: false,
    });
  await expect(
    page.getByRole("menuitemcheckbox", { checked: true }),
  ).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    properties(page).getByRole("button", {
      name: "Labels: Lighting, Sound",
    }),
  ).toBeVisible();
});

test("a refused label change closes the menu and shows the reason once", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Studio");
  const reader = await newReader(api, project);
  await api.request(createLabelRoute, {
    body: { name: "Sound", color: "#82868e", projectId: project.id },
  });
  const task = await newTask(api, project, "Tune the piano");
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: problemType("forbidden"),
            status: 403,
            title: "Forbidden",
            detail: "This label change was refused.",
          },
        })
      : route.fallback(),
  );
  await properties(page)
    .getByRole("button", { name: /^Labels:/ })
    .click();
  await page.getByRole("menuitemcheckbox", { name: "Sound" }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveText(
    "This label change was refused.",
  );
});

test("a property change waits for the server: two quick changes both save, a change is kept when someone else changed another field and refused with the latest shown when they changed the same one, and offline it fails with the offline message and is never sent", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Workshop");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Sharpen the chisels ${suffix()}`);
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  async function choose(property: string, current: string, choice: string) {
    await properties(page)
      .getByRole("button", { name: `${property}: ${current}` })
      .click();
    await page
      .getByRole("menu", { name: `${property}: ${current}` })
      .getByRole("menuitem", { name: choice, exact: true })
      .click();
  }

  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await route.fallback();
  });
  await choose("Status", "Backlog", "Todo");
  await choose("Priority", "No priority", "High");
  await expect(
    properties(page).getByRole("button", { name: "Status: Todo" }),
  ).toBeVisible();
  await expect(
    properties(page).getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(async () => {
      const saved = await serverTask(api, task);
      return saved.priority;
    })
    .toBe(2);
  await page.unrouteAll({ behavior: "ignoreErrors" });

  const followAgain = await stopFollowingChanges(page);
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { priority: 1 },
  });
  await choose("Status", "Todo", "In Progress");
  await expect(
    properties(page).getByRole("button", { name: "Status: In Progress" }),
  ).toBeVisible();
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect((await serverTask(api, task)).priority).toBe(1);

  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { priority: 3 },
  });
  await choose("Priority", "Urgent", "Low");
  await expect(page.getByRole("alert")).toContainText(
    `${task.identifier} changed since this page loaded, so your change was not saved. The page now shows the latest.`,
  );
  await expect(
    properties(page).getByRole("button", { name: "Priority: Medium" }),
  ).toBeVisible();
  expect((await serverTask(api, task)).priority).toBe(3);
  await followAgain();

  await choose("Priority", "Medium", "Urgent");
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  await properties(page)
    .getByRole("button", { name: "Priority: Urgent" })
    .click();
  await context.setOffline(true);
  await expect(
    page.getByText("You're offline. Showing saved data.", { exact: true }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "Low", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(offlineMessage);
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  await context.setOffline(false);
  await page.reload();
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  expect((await serverTask(api, task)).priority).toBe(1);
});

test.describe("without the service worker", () => {
  test.use({ serviceWorkers: "block" });

  test("a change that is kept next to another person's change shows on the page also when the task cannot be read after it", async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Kiln");
    const reader = await newReader(api, project);
    const task = await newTask(api, project, `Fire the bowls ${suffix()}`);
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const status = properties(page).getByRole("button", { name: /^Status:/ });
    await expect(status).toHaveAccessibleName("Status: Backlog");
    await stopFollowingChanges(page);
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { priority: 1 },
    });
    let refusedReads = 0;
    await page.route(`**/api/v1/tasks/${task.identifier}?*relay*`, (route) => {
      refusedReads += 1;
      return route.fulfill({ status: 400, json: {} });
    });
    await status.click();
    await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
    await expect(status).toHaveAccessibleName("Status: Todo");
    await expect(
      properties(page).getByRole("button", { name: "Priority: Urgent" }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(refusedReads).toBeGreaterThan(0);
  });
});

test("of two quick changes, the first is kept and the second is refused when someone else changed the field of the second", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Forge");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Heat the iron ${suffix()}`);
  await signIn(page, reader.credentials);
  await stopFollowingChanges(page);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(
    properties(page).getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { priority: 1 },
  });

  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") await released;
    await route.fallback();
  });
  await properties(page)
    .getByRole("button", { name: "Status: Backlog" })
    .click();
  await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
  await properties(page)
    .getByRole("button", { name: "Priority: No priority" })
    .click();
  await page.getByRole("menuitem", { name: "Low", exact: true }).click();
  release();

  await expect(page.getByRole("alert")).toContainText(
    `${task.identifier} changed since this page loaded`,
  );
  await expect(
    properties(page).getByRole("button", { name: "Status: Todo" }),
  ).toBeVisible();
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  expect((await serverTask(api, task)).priority).toBe(1);
});

test("below 1024 pixels Properties and Relay trail are collapsed keyboard disclosures before Activity in one column, with no horizontal scrolling at 390 pixels even when the trail shows a long hand-off note", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const receiver = await newReader(api, project);
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Prune the roses ${suffix()}`);
  const handoffNote = `Use the sharp shears and follow the pruning sequence marked on the garden plan. The reference for the climbing roses is ${"RoseBedPruningReference".repeat(8)}.`;
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId: receiver.user.id, handoffNote },
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Start with the climbers." },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const toggle = page.getByRole("button", { name: "Properties" });
  const trailToggle = page.getByRole("button", { name: "Relay trail" });
  const relay = page.getByRole("region", {
    name: "Relay trail",
    includeHidden: true,
  });
  const handoff = relay.getByText(handoffNote, { exact: true });
  const activityHeading = activity(page).getByRole("heading", {
    name: "Activity",
  });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(properties(page)).toBeHidden();
  await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
  await expect(handoff).toBeAttached();
  await expect(handoff).toBeHidden();
  await expect(activityHeading).toBeInViewport({ ratio: 1 });
  const description = page.getByRole("region", { name: "Description" });
  await expect(async () => {
    expect(await top(toggle)).toBeGreaterThan(await top(description));
    expect(await top(trailToggle)).toBeGreaterThan(await top(toggle));
    expect(await top(activityHeading)).toBeGreaterThan(await top(trailToggle));
  }).toPass();

  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const firstInside = properties(page).getByRole("button", {
    name: "No due date",
  });
  await expect(firstInside).toBeVisible();
  await expect(trailToggle).toHaveAttribute("aria-expanded", "false");
  await expect
    .poll(() => top(activity(page)))
    .toBeGreaterThan(await top(properties(page)));
  await page.keyboard.press("Tab");
  await expect(firstInside).toBeFocused();
  await expectNoHorizontalScroll(page);

  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(properties(page)).toBeHidden();
  await expect(activity(page)).toContainText("Start with the climbers.");

  await trailToggle.focus();
  const collapsedActivityTop = await top(activityHeading);
  await page.keyboard.press("Enter");
  await expect(trailToggle).toHaveAttribute("aria-expanded", "true");
  await expect(handoff).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expect
    .poll(() => top(activityHeading))
    .toBeGreaterThan(collapsedActivityTop);
  await page.keyboard.press("Space");
  await expect(handoff).toBeHidden();

  await page.setViewportSize({ width: 1024, height: 800 });
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(toggle).toBeHidden();
  await expect(trailToggle).toBeHidden();
  await expect(handoff).toBeVisible();
  await expect(
    properties(page).getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  await expect(async () => {
    expect(await left(properties(page))).toBeGreaterThan(
      await left(activity(page)),
    );
  }).toPass();
});
