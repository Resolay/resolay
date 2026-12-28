import {
  createProjectRoute,
  createTaskRoute,
  getTaskTimelineRoute,
  removeProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const lost =
  "This task cannot be found, or you no longer have access to it. Your text was not sent.";

async function commentOnAPrivateTask(page: Page, text: string) {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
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
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await commentBox(page).click();
  await page.keyboard.type(text);
  return { api, team, reader, task, title, suffix };
}

const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

const sendButton = (page: Page) =>
  page.getByRole("button", { name: "Comment", exact: true });

const waiting = (page: Page) =>
  page.getByRole("region", { name: "Unsent comment" });

async function postedComments(
  { reader, task }: Awaited<ReturnType<typeof commentOnAPrivateTask>>,
  body: string,
) {
  const { data } = await reader.api.request(getTaskTimelineRoute, {
    params: { ref: task.identifier },
  });
  return data.filter(
    (item) => item.kind === "comment" && item.comment.body === body,
  ).length;
}

test("a comment sent without a connection stands above the empty box until it is sent with the connection back", async ({
  page,
  context,
}) => {
  const text = "Written on a train.";
  const opened = await commentOnAPrivateTask(page, text);

  await setWorkerOffline(context, true);
  await sendButton(page).click();
  await expect(waiting(page)).toContainText(text);
  await expect(waiting(page)).toContainText(
    "Not sent yet. It is sent when you are back online.",
  );
  await expect(commentBox(page)).toHaveText("");
  expect(await postedComments(opened, text)).toBe(0);

  await setWorkerOffline(context, false);
  await expect(waiting(page)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    text,
  );
  expect(await postedComments(opened, text)).toBe(1);
});

test("a comment whose answer was lost is posted once, and the same text written again is a new comment", async ({
  page,
  context,
}) => {
  const text = "Saved before the answer was lost.";
  const opened = await commentOnAPrivateTask(page, text);
  const keys: (string | undefined)[] = [];
  const retry = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/tasks/${opened.task.identifier}/comments`,
    async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      const answer = await fetchFromItsOwnAddress(route, context);
      expect(answer.status()).toBe(201);
      if (keys.length === 1) await route.abort();
      else {
        await retry.promise;
        await route.fulfill({ response: answer });
      }
    },
  );
  await sendButton(page).click();
  await expect(waiting(page)).toContainText(
    "It’s unclear whether this comment arrived. We’ll check when you’re back online.",
  );
  retry.resolve();
  await expect.poll(() => keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
  await expect(waiting(page)).toHaveCount(0);
  await expect(commentBox(page)).toHaveText("");
  expect(await postedComments(opened, text)).toBe(1);

  await commentBox(page).click();
  await page.keyboard.type(text);
  await sendButton(page).click();
  await expect.poll(() => postedComments(opened, text)).toBe(2);
  expect(keys[2]).not.toBe(keys[0]);
});

test("a letter typed and removed while a comment is sent does not bring the comment back", async ({
  page,
}) => {
  const text = "Sent while still typing.";
  const { task } = await commentOnAPrivateTask(page, text);
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/tasks/${task.identifier}/comments`,
    async (route) => {
      arrived.resolve();
      await held.promise;
      await route.fallback();
    },
  );
  await sendButton(page).click();
  await arrived.promise;
  await commentBox(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  await expect(commentBox(page)).toHaveText(text);
  held.resolve();
  await expect(commentBox(page)).toHaveText("");
  await page.reload();
  await expect(page.getByRole("region", { name: "Activity" })).toContainText(
    text,
  );
  await expect(commentBox(page)).toHaveText("");
});

test("a send to a task that has moved out of reach says so and keeps the text", async ({
  page,
}) => {
  await stopFollowingChanges(page);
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
  await stopFollowingChanges(page);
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
