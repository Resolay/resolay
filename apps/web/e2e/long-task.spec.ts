import {
  type CommentId,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  listNotificationsRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
const card = (page: Page, id: CommentId) => page.locator(`#comment-${id}`);

function at(list: readonly CommentId[], index: number): CommentId {
  const id = list[index];
  if (!id) throw new Error(`Missing comment at index ${index}`);
  return id;
}

async function seedLongTask(count: number) {
  const { api } = await workspace();
  const suffix = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `L${suffix.toUpperCase()}`, name: "Long Thread Team" },
  });
  const reader = await newReader(api, team, "Thread Reader");
  const writer = await newReader(api, team, "Thread Writer");
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Long activity ${suffix}` },
  });
  const params = { ref: task.identifier };
  const comments: CommentId[] = [];
  for (let i = 1; i <= count; i++) {
    const author = i % 2 === 0 ? reader.api : writer.api;
    const created = await author.request(createCommentRoute, {
      params,
      body: { body: `Entry ${i} unique-token-${i}` },
    });
    comments.push(created.id);
  }
  return { api, suffix, team, reader, writer, task, params, comments };
}

test("folds activity above 40 entries, avoids per-entry draft reads, and keeps reading place and focus when expanded", async ({
  page,
}) => {
  const { reader, writer, params, comments } = await seedLongTask(39);
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);

  await page.goto(`/tasks/${params.ref}`);
  await expect(activity(page).locator("article")).toHaveCount(39);
  await expect(
    activity(page).getByRole("button", { name: /Show \d+ earlier/ }),
  ).toHaveCount(0);

  for (let i = 40; i <= 45; i++) {
    const created = await writer.api.request(createCommentRoute, {
      params,
      body: { body: `Entry ${i} unique-token-${i}` },
    });
    comments.push(created.id);
  }

  await page.addInitScript(() => {
    const win = window as unknown as { __draftReads?: number };
    win.__draftReads = 0;
    const orig = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      if (this === sessionStorage && key === "resolay-comment-drafts") {
        win.__draftReads = (win.__draftReads ?? 0) + 1;
      }
      return orig.call(this, key);
    };
  });

  await page.goto(`/tasks/${params.ref}`);
  const toggle = activity(page).getByRole("button", {
    name: "Show 13 earlier entries",
  });
  await expect(toggle).toBeVisible();
  await expect(activity(page).locator("article")).toHaveCount(32);
  await expect(card(page, at(comments, 0))).toBeVisible();
  await expect(card(page, at(comments, 1))).toBeVisible();
  await expect(card(page, at(comments, 2))).toHaveCount(0);
  await expect(card(page, at(comments, 14))).toHaveCount(0);
  await expect(card(page, at(comments, 15))).toBeVisible();
  await expect(card(page, at(comments, 44))).toBeVisible();

  await toggle.scrollIntoViewIfNeeded();
  const beforeTop = await toggle.evaluate(
    (el) => el.getBoundingClientRect().top,
  );
  await page.evaluate(() => {
    (window as unknown as { __draftReads: number }).__draftReads = 0;
  });
  await toggle.click();

  await expect(toggle).toHaveCount(0);
  await expect(activity(page).locator("article")).toHaveCount(45);
  const draftReadsOnExpand = await page.evaluate(
    () => (window as unknown as { __draftReads: number }).__draftReads,
  );
  expect(draftReadsOnExpand).toBeLessThanOrEqual(3);
  const firstRevealed = card(page, at(comments, 2));
  await expect(firstRevealed).toBeVisible();

  const after = await firstRevealed.evaluate((el) => {
    const li = el.closest("li");
    return {
      top: li?.getBoundingClientRect().top ?? 0,
      focused:
        document.activeElement === li ||
        Boolean(li?.contains(document.activeElement)),
    };
  });
  expect(after.focused).toBe(true);
  expect(Math.abs(after.top - beforeTop)).toBeLessThan(8);
});

test("deep links, resolved threads, Find in comments, unsent drafts, and unread mentions open folded entries", async ({
  page,
}) => {
  const { api, suffix, team, reader, writer, task, params, comments } =
    await seedLongTask(45);
  const foldedRoot = at(comments, 8);
  const foldedReply = await writer.api.request(createCommentRoute, {
    params,
    body: { body: "Resolved hidden reply marker-alpha", parentId: foldedRoot },
  });
  await writer.api.request(resolveCommentRoute, {
    params: { id: foldedRoot },
  });

  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);

  await page.goto(`/tasks/${params.ref}#comment-${foldedReply.id}`);
  await expect(card(page, foldedReply.id)).toBeVisible();
  await expect(card(page, foldedReply.id)).toBeFocused();

  await page.goto(`/tasks/${params.ref}`);
  await expect(
    activity(page).getByRole("button", { name: "Show 13 earlier entries" }),
  ).toBeVisible();
  await activity(page)
    .getByRole("button", { name: "Find in comments" })
    .click();
  await activity(page)
    .getByRole("textbox", { name: "Search comments" })
    .fill("unique-token-12");
  await activity(page)
    .getByRole("button", { name: /unique-token-12/ })
    .click();
  await expect(card(page, at(comments, 11))).toBeVisible();
  await expect(card(page, at(comments, 11))).toBeFocused();

  await page.evaluate(
    ({ userId, taskId, commentId }) => {
      sessionStorage.setItem(
        "resolay-comment-drafts",
        JSON.stringify({
          userId,
          drafts: { [`${taskId}/${commentId}`]: "Kept folded reply draft" },
        }),
      );
    },
    { userId: reader.user.id, taskId: task.id, commentId: at(comments, 10) },
  );
  await page.goto(`/tasks/${params.ref}`);
  await expect(card(page, at(comments, 10))).toBeVisible();
  await expect(activity(page)).toContainText("Kept folded reply draft");
  await page.evaluate(() =>
    sessionStorage.removeItem("resolay-comment-drafts"),
  );

  const agent = await api.request(createAgentRoute, {
    body: { handle: `bot-${suffix}`, displayName: "Helper Bot" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  await api.request(updateTaskRoute, {
    params,
    body: { assigneeId: reader.user.id, delegateId: agent.id },
  });
  const bot = await agentApi(agent);
  const mention = await bot.request(createCommentRoute, {
    params,
    body: {
      body: `Question for @${reader.user.handle} on folded thread`,
      parentId: at(comments, 7),
    },
  });

  await page.goto(`/tasks/${params.ref}`);
  await expect(card(page, mention.id)).toBeVisible();
  await page
    .getByRole("region", { name: "Mention from an agent" })
    .getByRole("button", { name: "Reply" })
    .click();
  await expect(
    card(page, at(comments, 7)).locator("..").getByRole("textbox"),
  ).toBeFocused();
});

test("new entries arrive while open, unread notifications clear, and printing shows all entries", async ({
  page,
}) => {
  const { reader, writer, params } = await seedLongTask(45);
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);

  await page.goto(`/tasks/${params.ref}`);
  await expect(
    activity(page).getByRole("button", { name: "Show 13 earlier entries" }),
  ).toBeVisible();

  await expect
    .poll(async () => {
      const { data } = await reader.api.request(listNotificationsRoute, {
        query: { unreadOnly: "true" },
      });
      return data.filter((n) => n.task.identifier === params.ref).length;
    })
    .toBe(0);

  await writer.api.request(createCommentRoute, {
    params,
    body: { body: "Brand new arrival while folded" },
  });
  await page
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Reader follow-up");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(activity(page)).toContainText("Brand new arrival while folded");
  await expect(activity(page)).toContainText("Reader follow-up");

  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await expect(
    activity(page).getByRole("button", { name: /Show \d+ earlier/ }),
  ).toHaveCount(0);
  await expect(activity(page).locator("article")).toHaveCount(47);
});

test("saving an edit on a folded comment opened by its link keeps it visible", async ({
  page,
}) => {
  const { reader, params, comments } = await seedLongTask(45);
  const hiddenOwn = at(comments, 5);
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);

  await page.goto(`/tasks/${params.ref}#comment-${hiddenOwn}`);
  const target = card(page, hiddenOwn);
  await expect(target).toBeVisible();
  await target.getByRole("button", { name: "Comment actions" }).click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  const editor = target.getByRole("textbox", { name: "Edit comment" });
  await editor.fill("Edited hidden comment");
  await target.getByRole("button", { name: "Save" }).click();
  await expect(target).toContainText("Edited hidden comment");

  await page.evaluate(() => {
    location.hash = "";
  });
  await expect(target).toBeVisible();
  await expect(
    activity(page).getByRole("button", { name: /Show \d+ earlier/ }),
  ).toHaveCount(0);
});

test("ten new comments arriving keep the first visible tail entry on the page", async ({
  page,
}) => {
  const { reader, writer, params, comments } = await seedLongTask(45);
  const firstTail = at(comments, 15);
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);

  await page.goto(`/tasks/${params.ref}`);
  await expect(
    activity(page).getByRole("button", { name: "Show 13 earlier entries" }),
  ).toBeVisible();
  await expect(card(page, firstTail)).toBeVisible();

  for (let i = 1; i <= 10; i++) {
    await writer.api.request(createCommentRoute, {
      params,
      body: { body: `Fresh arrival ${i}` },
    });
  }
  await page
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Trigger timeline update");
  await page.getByRole("button", { name: "Comment", exact: true }).click();

  await expect(activity(page)).toContainText("Fresh arrival 10");
  await expect(card(page, firstTail)).toBeVisible();
  await expect(
    activity(page).getByRole("button", { name: "Show 13 earlier entries" }),
  ).toBeVisible();
});
