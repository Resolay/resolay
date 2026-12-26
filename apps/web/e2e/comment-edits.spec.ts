import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskTimelineRoute,
  removeProjectMemberRoute,
  updateCommentRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const monday = "Ship one box on Monday.";
const friday = "Ship one box on Friday.";
const two = "Ship two boxes on Monday.";
const changed = "The comment changed while you were editing.";

async function ownComment(page: Page, inThread = false) {
  const { api } = await workspace();
  const key = `Q${randomBytes(3).toString("hex").toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Edits ${key}`, visibility: "private" },
  });
  const reader = await newReader(api, team);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Pack the order ${key}` },
  });
  const params = { ref: task.identifier };
  const question = await api.request(createCommentRoute, {
    params,
    body: { body: "When does it ship?" },
  });
  const { id } = await reader.api.request(createCommentRoute, {
    params,
    body: { body: monday, parentId: inThread ? question.id : null },
  });
  const path = `/tasks/${task.identifier}`;
  const save = (body: string) =>
    reader.api.request(updateCommentRoute, { params: { id }, body: { body } });
  const stored = async () => {
    const { data } = await reader.api.request(getTaskTimelineRoute, { params });
    return data.flatMap((item) =>
      item.kind === "comment" && item.comment.id === id
        ? [item.comment.body]
        : [],
    )[0];
  };
  await page.clock.install();
  await signIn(page, reader.credentials);
  await page.goto(path);
  return { api, team, reader, id, path, save, stored };
}

const nextQuestion = (page: Page) => page.clock.fastForward(5_000);

const editor = (page: Page) =>
  page.getByRole("textbox", { name: "Edit comment" });

const own = (page: Page) =>
  page.getByRole("article").filter({ has: editor(page) });

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });

async function startEdit(page: Page) {
  await button(page, "Comment actions").click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  await expect(editor(page)).toBeFocused();
}

async function visitMyTasks(page: Page) {
  if ((page.viewportSize()?.width ?? 0) < 768)
    await button(page, "Open navigation").click();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await expect(page.getByRole("heading", { name: "My tasks" })).toBeVisible();
}

for (const { choice, result } of [
  { choice: "Keep my version", result: two },
  { choice: "Use the newer version", result: friday },
]) {
  test(`an edit in one tab does not replace a correction saved in another: ${choice}`, async ({
    page,
    context,
  }) => {
    const { path, stored } = await ownComment(page);
    const other = await context.newPage();
    await other.goto(path);
    await startEdit(page);
    await editor(page).fill(two);
    await startEdit(other);
    await editor(other).fill(friday);
    await button(other, "Save").click();
    await expect(editor(other)).toHaveCount(0);
    await nextQuestion(page);

    await expect(own(page).getByRole("alert")).toContainText(changed);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await expect(editor(page)).toHaveText(two);
    await expect(button(page, "Save")).toBeDisabled();
    expect(await stored()).toBe(friday);

    await button(page, choice).click();
    if (choice === "Use the newer version") {
      await expect(editor(page)).toHaveText(friday);
      await expect(editor(page)).toBeFocused();
      await button(page, "Save").click();
    }
    await expect(editor(page)).toHaveCount(0);
    await expect(activity(page)).toContainText(result);
    expect(await stored()).toBe(result);
  });
}

test("a save that is refused before the page has read the newer text keeps the person's text and shows the newer one", async ({
  page,
}) => {
  const { save, stored } = await ownComment(page);
  await startEdit(page);
  await editor(page).fill(two);
  const reads = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks/*/timeline*", async (route) => {
    await reads.promise;
    await route.fallback();
  });
  await save(friday);
  const answer = page.waitForResponse(
    (response) => response.request().method() === "PATCH",
  );
  await button(page, "Save").click();
  expect((await answer).status()).toBe(412);
  await expect(editor(page)).toHaveText(two);
  reads.resolve();
  await expect(own(page).getByRole("alert")).toContainText(friday);
  await expect(editor(page)).toHaveText(two);
  expect(await stored()).toBe(friday);
  await button(page, "Keep my version").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(two);
});

test("an open editor without typed text shows a newer text, and saving then keeps it", async ({
  page,
}) => {
  const { save, stored } = await ownComment(page);
  await startEdit(page);
  await save(friday);
  await nextQuestion(page);
  await expect(editor(page)).toHaveText(friday);
  await expect(own(page).getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" Before noon.");
  await button(page, "Save").click();
  await expect(editor(page)).toHaveCount(0);
  expect(await stored()).toBe(`${friday} Before noon.`);
});

for (const { place, inThread, width, height } of [
  { place: "a comment", inThread: false, width: 1440, height: 900 },
  { place: "a reply at 390 px", inThread: true, width: 390, height: 844 },
]) {
  test(`an unfinished edit of ${place} is there again after another page and a reload, until Cancel or Save`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const { save, stored } = await ownComment(page, inThread);
    await startEdit(page);
    await editor(page).fill(two);
    await visitMyTasks(page);
    await page.goBack();
    await expect(editor(page)).toHaveText(two);
    await expect(editor(page)).not.toBeFocused();
    await expect(
      page.getByRole("textbox", { name: "Comment", exact: true }),
    ).toHaveText("");
    await expect(page.getByRole("textbox", { name: /^Reply to/ })).toHaveCount(
      0,
    );

    await visitMyTasks(page);
    await save(friday);
    await page.goBack();
    await expect(editor(page)).toHaveText(two);
    await nextQuestion(page);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await page.reload();
    await expect(editor(page)).toHaveText(two);
    await expect(own(page).getByRole("alert")).toContainText(friday);
    await expectNoHorizontalScroll(page);

    await button(page, "Cancel").click();
    await expect(editor(page)).toHaveCount(0);
    await expect(page.getByRole("article").last()).toBeFocused();
    await page.reload();
    await expect(activity(page)).toContainText(friday);
    await expect(editor(page)).toHaveCount(0);

    await startEdit(page);
    await editor(page).fill(two);
    await page.reload();
    await expect(editor(page)).toHaveText(two);
    await button(page, "Save").click();
    await expect(editor(page)).toHaveCount(0);
    expect(await stored()).toBe(two);
    await page.reload();
    await expect(activity(page)).toContainText(two);
    await expect(editor(page)).toHaveCount(0);
  });
}

test("an unfinished edit stays for the same person and goes away when someone else signs in", async ({
  page,
}) => {
  const { api, team, reader, path } = await ownComment(page);
  const someone = await newReader(api, team);
  const signInHere = async ({ email, password }: typeof reader.credentials) => {
    await page.context().clearCookies();
    await page.reload();
    await expect(page).toHaveURL(/\/sign-in/);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await button(page, "Sign in").click();
    await expect(page).toHaveURL(path);
    await expect(activity(page)).toContainText("When does it ship?");
  };
  await startEdit(page);
  await editor(page).fill(two);
  await signInHere(reader.credentials);
  await expect(editor(page)).toHaveText(two);
  await signInHere(someone.credentials);
  await expect(editor(page)).toHaveCount(0);
  await signInHere(reader.credentials);
  await expect(editor(page)).toHaveCount(0);
});

test("after removal from the team the not found page keeps the unfinished edit", async ({
  page,
}) => {
  const { api, team, reader } = await ownComment(page);
  await startEdit(page);
  await editor(page).fill(two);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  await button(page, "Save").click();
  await expect(page.getByRole("textbox", { name: "Unsent edit" })).toHaveValue(
    two,
  );
});
