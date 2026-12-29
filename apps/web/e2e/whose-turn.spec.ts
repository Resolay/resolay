import { join } from "node:path";
import {
  createAgentRoute,
  createDependencyRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listNotificationsRoute,
  listStatusesRoute,
  listTaskSpansRoute,
  type StatusType,
  setProjectMemberRoute,
  type Task,
  updateNotificationRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { withDatabase } from "./acceptance/world.ts";
import { agentApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({
  colorScheme: "light",
  serviceWorkers: "block",
  viewport: { width: 1280, height: 844 },
});

async function pressroom() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const project = await api.request(createProjectRoute, {
    body: {
      key: `P${tag.toUpperCase()}`,
      name: "Pressroom",
      visibility: "private",
    },
  });
  const reader = await newReader(api, project, "Mira Vale");
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Alder", handle: `alder-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const alder = await agentApi(agent);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = (type: StatusType) => {
    const found = statuses.find((status) => status.type === type);
    if (!found) throw new Error(`Expected a ${type} status`);
    return found.id;
  };
  const create = async (
    title: string,
    type: StatusType,
    fields: Partial<Pick<Task, "delegateId">> & { blockedBy?: string[] } = {},
  ) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          title,
          description: "The next print run is on Friday.",
          assigneeId: reader.user.id,
          statusId: status(type),
          ...fields,
        },
      })
    ).task;
  const handBack = async (
    title: string,
    question: string,
    blockedBy?: string[],
  ) => {
    const task = await create(title, "backlog", {
      delegateId: agent.id,
      ...(blockedBy && { blockedBy }),
    });
    await alder.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { delegateId: null, handoffNote: question },
    });
    return task;
  };
  return { api, project, reader, agent, status, create, handBack };
}

const row = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);
const waiting = (page: Page) =>
  page.getByRole("region", { name: "Waiting for you", exact: true });
const shot = async (page: Page, name: string) => {
  const folder = process.env.RESOLAY_TURN_CAPTURES;
  if (folder)
    await page.screenshot({
      path: join(folder, `${name}-${page.viewportSize()?.width}.png`),
    });
};

test("a blocked hand-back has its note and blocker beside it in Peek and on the task", async ({
  page,
}) => {
  const { reader, agent, create, handBack } = await pressroom();
  const blocker = await create("Approve the front cover", "backlog", {
    delegateId: agent.id,
  });
  const blockerName = `Open ${blocker.identifier} ${blocker.title} Delegated to ${agent.displayName}`;
  const question = "Which paper should we use?";
  const task = await handBack("Order paper for the covers", question, [
    blocker.id,
  ]);
  await openSignedIn(page, reader.api);
  await expect(row(page, task)).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
  for (const width of process.env.RESOLAY_TURN_CAPTURES
    ? [1280, 390]
    : [1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/my-tasks/assigned");
    await row(page, task).focus();
    await page.keyboard.press("Space");
    const peek = page.getByRole("dialog", {
      name: `Peek at ${task.identifier}`,
    });
    const note = peek.getByRole("region", { name: "Handed to you" });
    await expect(note).toContainText(question);
    const peekBlocker = note.getByRole("link", {
      name: new RegExp(blocker.title),
    });
    await expect(peekBlocker).toHaveAttribute(
      "href",
      `/tasks/${blocker.identifier}`,
    );
    await expect(peekBlocker).toHaveAccessibleName(blockerName);
    await shot(page, "peek");
    await page.goto(`/tasks/${task.identifier}`);
    const taskNote = page.getByRole("region", {
      name: /Alder handed this to you/,
    });
    await expect(taskNote).toContainText(question);
    const taskBlocker = taskNote.getByRole("link", {
      name: new RegExp(blocker.title),
    });
    await expect(taskBlocker).toHaveAttribute(
      "href",
      `/tasks/${blocker.identifier}`,
    );
    await expect(taskBlocker).toHaveAccessibleName(blockerName);
    await shot(page, "task");
  }
});

test("Waiting for you orders by the current timeline span and shows its oldest age", async ({
  page,
}) => {
  const { api, reader, status, create } = await pressroom();
  const later = await create("Prepare the press", "backlog");
  const earlier = await create("Check the ink stock", "unstarted");
  const days = (n: number) =>
    new Date(Date.now() - n * 86_400_000).toISOString();
  const older = days(2);
  await withDatabase(async (db) => {
    for (const [task, at] of [
      [later, days(15)],
      [earlier, older],
    ] as const) {
      await db.query(
        "update task set status_since = $2, holder_since = $2, created_at = $2 where id = $1",
        [task.id, at],
      );
      await db.query(
        "update task_change set created_at = $2 where task_id = $1",
        [task.id, at],
      );
    }
  });
  const started = await api.request(updateTaskRoute, {
    params: { ref: later.identifier },
    body: { statusId: status("started") },
  });
  const timeline = await reader.api.request(listTaskSpansRoute, {
    query: { ids: later.id, since: days(20) },
  });
  expect(timeline.data[0]?.spans.at(-1)).toMatchObject({
    from: started.task.statusSince,
    waiting: true,
  });
  await page.clock.setFixedTime(
    Date.parse(started.task.updatedAt) + 7 * 60_000,
  );
  await openSignedIn(page, reader.api);
  await expect(waiting(page).locator("a[data-row]")).toContainText([
    earlier.title,
    later.title,
  ]);
  await expect(waiting(page).getByRole("heading")).toContainText(
    "oldest 2 days",
  );
  await expect(
    waiting(page)
      .getByRole("listitem")
      .filter({
        has: page.getByRole("link", { name: new RegExp(later.title) }),
      })
      .getByTitle(/Waits for Mira Vale/),
  ).toContainText("7 min");
  await shot(page, "waiting");
  if (process.env.RESOLAY_TURN_CAPTURES) {
    await resizeApp(page, { width: 390, height: 844 });
    await shot(page, "waiting");
  }
});

test("Assigned, By task and Agents agree on the oldest active wait", async ({
  page,
}) => {
  const { api, reader, status, create } = await pressroom();
  const moved = await create("Prepare the press", "unstarted");
  const oldest = await create("Check the ink stock", "unstarted");
  const blocker = await create("Approve the ink order", "backlog");
  const asleep = await create("Count the sleeves", "unstarted");
  await api.request(createDependencyRoute, {
    params: { ref: oldest.id },
    body: { blockerId: blocker.id },
  });
  await api.request(updateTaskRoute, {
    params: { ref: blocker.id },
    body: { statusId: status("completed") },
  });
  await api.request(updateTaskRoute, {
    params: { ref: moved.id },
    body: { statusId: status("started") },
  });
  const inbox = async () =>
    (await reader.api.request(listNotificationsRoute, { query: {} })).data.find(
      ({ task }) => task.id === asleep.id,
    );
  await expect.poll(async () => (await inbox())?.id).toBeDefined();
  const notification = await inbox();
  if (!notification) throw new Error("Expected an assignment notification");
  const now = Date.now();
  const hoursAgo = (hours: number) =>
    new Date(now - hours * 3600_000).toISOString();
  await reader.api.request(updateNotificationRoute, {
    params: { id: notification.id },
    body: { snoozedUntilAt: hoursAgo(-8) },
  });
  await withDatabase(async (db) => {
    for (const [task, held, statusSince] of [
      [moved, 12, 1.5],
      [oldest, 10, 10],
      [blocker, 13, 2.5],
      [asleep, 20, 20],
    ] as const) {
      await db.query(
        `update task set created_at=$2, holder_since=$2, status_since=$3,
           updated_at=$3, completed_at=case when completed_at is not null then $3::timestamptz end
         where id=$1`,
        [task.id, hoursAgo(held), hoursAgo(statusSince)],
      );
      await db.query(
        `update task_change set created_at=case
           when changes #> '{title,from}' = 'null'::jsonb then $2::timestamptz
           else $3::timestamptz end where task_id=$1`,
        [task.id, hoursAgo(held), hoursAgo(statusSince)],
      );
    }
    await db.query("update dependency set created_at=$2 where blocked_id=$1", [
      oldest.id,
      hoursAgo(8),
    ]);
  });

  await page.clock.install({ time: now });
  await openSignedIn(page, reader.api);
  const assigned = waiting(page);
  await expect(assigned.locator("a[data-row]")).toContainText([
    oldest.title,
    moved.title,
    asleep.title,
  ]);
  await expect(assigned.getByRole("heading")).toContainText("2 · oldest 2 h");
  await expect(assigned.getByText(/^Snoozed until/)).toBeVisible();

  await page.goto("/activity?group=task");
  const byTask = page
    .getByRole("heading", { name: "Waiting for you" })
    .locator("..");
  await expect(byTask.locator("[data-row]")).toHaveCount(2);
  await expect(byTask.locator("[data-row]")).toContainText([
    /Check the ink stock.*Waiting 2 h/,
    /Prepare the press.*Waiting 1 h/,
  ]);

  await page.goto("/agents");
  const agents = page.getByRole("link", {
    name: /^Waiting for you · 2 · oldest/,
  });
  await expect(agents).toHaveText("Waiting for you · 2 · oldest 2 h");
  await expect(agents).toHaveAttribute("href", "/my-tasks/assigned#waiting");
  await page.clock.fastForward(3600_000);
  await expect(agents).toHaveText("Waiting for you · 2 · oldest 3 h");
  await agents.click();
  await expect(assigned.locator("a[data-row]").first()).toContainText(
    oldest.title,
  );
  await expect(assigned.getByRole("heading")).toContainText("2 · oldest 3 h");
});

test("a newly unblocked task joins the end of Waiting for you when the pointer leaves", async ({
  page,
}) => {
  const { api, reader, status, create } = await pressroom();
  const blocker = await create("Approve the cover", "backlog");
  const blocked = await create("Print the cover", "unstarted", {
    blockedBy: [blocker.id],
  });
  const ready = await create("Check the binding", "unstarted");
  await page.clock.install();
  await openSignedIn(page, reader.api);
  const rows = waiting(page).locator("a[data-row]");
  await expect(rows).toHaveText([ready.title]);
  await expect(row(page, blocker)).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/v1/tasks",
    async (route) => {
      await release.promise;
      await route.fallback();
    },
  );
  await api.request(updateTaskRoute, {
    params: { ref: blocker.identifier },
    body: { statusId: status("completed") },
  });
  await page.clock.fastForward(5000);
  await row(page, ready).hover();
  release.resolve();
  await expect(page.getByText("No longer in view")).toBeVisible();
  await expect(rows).toHaveText([ready.title]);
  await page.mouse.move(0, 0);
  await expect(rows).toHaveText([ready.title, blocked.title]);
});

test("a read hand-back in Inbox shows the current holder in place of its old question", async ({
  page,
}) => {
  const { reader, handBack } = await pressroom();
  const question = "Shall I trim the margins?";
  const task = await handBack("Proof the index", question);
  const inboxNotification = async () =>
    (await reader.api.request(listNotificationsRoute, { query: {} })).data.find(
      (item) => item.task.id === task.id,
    );
  await expect.poll(inboxNotification).toBeDefined();
  await openSignedIn(page, reader.api, "/inbox");
  const notification = row(page, task);
  await expect(notification).toContainText(question);
  await page.goto(`/tasks/${task.identifier}`);
  await expect
    .poll(async () => (await inboxNotification())?.readAt)
    .toEqual(expect.any(String));
  const giveBack = page.getByRole("button", { name: "Give back to Alder…" });
  await giveBack.click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Give back", exact: true })
    .click();
  await expect(giveBack).toHaveCount(0);
  await expect(
    page.getByLabel("Activity").getByText(question, { exact: true }),
  ).toBeVisible();
  await page.goto("/inbox");
  await expect(notification).toContainText("Alder handed it back to you");
  await expect(notification).toContainText("Now with Alder");
  await expect(notification).not.toContainText(question);
  await shot(page, "inbox");
  if (process.env.RESOLAY_TURN_CAPTURES) {
    await resizeApp(page, { width: 390, height: 844 });
    await shot(page, "inbox");
  }
});

test("the delegate dialog can reopen or keep a closed task, while delegation by API keeps its status", async ({
  page,
}) => {
  const { api, reader, agent, status, create } = await pressroom();
  const done = await create("Correct the cover color", "completed");
  const canceled = await create("Replace the endpapers", "canceled");
  const direct = await create("Index the proofs", "completed");
  await api.request(updateTaskRoute, {
    params: { ref: direct.identifier },
    body: { delegateId: agent.id },
  });
  const stored = (task: Task) =>
    api.request(getTaskRoute, {
      params: { ref: task.identifier },
      query: {},
    });
  expect(await stored(direct)).toMatchObject({
    statusId: status("completed"),
    delegateId: agent.id,
  });

  await openSignedIn(page, reader.api);
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const choice = dialog.getByLabel("Status");
  for (const task of [done, canceled]) {
    await page.goto(`/tasks/${task.identifier}`);
    await page.getByRole("heading", { level: 1 }).focus();
    await page.keyboard.press("d");
    await dialog.getByLabel("Delegate").selectOption(agent.id);
    await expect(choice).toHaveValue(status("started"));
    const reopen = dialog.getByRole("button", { name: "Reopen and delegate" });
    await expect(reopen).toBeEnabled();
    if (task === done) {
      await dialog
        .getByLabel("Hand-off note")
        .fill("Please use red on the front cover.");
      await shot(page, "delegate");
      if (process.env.RESOLAY_TURN_CAPTURES) {
        await resizeApp(page, { width: 390, height: 844 });
        await shot(page, "delegate");
        await resizeApp(page, { width: 1280, height: 844 });
      }
    } else {
      await choice.selectOption({ label: "Keep current status" });
      await expect(reopen).toHaveCount(0);
    }
    await dialog
      .getByRole("button", {
        name: task === done ? "Reopen and delegate" : "Delegate",
        exact: true,
      })
      .click();
    await expect(dialog).toHaveCount(0);
    expect(await stored(task)).toMatchObject({
      statusId: task === done ? status("started") : status("canceled"),
      delegateId: agent.id,
    });
  }
});
