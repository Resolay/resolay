import { randomBytes } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  createAgentRoute,
  createCommentRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listNotificationsRoute,
  type Project,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { agentApi } from "./api.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";

const offlineMessage = "You're offline. Showing saved data.";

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
    page.getByRole("button", { name: "Move to project…" }),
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
  await header(page).getByRole("link", { name: after.name }).click();
  await expect(page).toHaveURL(`/projects/${after.key}`);
  await page.getByRole("link", { name: identifier }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: title, level: 1 }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`/projects/${after.key}`);
  await expect(page.getByRole("link", { name: identifier })).toBeFocused();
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

test("Activity lists changes and comments oldest first, keeps each hand-off note with its change, folds only adjacent progress updates, and the Relay trail stands apart under Properties", async ({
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
    activity(page).getByText("Drafting the alignment plan."),
  ).toBeHidden();
  await entries(page)
    .nth(3)
    .getByText("Planner posted 2 progress updates")
    .click();
  await expect(
    activity(page).getByText("Reading the star charts."),
  ).toBeVisible();
  await expect(
    activity(page).getByText("Drafting the alignment plan."),
  ).toBeVisible();
  await expect(activity(page).getByRole("article")).toHaveCount(4);

  const relay = page.getByRole("region", { name: "Relay trail" });
  await expect(relay.getByRole("listitem")).toHaveCount(3);
  await expect(relay).toContainText("Plan it first.");
  await expect(relay).toContainText("Over to you.");
  await expect(
    activity(page).getByRole("region", { name: "Relay trail" }),
  ).toHaveCount(0);
  await expect(
    properties(page).getByRole("region", { name: "Relay trail" }),
  ).toHaveCount(0);
  expect(await top(relay)).toBeGreaterThan(await top(properties(page)));
  expect(await left(relay)).toBe(await left(properties(page)));
  expect(await left(properties(page))).toBeGreaterThan(
    await left(activity(page)),
  );

  const composer = page.getByLabel("Comment", { exact: true });
  expect(await top(composer)).toBeGreaterThan(await top(entries(page).last()));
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
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() === "PATCH") {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await route.continue();
  });

  await page.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("Check every string.");
  await properties(page)
    .getByRole("button", { name: "Status: Backlog" })
    .click();
  await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
  for (const name of ["Lighting", "Sound"]) {
    await properties(page)
      .getByRole("button", { name: /^Labels:/ })
      .click();
    await page.getByRole("menuitem", { name }).click();
  }

  await expect
    .poll(async () => {
      const saved = await serverTask(api, task);
      return {
        description: saved.description,
        labels: saved.labelIds.length,
        status: saved.statusId === task.statusId,
      };
    })
    .toEqual({
      description: "Check every string.",
      labels: 2,
      status: false,
    });
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    properties(page).getByRole("button", {
      name: "Labels: Lighting, Sound",
    }),
  ).toBeVisible();
});

test("a property change waits for the server: two quick changes both save, a change to a task that moved meanwhile is refused and shows the latest, and offline it fails with the offline message and is never sent", async ({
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
    await route.continue();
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

  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { priority: 1 },
  });
  await choose("Status", "Todo", "In Progress");
  await expect(page.getByRole("alert")).toContainText(
    `${task.identifier} changed since this page loaded, so your change was not saved. The page now shows the latest.`,
  );
  await expect(
    properties(page).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();
  await expect(
    properties(page).getByRole("button", { name: "Status: Todo" }),
  ).toBeVisible();

  await choose("Status", "Todo", "In Progress");
  await expect(
    properties(page).getByRole("button", { name: "Status: In Progress" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  await context.setOffline(true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await choose("Priority", "Urgent", "Low");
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

test("below 1024 pixels the page is one column: a labeled Properties section after the description opens and closes from the keyboard before Activity, and nothing scrolls sideways at 390 pixels", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Prune the roses ${suffix()}`);
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Start with the climbers." },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const toggle = page.getByRole("button", { name: "Properties" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(properties(page)).toBeHidden();
  const description = page.getByRole("region", { name: "Description" });
  expect(await top(toggle)).toBeGreaterThan(await top(description));
  expect(await top(activity(page))).toBeGreaterThan(await top(toggle));

  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    properties(page).getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  expect(await top(activity(page))).toBeGreaterThan(
    await top(properties(page)),
  );
  await page.keyboard.press("Tab");
  await expect(
    properties(page).getByRole("button", { name: "Status: Backlog" }),
  ).toBeFocused();
  expect(
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= window.innerWidth",
    ),
  ).toBe(true);

  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(properties(page)).toBeHidden();
  await expect(activity(page)).toContainText("Start with the climbers.");

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
  await expect(toggle).toBeHidden();
  await expect(
    properties(page).getByRole("button", { name: "Status: Backlog" }),
  ).toBeVisible();
  expect(await left(properties(page))).toBeGreaterThan(
    await left(activity(page)),
  );
});
