import {
  archiveTaskRoute,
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
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

function suffix() {
  return uniqueSuffix().toUpperCase();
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

async function dragCard(
  page: Page,
  browserName: string,
  source: ReturnType<Page["locator"]>,
  target: ReturnType<Page["locator"]>,
) {
  if (browserName !== "webkit") {
    await source.dragTo(target);
    return;
  }
  const sourceHandle = await source.elementHandle();
  const targetHandle = await target.elementHandle();
  if (!sourceHandle || !targetHandle) throw new Error("Missing drag element");
  await page.evaluate(
    async ([from, to]) => {
      const frame = () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
      const dt = new DataTransfer();
      from.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }),
      );
      await frame();
      const enter = new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      to.dispatchEvent(enter);
      const over = new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      to.dispatchEvent(over);
      if (over.defaultPrevented) {
        to.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          }),
        );
      }
      from.dispatchEvent(
        new DragEvent("dragend", { bubbles: true, dataTransfer: dt }),
      );
    },
    [sourceHandle, targetHandle] as const,
  );
}

test.describe("with controlled task writes", () => {
  test.use({ serviceWorkers: "block" });

  test("dragging a card moves it immediately between status columns, saves it, and clicking afterward opens the task", async ({
    page,
    context,
    browserName,
  }) => {
    const { project, reader, statusId, newTask, stored } =
      await setupTeam("Drag");
    const task = await newTask("Move across columns");
    await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

    let releasePatch: (() => void) | undefined;
    const patchHeld = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    let patchStarted: (() => void) | undefined;
    const sawPatch = new Promise<void>((resolve) => {
      patchStarted = resolve;
    });
    await context.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      patchStarted?.();
      await patchHeld;
      await route.continue();
    });

    const todoCol = column(page, "Todo");
    const inProgressCol = column(page, "In Progress");
    await expect(cardIn(page, todoCol, task)).toBeVisible();
    await cardIn(page, todoCol, task).hover();

    await dragCard(
      page,
      browserName,
      cardIn(page, todoCol, task),
      inProgressCol,
    );
    await sawPatch;
    await expect(cardIn(page, inProgressCol, task)).toBeVisible();
    await expect(cardIn(page, todoCol, task)).toHaveCount(0);
    await expect(todoCol.getByRole("heading", { level: 2 })).toContainText("0");
    await expect(
      inProgressCol.getByRole("heading", { level: 2 }),
    ).toContainText("1");

    const moved = cardIn(page, inProgressCol, task);
    await moved.hover();
    await moved.hover({ position: { x: 24, y: 24 } });
    releasePatch?.();
    await expect
      .poll(async () => (await stored(task.identifier)).statusId)
      .toBe(statusId("In Progress"));
    await expect(cardIn(page, board(page), task)).toHaveAttribute(
      "draggable",
      "true",
    );
    expect(await moved.count()).toBe(1);
    await moved.getByRole("link", { name: task.identifier }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
  });

  test("two drops of different cards keep the first moved when it answers last, and a moving card is locked while others stay enabled", async ({
    page,
    context,
    browserName,
  }) => {
    const { project, reader, statusId, newTask, stored } =
      await setupTeam("Concurrent");
    const first = await newTask("First slow card");
    const second = await newTask("Second fast card");
    await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

    let releaseFirst: (() => void) | undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted: (() => void) | undefined;
    const sawFirst = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    await context.route(
      `**/api/v1/tasks/${first.identifier}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        firstStarted?.();
        await firstHeld;
        await route.continue();
      },
    );

    const todoCol = column(page, "Todo");
    const inProgressCol = column(page, "In Progress");
    await expect(cardIn(page, todoCol, first)).toBeVisible();
    await expect(cardIn(page, todoCol, second)).toBeVisible();

    await dragCard(
      page,
      browserName,
      cardIn(page, todoCol, first),
      inProgressCol,
    );
    await sawFirst;

    const movingFirst = cardIn(page, inProgressCol, first);
    await expect(movingFirst).toBeVisible();
    await expect(movingFirst).toHaveAttribute("draggable", "false");
    await expect(
      movingFirst.getByRole("button", { name: /^Status:/ }),
    ).toBeDisabled();
    await expect(
      movingFirst.getByRole("button", { name: /^Priority:/ }),
    ).toBeDisabled();

    const idleSecond = cardIn(page, todoCol, second);
    await expect(idleSecond).toHaveAttribute("draggable", "true");
    await expect(
      idleSecond.getByRole("button", { name: /^Status:/ }),
    ).toBeEnabled();

    const listRefreshed = page.waitForResponse(
      (res) =>
        res.request().method() === "GET" &&
        res.url().includes("/api/v1/tasks") &&
        res.ok(),
    );
    await dragCard(page, browserName, idleSecond, inProgressCol);
    await listRefreshed;
    const settledSecond = cardIn(page, inProgressCol, second);
    await expect(settledSecond).toBeVisible();
    await expect(settledSecond).toHaveAttribute("draggable", "true");
    await expect(cardIn(page, inProgressCol, first)).toBeVisible();
    await expect(
      inProgressCol.getByRole("heading", { level: 2 }),
    ).toContainText("2");
    await expect(todoCol.getByRole("heading", { level: 2 })).toContainText("0");

    releaseFirst?.();
    await expect
      .poll(async () => (await stored(first.identifier)).statusId)
      .toBe(statusId("In Progress"));
    await expect(movingFirst).toHaveAttribute("draggable", "true");
    await expect(
      movingFirst.getByRole("button", { name: /^Status:/ }),
    ).toBeEnabled();
  });
});

test("dragging a card moves it between priority columns", async ({
  page,
  browserName,
}) => {
  const { project, reader, newTask, stored } = await setupTeam("Priority");
  const task = await newTask("Raise priority", { priority: 2 });
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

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
  await dragCard(page, browserName, cardIn(page, highCol, task), urgentCol);

  await expect(cardIn(page, urgentCol, task)).toBeVisible();
  await expect
    .poll(async () => (await stored(task.identifier)).priority)
    .toBe(1);
});

test("dropping on the same column, outside a column, canceling a drag, or dragging selected text changes nothing", async ({
  page,
  browserName,
}) => {
  const { project, reader, newTask } = await setupTeam("Noop");
  const task = await newTask("Stay put");
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);
  const patches = patchesOf(page);

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  const card = cardIn(page, todoCol, task);
  await expect(card).toBeVisible();

  await dragCard(page, browserName, card, todoCol);
  await expect(card).toBeVisible();

  await dragCard(
    page,
    browserName,
    card,
    page.getByRole("heading", { level: 1 }),
  );
  await expect(card).toBeVisible();

  await card.evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }),
    );
  });
  const entered = await inProgressCol.evaluate((el) => {
    const dt = new DataTransfer();
    const enter = new DragEvent("dragenter", {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    el.dispatchEvent(enter);
    return enter.defaultPrevented;
  });
  expect(entered).toBe(true);
  await expect(inProgressCol).toHaveAttribute("data-drop-state", "accept");
  await card.evaluate((el) => {
    el.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
  });
  await expect(inProgressCol).not.toHaveAttribute("data-drop-state");

  await page.evaluate(
    ([fromCard, startHeading, endHeading]) => {
      const link = fromCard?.querySelector("a[data-row]");
      if (!link || !startHeading || !endHeading)
        throw new Error("Missing card link or headings");
      const range = document.createRange();
      range.setStartBefore(startHeading);
      range.setEndAfter(endHeading);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const dt = new DataTransfer();
      link.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }),
      );
    },
    [
      await card.elementHandle(),
      await todoCol.getByRole("heading", { level: 2 }).elementHandle(),
      await inProgressCol.getByRole("heading", { level: 2 }).elementHandle(),
    ] as const,
  );
  await inProgressCol.evaluate((el) => {
    const dt = new DataTransfer();
    const over = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    el.dispatchEvent(over);
    if (over.defaultPrevented) {
      el.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        }),
      );
    }
  });
  await expect(inProgressCol).not.toHaveAttribute("data-drop-state");
  await expect(card).toBeVisible();
  expect(patches).toEqual([]);
});

test("a refresh that removes the dragged card ends the drag and stops edge scroll", async ({
  page,
}) => {
  const { api, project, reader, newTask } = await setupTeam("Refresh");
  for (const name of ["Stage 1", "Stage 2", "Stage 3", "Stage 4"]) {
    await api.request(createStatusRoute, {
      params: { key: project.key },
      body: { name, type: "started", color: "#5e6ad2" },
    });
  }
  const task = await newTask("Disappears mid drag");
  await page.clock.install();
  await page.setViewportSize({ width: 800, height: 700 });
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

  const boardEl = board(page);
  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  const card = cardIn(page, todoCol, task);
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
  await page.clock.fastForward(100);
  await expect
    .poll(() => boardEl.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(0);

  await api.request(archiveTaskRoute, { params: { ref: task.identifier } });
  await page.clock.fastForward(31_000);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("visibilitychange"));
  });

  await expect(card).toHaveCount(0);
  await expect(inProgressCol).not.toHaveAttribute("data-drop-state");

  await boardEl.evaluate((el) => {
    el.scrollLeft = 0;
  });
  await page.clock.fastForward(200);
  await expect(boardEl).toHaveJSProperty("scrollLeft", 0);
});

test("columns that cannot take a card refuse the drop while valid ones accept", async ({
  page,
  browserName,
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
  await openSignedIn(page, reader.api, `/project/${outcome.id}`);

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

  await dragCard(
    page,
    browserName,
    cardIn(page, todoCol, todoTask),
    startedCol,
  );
  await expect(cardIn(page, todoCol, todoTask)).toBeVisible();
  expect(patches).toEqual([]);

  await dragCard(
    page,
    browserName,
    cardIn(page, startedCol, startedTask),
    todoCol,
  );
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
  await dragCard(
    page,
    browserName,
    cardIn(page, alphaTodo, todoTask),
    betaTodo,
  );
  await expect(cardIn(page, alphaTodo, todoTask)).toBeVisible();
  expect(patches.length).toBe(countBefore);
});

test.describe("with server refusal", () => {
  test.use({ serviceWorkers: "block" });

  test("a server refusal returns the card and shows the reason, a drop is kept when someone else changed the priority, and refused when they changed the status", async ({
    page,
    context,
    browserName,
  }) => {
    const { api, project, reader, newTask, statusId } =
      await setupTeam("Refusal");
    const task = await newTask("Server checks");
    await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

    const todoCol = column(page, "Todo");
    const inProgressCol = column(page, "In Progress");
    await expect(cardIn(page, todoCol, task)).toBeVisible();

    let releaseRefusal: (() => void) | undefined;
    const refusalHeld = new Promise<void>((resolve) => {
      releaseRefusal = resolve;
    });
    let refusalStarted: (() => void) | undefined;
    const sawRefusal = new Promise<void>((resolve) => {
      refusalStarted = resolve;
    });
    await context.route(
      `**/api/v1/tasks/${task.identifier}`,
      async (route) => {
        if (route.request().method() !== "PATCH") return route.continue();
        refusalStarted?.();
        await refusalHeld;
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

    const isTaskListRead = (request: { method(): string; url(): string }) => {
      const url = new URL(request.url());
      return (
        request.method() === "GET" &&
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("project") === project.key
      );
    };
    let taskReadsInFlight = 0;
    page.on("request", (request) => {
      if (isTaskListRead(request)) taskReadsInFlight += 1;
    });
    const onTaskReadDone = (request: { method(): string; url(): string }) => {
      if (isTaskListRead(request)) taskReadsInFlight -= 1;
    };
    page.on("requestfinished", onTaskReadDone);
    page.on("requestfailed", onTaskReadDone);
    const nextTaskListRead = () =>
      page.waitForResponse((response) => isTaskListRead(response.request()));

    await stopFollowingChanges(page);
    await dragCard(
      page,
      browserName,
      cardIn(page, todoCol, task),
      inProgressCol,
    );
    await sawRefusal;
    await expect(cardIn(page, inProgressCol, task)).toBeVisible();
    const afterRefusalRead = nextTaskListRead();
    releaseRefusal?.();

    await expect(page.getByRole("alert")).toContainText(
      "Cannot update this task",
    );
    await expect(cardIn(page, todoCol, task)).toBeVisible();
    await expect(cardIn(page, inProgressCol, task)).toHaveCount(0);
    await (await afterRefusalRead).finished();
    await expect.poll(() => taskReadsInFlight).toBe(0);

    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { priority: 2 },
    });
    const afterSaveRead = nextTaskListRead();
    await dragCard(
      page,
      browserName,
      cardIn(page, todoCol, task),
      inProgressCol,
    );
    await expect(
      cardIn(page, inProgressCol, task).getByRole("button", {
        name: "Priority: High",
      }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await (await afterSaveRead).finished();
    await expect.poll(() => taskReadsInFlight).toBe(0);

    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { statusId: statusId("Done") },
    });
    await dragCard(
      page,
      browserName,
      cardIn(page, inProgressCol, task),
      todoCol,
    );
    await expect(page.getByRole("alert")).toContainText(
      `${task.identifier} changed since the list loaded`,
    );
    await expect(cardIn(page, column(page, "Done"), task)).toBeVisible();
    await expect(cardIn(page, todoCol, task)).toHaveCount(0);
  });
});

test("dragging a card while offline changes nothing", async ({
  page,
  context,
  browserName,
}) => {
  const { project, reader, newTask } = await setupTeam("Offline");
  const task = await newTask("Offline card");
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);
  const patches = patchesOf(page);

  const todoCol = column(page, "Todo");
  const inProgressCol = column(page, "In Progress");
  await expect(cardIn(page, todoCol, task)).toBeVisible();

  await setWorkerOffline(context, true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await dragCard(page, browserName, cardIn(page, todoCol, task), inProgressCol);
  await expect(cardIn(page, todoCol, task)).toBeVisible();
  await expect(cardIn(page, inProgressCol, task)).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(patches).toEqual([]);
  await setWorkerOffline(context, false);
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
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);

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
