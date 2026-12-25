import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  removeProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const lost =
  "This task cannot be found, or you no longer have access to it. Your comment was not sent.";

async function commentOnAPrivateTask(page: Page, text: string) {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `U${suffix}`,
      name: `Unsent ${suffix}`,
      visibility: "private",
    },
  });
  const reader = await newReader(api, team);
  const title = `Unsent task ${suffix}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await commentBox(page).click();
  await page.keyboard.type(text);
  return { api, team, reader, task, title, suffix };
}

const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const sendButton = (page: Page) =>
  page.getByRole("button", { name: "Comment", exact: true });

test("a comment sent without a connection is reported as not sent until the connection is back", async ({
  page,
  context,
}) => {
  const text = "Written on a train.";
  await commentOnAPrivateTask(page, text);
  const notSent = page
    .getByRole("alert")
    .filter({ hasText: "your comment was not sent" });

  await context.setOffline(true);
  await sendButton(page).click();
  await expect(notSent).toHaveText(
    "You're offline, so your comment was not sent. Your text is kept.",
  );
  await expect(commentBox(page)).toHaveText(text);

  await context.setOffline(false);
  await expect(notSent).toHaveCount(0);
  await expect(commentBox(page)).toHaveText(text);
  await sendButton(page).click();
  await expect(commentBox(page)).toHaveText("");
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    text,
  );
});

test("a send to a task that has moved out of reach says so and keeps the text", async ({
  page,
}) => {
  const text = "Written before the task moved.";
  const { api, task, suffix } = await commentOnAPrivateTask(page, text);
  const other = await api.request(createProjectRoute, {
    body: { key: `M${suffix}`, name: `Moved ${suffix}`, visibility: "private" },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { projectId: other.id },
  });

  await sendButton(page).click();
  await expect(page.getByRole("alert")).toHaveText(lost);
  await expect(commentBox(page)).toHaveText(text);
});

test("after removal from the team the not found page keeps the unsent text to copy at 390 px", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  const text = "Written before access was removed.";
  const { api, team, reader, title } = await commentOnAPrivateTask(page, text);
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });

  await sendButton(page).click();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(lost);
  const kept = page.getByRole("textbox", { name: "Unsent comment" });
  await expect(kept).toHaveValue(text);
  await expect(kept).not.toBeEditable();
  await expect(page.locator("body")).not.toContainText(title);
  await expectNoHorizontalScroll(page);
  await page.getByRole("button", { name: "Copy unsent comment" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
});
