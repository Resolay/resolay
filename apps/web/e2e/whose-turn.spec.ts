import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listNotificationsRoute,
  listStatusesRoute,
  listTaskSpansRoute,
  type StatusType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { withDatabase } from "./acceptance/world.ts";
import { agentApi } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({
  colorScheme: "light",
  serviceWorkers: "block",
  viewport: { width: 1280, height: 844 },
});

async function pressroom() {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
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
  await signIn(page, reader.credentials);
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
  await signIn(page, reader.credentials);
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
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, "waiting");
  }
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
  await signIn(page, reader.credentials);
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
  await expect
    .poll(async () =>
      (
        await reader.api.request(listNotificationsRoute, { query: {} })
      ).data.some((item) => item.task.id === task.id),
    )
    .toBe(true);
  await signIn(page, reader.credentials);
  await page.goto("/inbox");
  const notification = row(page, task);
  await expect(notification).toContainText(question);
  await notification.click();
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
    await page.setViewportSize({ width: 390, height: 844 });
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

  await signIn(page, reader.credentials);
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
        await page.setViewportSize({ width: 390, height: 844 });
        await shot(page, "delegate");
        await page.setViewportSize({ width: 1280, height: 844 });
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
