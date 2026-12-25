import { randomBytes } from "node:crypto";
import {
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  type Priority,
  problemType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

function suffix() {
  return randomBytes(3).toString("hex").toUpperCase();
}

async function setupTeam(name: string) {
  const { api } = await workspace();
  const key = `D${suffix()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const statusId = (label: string) => {
    const found = statuses.find((s) => s.name === label);
    if (!found) throw new Error(`Missing status ${label}`);
    return found.id;
  };
  const newTask = async (
    title: string,
    extra: {
      status?: string;
      priority?: Priority;
      outcomeId?: string;
    } = {},
  ) => {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        statusId: statusId(extra.status ?? "Todo"),
        ...(extra.priority === undefined ? {} : { priority: extra.priority }),
        ...(extra.outcomeId ? { outcomeId: extra.outcomeId } : {}),
      } as never,
    });
    return task;
  };
  const stored = (ref: string) =>
    api.request(getTaskRoute, { params: { ref }, query: {} });
  return { api, project, reader, statusId, newTask, stored };
}

function patchesOf(page: Page): unknown[] {
  const bodies: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") bodies.push(request.postDataJSON());
  });
  return bodies;
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board" });
}

function column(page: Page, name: string) {
  return board(page).getByRole("region", { name, exact: true });
}

function cardIn(page: Page, scope: ReturnType<Page["locator"]>, task: Task) {
  return scope
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task.identifier }) });
}

test("dragging a card moves it immediately between status columns, saves it, and clicking afterward opens the task", async ({
  page,
}) => {
  const { project, reader, statusId, newTask, stored } =
    await setupTeam("Drag");
  const task = await newTask("Move across columns");
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);

  let releasePatch: (() => void) | undefined;
  const patchHeld = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let patchStarted: (() => void) | undefined;
  const sawPatch = new Promise<void>((resolve) => {
    patchStarted = resolve;
  });
  await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    patchStarted?.();
    await patchHeld;
    await route.continue();
  });

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  await expect(cardIn(page, todoCol, task)).toBeVisible();

  await cardIn(page, todoCol, task).dragTo(inProgressCol);
  await sawPatch;
  await expect(cardIn(page, inProgressCol, task)).toBeVisible();
  await expect(cardIn(page, todoCol, task)).toHaveCount(0);

  releasePatch?.();
  await expect
    .poll(async () => (await stored(task.identifier)).statusId)
    .toBe(statusId("In Progress"));
  await expect(cardIn(page, inProgressCol, task)).toBeVisible();

  await cardIn(page, inProgressCol, task)
    .getByRole("link", { name: task.identifier })
    .click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
});

test("dragging a card moves it between priority columns", async ({ page }) => {
  const { project, reader, newTask, stored } = await setupTeam("Priority");
  const task = await newTask("Raise priority", { priority: 2 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);

  await page.getByRole("button", { name: "Display options" }).click();
  const menu = page.getByRole("menu", { name: "Display options" });
  await menu
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Priority", exact: true })
    .click();
  await page.keyboard.press("Escape");

  const highCol = column(page, "High");
  const urgentCol = column(page, "Urgent");
  await expect(cardIn(page, highCol, task)).toBeVisible();
  await cardIn(page, highCol, task).dragTo(urgentCol);

  await expect(cardIn(page, urgentCol, task)).toBeVisible();
  await expect
    .poll(async () => (await stored(task.identifier)).priority)
    .toBe(1);
});

test("dropping on the same column, outside a column, or pressing Escape changes nothing", async ({
  page,
}) => {
  const { project, reader, newTask } = await setupTeam("Noop");
  const task = await newTask("Stay put");
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);
  const patches = patchesOf(page);

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  const card = cardIn(page, todoCol, task);
  await expect(card).toBeVisible();

  await card.dragTo(todoCol);
  await expect(card).toBeVisible();

  await card.dragTo(page.getByRole("heading", { level: 1 }));
  await expect(card).toBeVisible();

  await card.evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }),
    );
  });
  await inProgressCol.evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      }),
    );
  });
  await expect(inProgressCol).toHaveAttribute("data-drop-state", "accept");
  await page.keyboard.press("Escape");
  await expect(inProgressCol).not.toHaveAttribute("data-drop-state");
  await expect(card).toBeVisible();
  expect(patches).toEqual([]);
});

test("columns that cannot take a card refuse the drop while valid ones accept", async ({
  page,
}) => {
  const { api, project, reader, newTask, stored, statusId } =
    await setupTeam("Alpha");
  await api.request(createStatusRoute, {
    params: { key: project.key },
    body: { name: "In Review", type: "started", color: "#5e6ad2" },
  });
  const otherKey = `B${suffix()}`;
  const otherTeam = await api.request(createProjectRoute, {
    body: { key: otherKey, name: `Beta ${otherKey}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: otherKey, actorId: reader.user.id },
    body: { role: "member" },
  });
  await api.request(createStatusRoute, {
    params: { key: otherKey },
    body: { name: "Beta Only", type: "unstarted", color: "#5e6ad2" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Cross ${suffix()}`,
      leadTeamId: project.id,
      teamIds: [project.id, otherTeam.id],
    },
  });
  const todoTask = await newTask("Refused in started", {
    status: "Todo",
    outcomeId: outcome.id,
  });
  const startedTask = await newTask("Accepted in todo", {
    status: "In Progress",
    outcomeId: outcome.id,
  });
  await signIn(page, reader.credentials);
  await page.goto(`/project/${outcome.id}`);

  await page.getByRole("button", { name: "Display options" }).click();
  const menu = page.getByRole("menu", { name: "Display options" });
  await menu
    .getByRole("group", { name: "Layout" })
    .getByRole("menuitemradio", { name: "Board", exact: true })
    .click();
  await page.keyboard.press("Escape");

  const patches = patchesOf(page);
  const startedCol = column(page, "In Progress");
  const todoCol = column(page, "Todo");
  await expect(cardIn(page, todoCol, todoTask)).toBeVisible();
  await expect(cardIn(page, startedCol, startedTask)).toBeVisible();

  await cardIn(page, todoCol, todoTask).dragTo(startedCol);
  await expect(cardIn(page, todoCol, todoTask)).toBeVisible();
  expect(patches).toEqual([]);

  await cardIn(page, startedCol, startedTask).dragTo(todoCol);
  await expect(cardIn(page, todoCol, startedTask)).toBeVisible();
  await expect
    .poll(async () => (await stored(startedTask.identifier)).statusId)
    .toBe(statusId("Todo"));

  await page.getByRole("button", { name: "Display options" }).click();
  await page
    .getByRole("menu", { name: "Display options" })
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Status", exact: true })
    .click();
  await page.keyboard.press("Escape");

  const todoCols = column(page, "Todo");
  const alphaTodo = todoCols.filter({
    has: page.getByRole("link", { name: todoTask.identifier }),
  });
  const betaTodo = todoCols.filter({
    hasNot: page.getByRole("link", { name: todoTask.identifier }),
  });
  await expect(cardIn(page, alphaTodo, todoTask)).toBeVisible();
  await expect(betaTodo).toBeVisible();
  const countBefore = patches.length;
  await cardIn(page, alphaTodo, todoTask).dragTo(betaTodo);
  await expect(cardIn(page, alphaTodo, todoTask)).toBeVisible();
  expect(patches.length).toBe(countBefore);
});

test("a server refusal returns the card and shows the reason, and a stale task shows the conflict message", async ({
  page,
}) => {
  const { api, project, reader, newTask } = await setupTeam("Refusal");
  const task = await newTask("Server checks");
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  await expect(cardIn(page, todoCol, task)).toBeVisible();

  await page.route(
    `**/api/v1/tasks/${task.identifier}`,
    async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      await route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        body: JSON.stringify({
          type: problemType("forbidden"),
          title: "Cannot update this task",
          status: 403,
        }),
      });
    },
    { times: 1 },
  );

  await cardIn(page, todoCol, task).dragTo(inProgressCol);
  await expect(page.getByRole("alert")).toContainText(
    "Cannot update this task",
  );
  await expect(cardIn(page, todoCol, task)).toBeVisible();
  await expect(cardIn(page, inProgressCol, task)).toHaveCount(0);

  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { priority: 2 },
  });
  await cardIn(page, todoCol, task).dragTo(inProgressCol);
  await expect(page.getByRole("alert")).toContainText(
    `${task.identifier} changed since the list loaded`,
  );
  await expect(
    cardIn(page, todoCol, task).getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();
});

test("dragging a card while offline changes nothing", async ({
  page,
  context,
}) => {
  const { project, reader, newTask } = await setupTeam("Offline");
  const task = await newTask("Offline card");
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);
  const patches = patchesOf(page);

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  await expect(cardIn(page, todoCol, task)).toBeVisible();

  await context.setOffline(true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await cardIn(page, todoCol, task).dragTo(inProgressCol);
  await expect(cardIn(page, todoCol, task)).toBeVisible();
  await expect(cardIn(page, inProgressCol, task)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(patches).toEqual([]);
  await context.setOffline(false);
});

test("holding a dragged card near the board edge scrolls the board sideways", async ({
  page,
}) => {
  const { api, project, reader, newTask } = await setupTeam("Edge");
  for (const name of ["Stage 1", "Stage 2", "Stage 3", "Stage 4"]) {
    await api.request(createStatusRoute, {
      params: { key: project.key },
      body: { name, type: "started", color: "#5e6ad2" },
    });
  }
  const task = await newTask("Scroll along");
  await page.setViewportSize({ width: 800, height: 700 });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}?view=board`);

  const boardEl = board(page);
  const card = cardIn(page, column(page, "Todo"), task);
  await expect(card).toBeVisible();
  await expect
    .poll(() => boardEl.evaluate((el) => el.scrollWidth > el.clientWidth))
    .toBe(true);

  await card.evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }),
    );
  });
  await boardEl.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const dt = new DataTransfer();
    el.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: rect.right - 16,
        clientY: rect.top + 80,
        dataTransfer: dt,
      }),
    );
  });
  await expect
    .poll(() => boardEl.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);
  await card.evaluate((el) => {
    el.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
  });
});
