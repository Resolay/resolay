import { randomBytes } from "node:crypto";
import {
  archiveTaskRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listTasksRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const narrow = { width: 390, height: 844 };

async function openedTask(page: Page, title: string, comment?: string) {
  const { api } = await workspace();
  const key = `E${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Editing ${key}` },
  });
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  const params = { ref: task.identifier };
  await api.request(createCommentRoute, {
    params,
    body: { body: "A comment of someone else." },
  });
  if (comment !== undefined)
    await reader.api.request(createCommentRoute, {
      params,
      body: { body: comment },
    });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(titleField(page)).toHaveValue(title);
  return { api, reader, task, params, project };
}

const titleField = (page: Page) =>
  page.getByRole("textbox", { name: "Task title" });

const articles = (page: Page) =>
  page.getByRole("region", { name: "Activity" }).getByRole("article");

const commentActions = (page: Page) =>
  page.getByRole("button", { name: "Comment actions" });

const commentEditor = (page: Page) =>
  page.getByRole("textbox", { name: "Edit comment" });

const newComment = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const storedTask = ({ api }: Reader, { id }: Task) =>
  api.request(getTaskRoute, { params: { ref: id }, query: {} });

async function chooseFrom(page: Page, menu: string, item: string) {
  await page.getByRole("button", { name: menu }).click();
  await page
    .getByRole("menu", { name: menu })
    .getByRole("menuitem", { name: item })
    .click();
}

test("the title is edited in place: Enter and leaving the field save it, Escape restores it, and an empty title is not saved", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Mend the fence");
  const title = titleField(page);

  await title.click();
  await title.fill("Mend the north fence");
  await title.press("Enter");
  await expect(title).not.toBeFocused();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Mend the north fence");

  await title.fill("Mend the south fence");
  await page.getByRole("heading", { name: "Activity" }).click();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Mend the south fence");
  await expect(
    page
      .getByRole("region", { name: "Activity" })
      .getByRole("listitem")
      .filter({ hasText: "renamed the task" }),
  ).toHaveCount(2);

  const { version } = await storedTask(reader, task);
  await title.fill("Never saved");
  await title.press("Escape");
  await expect(title).toHaveValue("Mend the south fence");
  await title.press("Enter");
  await title.fill("   ");
  await title.press("Enter");
  await expect(title).toHaveValue("Mend the south fence");
  await page.reload();
  await expect(title).toHaveValue("Mend the south fence");
  expect((await storedTask(reader, task)).version).toBe(version);
});

test("a title typed just before Back is saved", async ({ page }) => {
  const { reader, task, project } = await openedTask(page, "Oil the hinges");
  await page.goto(`/teams/${project.key}`);
  await page.getByRole("link", { name: task.identifier }).click();
  await titleField(page).fill("Oil the gate hinges");
  await page.goBack();
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Oil the gate hinges");
});

test("a title that is refused or cannot be sent stays in the field with the reason", async ({
  page,
  context,
}) => {
  const { reader, task } = await openedTask(page, "Sweep the yard");
  const title = titleField(page);
  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: "urn:resolay:problem:forbidden",
            title: "Not allowed here",
            status: 403,
          },
        })
      : route.fallback(),
  );
  await title.fill("Sweep the back yard");
  await title.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Not allowed here");
  await expect(title).toHaveValue("Sweep the back yard");
  await page.unrouteAll({ behavior: "ignoreErrors" });

  await context.setOffline(true);
  await title.focus();
  await title.press("Enter");
  await expect(page.getByRole("alert")).toContainText("You're offline.");
  await expect(title).toHaveValue("Sweep the back yard");
  expect((await storedTask(reader, task)).title).toBe("Sweep the yard");

  await context.setOffline(false);
  await expect(page.getByText("You're offline.")).toHaveCount(1);
  await title.focus();
  await title.press("Enter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Sweep the back yard");
});

test("a title that someone else changed meanwhile is shown next to the typed one and only replaced on request, and another change to the task does not stop the save", async ({
  page,
}) => {
  const { api, reader, task, params } = await openedTask(page, "Stack wood");
  const title = titleField(page);

  await title.fill("Stack the wood");
  await api.request(updateTaskRoute, { params, body: { priority: 1 } });
  await title.press("Enter");
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Stack the wood");
  await expect(page.getByRole("alert")).toHaveCount(0);

  await title.fill("Stack the dry wood");
  await api.request(updateTaskRoute, { params, body: { title: "Burn wood" } });
  await title.press("Enter");
  const conflict = page.getByRole("alert");
  await expect(conflict).toContainText("The newer title: Burn wood");
  await expect(title).toHaveValue("Stack the dry wood");
  expect((await storedTask(reader, task)).title).toBe("Burn wood");
  await conflict.getByRole("button", { name: "Keep my title" }).click();
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Stack the dry wood");
  await expect(conflict).toHaveCount(0);

  await title.fill("Stack it");
  await api.request(updateTaskRoute, { params, body: { title: "Sell wood" } });
  await title.press("Enter");
  await conflict.getByRole("button", { name: "Use the newer title" }).click();
  await expect(title).toHaveValue("Sell wood");
  await expect(conflict).toHaveCount(0);
});

test("at 390 pixels a person edits and deletes their own comment, has no menu on the comment of someone else, and the draft of a new comment stays as it is", async ({
  page,
}) => {
  await page.setViewportSize(narrow);
  const { reader, params } = await openedTask(page, "Prune", "Cut the **low**");
  await expect(articles(page)).toHaveCount(2);
  await expect(commentActions(page)).toHaveCount(1);
  await newComment(page).click();
  await page.keyboard.type("An unsent draft");

  await chooseFrom(page, "Comment actions", "Edit…");
  await expect(commentEditor(page)).toBeFocused();
  await expect(commentEditor(page).locator("strong")).toHaveText("low");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" branches");
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(articles(page).last()).toContainText("Cut the low");
  await expect(articles(page).last()).not.toContainText("branches");

  await chooseFrom(page, "Comment actions", "Edit…");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" branches");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(articles(page).last()).toContainText("Cut the low branches");
  await expect(articles(page).last()).toContainText("Edited");
  await expect(articles(page).first()).not.toContainText("Edited");

  await chooseFrom(page, "Comment actions", "Delete…");
  const dialog = page.getByRole("dialog", { name: "Delete this comment?" });
  await expect(dialog).toContainText("says that the comment was deleted");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(commentActions(page)).toBeFocused();
  await chooseFrom(page, "Comment actions", "Delete…");
  await dialog.getByRole("button", { name: "Delete" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(articles(page).last()).toContainText("The comment was deleted.");
  await expect(articles(page).last()).toBeFocused();
  await expect(commentActions(page)).toHaveCount(0);

  await page.reload();
  await expect(newComment(page)).toHaveText("An unsent draft");
  const { data } = await reader.api.request(getTaskTimelineRoute, { params });
  expect(
    data.flatMap((item) =>
      item.kind === "comment" ? [item.comment.body] : [],
    ),
  ).toEqual(["A comment of someone else.", ""]);
});

test("a comment edit that cannot be sent keeps its text with the reason", async ({
  page,
  context,
}) => {
  await openedTask(page, "Rake", "Rake leaves");
  await chooseFrom(page, "Comment actions", "Edit…");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" today");
  await context.setOffline(true);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toContainText("You're offline.");
  await expect(commentEditor(page)).toHaveText("Rake leaves today");
  await context.setOffline(false);
  await expect(page.getByText("You're offline.")).toHaveCount(1);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(articles(page).last()).toContainText("Rake leaves today");
});

test("by keyboard alone the title is renamed from the command menu, a comment is edited, and the task is archived and restored", async ({
  page,
}) => {
  const { reader, task } = await openedTask(page, "Plant", "Plant beans");
  const { keyboard } = page;
  await keyboard.press("ControlOrMeta+K");
  await keyboard.type("Rename task");
  await keyboard.press("Enter");
  await expect(titleField(page)).toBeFocused();
  await keyboard.press("ControlOrMeta+A");
  await keyboard.type("Plant c beans");
  await keyboard.press("Enter");
  await expect
    .poll(async () => (await storedTask(reader, task)).title)
    .toBe("Plant c beans");

  await commentActions(page).focus();
  await keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Edit…" })).toBeFocused();
  await keyboard.press("Enter");
  await expect(commentEditor(page)).toBeFocused();
  await keyboard.press("ControlOrMeta+End");
  await keyboard.type(" now");
  await keyboard.press("ControlOrMeta+Enter");
  await expect(commentEditor(page)).toHaveCount(0);
  await expect(articles(page).last()).toContainText("Plant beans now");
  await expect(articles(page).last()).toBeFocused();

  await keyboard.press("ControlOrMeta+K");
  await keyboard.type("Archive task");
  await keyboard.press("Enter");
  const restore = page.getByRole("button", { name: "Restore", exact: true });
  await expect(restore).toBeVisible();
  await restore.focus();
  await keyboard.press("Enter");
  await expect(restore).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  expect((await storedTask(reader, task)).archivedAt).toBeNull();
});

test("Archive task takes the task out of lists, its page still opens and says that it is archived, and Restore brings it back", async ({
  page,
}) => {
  const { api, reader, task, params, project } = await openedTask(
    page,
    "Dig a pond",
  );
  const list = `/teams/${project.key}`;
  const row = page.getByRole("link", { name: task.identifier });
  const notice = page.getByText("This task is archived.");
  await page.goto(list);
  await row.click();
  await expect(notice).toHaveCount(0);
  await chooseFrom(page, "Task actions", "Archive task");
  await expect(notice).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(list);
  await expect(row).toHaveCount(0);

  await page.goto(`/tasks/${task.identifier}`);
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(notice).toHaveCount(0);
  const { data } = await reader.api.request(listTasksRoute, {
    query: { project: project.key },
  });
  expect(data.map(({ id }) => id)).toEqual([task.id]);

  await api.request(archiveTaskRoute, { params });
  await page.reload();
  await expect(notice).toBeVisible();
  await chooseFrom(page, "Task actions", "Restore task");
  await expect(notice).toHaveCount(0);
});
