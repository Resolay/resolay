import { randomBytes } from "node:crypto";
import {
  archiveTaskRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const nextQuestion = (page: Page) => page.clock.fastForward(5_000);

async function setUp(page: Page) {
  const { api } = await workspace();
  const key = `F${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Follow ${key}` },
  });
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const status = (name: string) => {
    const found = statuses.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  const create = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...body } as never,
      })
    ).task;
  const change = (ref: string, body: UpdateTask) =>
    api.request(updateTaskRoute, { params: { ref }, body });
  await page.clock.install();
  await signIn(page, reader.credentials);
  return { api, key, reader, status, create, change };
}

test("a task page shows another person's changes and keeps the comment being typed, its focus and its place", async ({
  page,
}) => {
  const { api, reader, status, create, change } = await setUp(page);
  const task = await create("Paint the fence", {
    description: Array.from({ length: 60 }, (_, line) => `Step ${line}`).join(
      "\n\n",
    ),
  });
  await page.goto(`/tasks/${task.identifier}`);
  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.click();
  await page.keyboard.type("Half a thou");
  const place = async () => (await comment.boundingBox())?.y ?? Number.NaN;
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  const before = await place();

  await change(task.identifier, {
    title: "Paint the gate",
    statusId: status("In Progress"),
    assigneeId: reader.user.id,
  });
  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "The green paint is here." },
  });
  await nextQuestion(page);

  await expect(
    page.getByRole("heading", { name: "Paint the gate", level: 1 }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Status: In Progress" }),
  ).toBeVisible();
  await expect(page.getByText("The green paint is here.")).toHaveCount(1);
  await expect(comment).toBeFocused();
  expect(Math.abs((await place()) - before)).toBeLessThan(3);
  await page.keyboard.type("ght");
  await expect(comment).toHaveText("Half a thought");
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox 1 unread" }),
  ).toBeVisible();
});

for (const layout of ["list", "board"]) {
  test(`a team ${layout} shows new, changed and archived tasks, and the focus follows a task that moves`, async ({
    page,
  }) => {
    const { api, key, status, create, change } = await setUp(page);
    const first = await create("Mow the lawn", { statusId: status("Todo") });
    const second = await create("Rake the leaves", {
      statusId: status("Todo"),
    });
    await create("Water the roses", { statusId: status("In Progress") });
    await page.goto(`/teams/${key}?view=${layout}`);
    const link = (name: string) => page.getByRole("link", { name });
    await link("Mow the lawn").focus();
    await change(first.identifier, { statusId: status("In Progress") });
    await api.request(archiveTaskRoute, {
      params: { ref: second.identifier },
    });
    await create("Trim the hedge", { statusId: status("Todo") });
    await nextQuestion(page);
    await expect(link("Trim the hedge")).toBeVisible();
    await expect(link("Rake the leaves")).toHaveCount(0);
    await expect(
      page
        .getByRole("region", { name: "In Progress" })
        .getByRole("link", { name: "Mow the lawn" }),
    ).toBeFocused();
  });
}

test("My tasks and the Inbox show an assignment by another person", async ({
  page,
}) => {
  const { reader, create, change } = await setUp(page);
  const mine = await create("Order the bricks");
  await page.goto("/my-tasks/assigned");
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
  await change(mine.identifier, { assigneeId: reader.user.id });
  await nextQuestion(page);
  await expect(
    page.getByRole("main").getByRole("link", { name: "Order the bricks" }),
  ).toBeVisible();

  await page.goto("/inbox");
  const rows = page.getByRole("list", { name: "Notifications" });
  await expect(
    rows.getByRole("link", { name: "Order the bricks" }),
  ).toBeVisible();
  const next = await create("Order the sand");
  await change(next.identifier, { assigneeId: reader.user.id });
  await nextQuestion(page);
  await expect(
    rows.getByRole("link", { name: "Order the sand" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox 2 unread" }),
  ).toBeVisible();
});

test("an open menu stays open while its task moves, and the list shows the move after it closes", async ({
  page,
}) => {
  const { key, status, create, change } = await setUp(page);
  const task = await create("Sweep the yard", { statusId: status("Todo") });
  await page.goto(`/teams/${key}?view=list`);
  await page.getByRole("button", { name: "Priority: No priority" }).click();
  const menu = page.getByRole("menu", { name: "Priority" });
  await expect(menu).toBeVisible();
  await change(task.identifier, { statusId: status("In Progress") });
  for (const question of ["first", "after the first is done"]) {
    const answered = page.waitForResponse(/changesOnly=true/);
    await nextQuestion(page);
    expect(await (await answered).json(), question).toMatchObject({
      changed: true,
    });
  }
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await nextQuestion(page);
  await expect(
    page
      .getByRole("region", { name: "In Progress" })
      .getByRole("link", { name: "Sweep the yard" }),
  ).toBeVisible();
});
