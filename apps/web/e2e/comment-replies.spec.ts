import { randomBytes } from "node:crypto";
import {
  type CommentId,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  getTaskTimelineRoute,
  removeProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

const offline =
  "You're offline. Your comment may not have been sent. Your text is kept, and sending it again does not post it twice.";
const lost =
  "This task cannot be found, or you no longer have access to it. Your comment was not sent.";

const wide = [
  "x".repeat(200),
  `\`\`\`\n${"code ".repeat(60)}\n\`\`\``,
  `| ${"heading | ".repeat(12)}\n|${"---|".repeat(12)}\n| ${"cell | ".repeat(12)}`,
  `- [ ] Sow\n\n  \`\`\`\n  ${"seed ".repeat(60)}\n  \`\`\``,
].join("\n\n");

async function newDiscussion(writerName?: string) {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `R${suffix}`,
      name: `Replies ${suffix}`,
      visibility: "private",
    },
  });
  const reader = await newReader(api, team);
  const writer = await newReader(api, team, writerName);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Plan the garden ${suffix}` },
  });
  const say = (by: Reader, body: string, parentId: CommentId | null = null) =>
    by.api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body, parentId },
    });
  const first = await say(writer, "Where do the beans go?");
  const second = await say(writer, "Who waters in July?");
  return { api, team, reader, writer, task, say, first, second };
}

type Discussion = Awaited<ReturnType<typeof newDiscussion>>;

async function open(page: Page, { reader, task }: Discussion) {
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(threads(page).first()).toBeVisible();
}

async function posted({ reader, task }: Discussion, body: string) {
  const { data } = await reader.api.request(getTaskTimelineRoute, {
    params: { ref: task.identifier },
  });
  return data.flatMap((item) =>
    item.kind === "comment" && item.comment.body.endsWith(body)
      ? [item.comment]
      : [],
  );
}

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });

const threads = (page: Page) =>
  activity(page)
    .locator("> ol > li")
    .filter({ has: page.getByRole("article") });

const replies = (page: Page, thread = 0) =>
  threads(page).nth(thread).getByRole("listitem").getByRole("article");

const replyButton = (page: Page, thread = 0) =>
  threads(page)
    .nth(thread)
    .getByRole("button", { name: /^Reply to / });

const replyBox = (page: Page) =>
  page.getByRole("textbox", { name: /^Reply to / });

const send = (page: Page) =>
  page.getByRole("button", { name: "Reply", exact: true });

const commentBox = (page: Page) =>
  page.getByRole("textbox", { name: "Comment", exact: true });

test("replies stand under the comment they answer, oldest first, and a new reply joins them", async ({
  page,
}) => {
  const discussion = await newDiscussion();
  const { reader, writer, say, first } = discussion;
  const answer = await say(reader, "By the south wall.", first.id);
  await say(writer, "Which side of it?", answer.id);
  await open(page, discussion);

  await expect(threads(page)).toHaveCount(2);
  await expect(threads(page).nth(0)).toContainText("Where do the beans go?");
  await expect(threads(page).nth(1)).toContainText("Who waters in July?");
  await expect(replies(page)).toContainText([
    "By the south wall.",
    "Which side of it?",
  ]);
  await expect(replies(page, 1)).toHaveCount(0);

  await replyButton(page).click();
  const box = page.getByRole("textbox", {
    name: `Reply to ${writer.user.displayName}`,
    exact: true,
  });
  await expect(box).toBeFocused();
  await page.keyboard.type(`Ask @${writer.user.handle}`);
  await page.keyboard.press("Enter");
  await page.keyboard.type(" for the plan.");
  await expect(
    box.locator(`[data-mention="${writer.user.handle}"]`),
  ).toBeVisible();
  await send(page).click();
  await expect(replyBox(page)).toHaveCount(0);
  await expect(replies(page)).toContainText([
    "By the south wall.",
    "Which side of it?",
    "for the plan.",
  ]);
  const [sent] = await posted(discussion, "for the plan.");
  expect(sent?.parentId).toBe(first.id);
});

test("by keyboard alone a reply is opened, cancelled, opened again and sent, and focus returns to Reply", async ({
  page,
}) => {
  const discussion = await newDiscussion();
  await open(page, discussion);
  await page.getByRole("button", { name: /^(Subscribe|Unsubscribe)$/ }).focus();
  const isFocused = () =>
    replyButton(page).evaluate((button) => button === document.activeElement);
  for (let stops = 0; stops < 5 && !(await isFocused()); stops += 1)
    await page.keyboard.press("Tab");
  await expect(replyButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(replyBox(page)).toBeFocused();
  await page.keyboard.type("Not this one.");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(send(page)).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Space");
  await expect(replyBox(page)).toHaveCount(0);
  await expect(replyButton(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(replyBox(page)).toBeFocused();
  await expect(replyBox(page)).toHaveText("");
  await page.keyboard.type("Next to the shed.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(replyBox(page)).toHaveCount(0);
  await expect(replies(page)).toContainText(["Next to the shed."]);
  await expect(replyButton(page)).toBeFocused();
  expect(await posted(discussion, "Not this one.")).toEqual([]);
});

test.describe("at 390 px by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("an unsent reply comes back in its own thread and never in the comment field, until it is cancelled", async ({
    page,
  }) => {
    const discussion = await newDiscussion();
    await open(page, discussion);
    await replyButton(page, 1).tap();
    await expect(replyBox(page)).toBeFocused();
    await page.keyboard.type("I am here in July.");
    await expectNoHorizontalScroll(page);
    await page.goto("/my-tasks/assigned");
    await page.goto(`/tasks/${discussion.task.identifier}`);

    await expect(threads(page).nth(1).getByRole("textbox")).toHaveText(
      "I am here in July.",
    );
    await expect(replyBox(page)).toHaveCount(1);
    await expect(replyBox(page)).not.toBeFocused();
    await expect(commentBox(page)).toHaveText("");

    await page.getByRole("button", { name: "Cancel" }).tap();
    await expect(replyBox(page)).toHaveCount(0);
    await page.reload();
    await expect(replyButton(page, 1)).toBeVisible();
    await expect(replyBox(page)).toHaveCount(0);
  });
});

test("a reply whose answer was lost says so, keeps its text, and is posted once when sent again", async ({
  page,
  context,
}) => {
  const discussion = await newDiscussion();
  const text = "Behind the greenhouse.";
  await open(page, discussion);
  await replyButton(page).click();
  await page.keyboard.type(text);
  await page.route(
    `**/api/v1/tasks/${discussion.task.identifier}/comments`,
    async (route) => {
      const answer = await fetchFromItsOwnAddress(route, context);
      expect(answer.status()).toBe(201);
      await route.abort();
    },
    { times: 1 },
  );
  await send(page).click();
  await expect(page.getByRole("alert")).toHaveText(offline);
  await expect(replyBox(page)).toHaveText(text);
  await context.setOffline(true);
  await context.setOffline(false);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await send(page).click();
  await expect(replyBox(page)).toHaveCount(0);
  await expect(replies(page)).toContainText([text]);
  expect(await posted(discussion, text)).toHaveLength(1);
});

test("after removal from the team the not found page keeps the unsent reply", async ({
  page,
}) => {
  const discussion = await newDiscussion();
  const { api, team, reader } = discussion;
  await open(page, discussion);
  await replyButton(page).click();
  await page.keyboard.type("Written before access was removed.");
  await api.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: reader.user.id },
  });
  await send(page).click();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(lost);
  await expect(page.getByRole("textbox", { name: "Unsent reply" })).toHaveValue(
    "Written before access was removed.",
  );
});

test("a deleted first comment keeps its place and its replies, and a reply is edited and deleted like a comment", async ({
  page,
}) => {
  const discussion = await newDiscussion();
  const { reader, writer, say, first, second } = discussion;
  await say(reader, "By the wall.", first.id);
  await say(writer, "Thank you.", first.id);
  for (const { id } of [first, second])
    await writer.api.request(deleteCommentRoute, { params: { id } });
  await open(page, discussion);
  await expect(threads(page).nth(0).getByRole("article").first()).toContainText(
    "The comment was deleted.",
  );
  await expect(replies(page)).toContainText(["By the wall.", "Thank you."]);
  await expect(replyButton(page, 0)).toBeVisible();
  await expect(replyButton(page, 1)).toHaveCount(0);

  const own = replies(page).first();
  const actions = own.getByRole("button", { name: "Comment actions" });
  await actions.click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  await own.getByRole("textbox", { name: "Edit comment" }).fill("By the gate.");
  await own.getByRole("button", { name: "Save" }).click();
  await expect(own).toContainText("Edited");
  await expect(own).toContainText("By the gate.");
  await actions.click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(own).toContainText("The comment was deleted.");
  await expect(replies(page)).toHaveCount(2);
});

test("a link to a reply marks it in its thread, and a reply to a hand-off note stands alone and says that it is a reply", async ({
  page,
}) => {
  const discussion = await newDiscussion();
  const { api, reader, writer, task, say, first } = discussion;
  for (let line = 1; line <= 12; line += 1)
    await say(writer, `Row ${line} is sown.`, first.id);
  const linked = await say(writer, "The last row is sown.", first.id);
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { assigneeId: reader.user.id, handoffNote: "Please take over." },
  });
  const { data } = await api.request(getTaskTimelineRoute, {
    params: { ref: task.identifier },
  });
  const note = data.flatMap((item) =>
    item.kind === "change" && item.handoff ? [item.handoff] : [],
  )[0];
  if (!note) throw new Error("The hand-off has a note");
  const alone = await say(writer, "Thanks for taking over.", note.id);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}#comment-${linked.id}`);
  await expect(page.locator(`#comment-${linked.id}`)).toBeFocused();
  await expect(page.locator(`#comment-${linked.id}`)).toBeInViewport();
  await expect(replies(page).last()).toHaveId(`comment-${linked.id}`);
  await expect(replies(page).last()).not.toContainText(
    "Reply to an earlier entry",
  );

  await page.goto(`/tasks/${task.identifier}#comment-${alone.id}`);
  await expect(page.locator(`#comment-${alone.id}`)).toBeFocused();
  await expect(threads(page).last()).toContainText("Reply to an earlier entry");
  await expect(threads(page).last()).toContainText("Thanks for taking over.");
});

for (const place of ["comment", "reply", "description"] as const) {
  test(`wide content in a ${place} stays inside the page at 390 px, and code and tables scroll by keyboard`, async ({
    page,
  }) => {
    const discussion = await newDiscussion(
      place === "description" ? undefined : "W".repeat(60),
    );
    const { api, writer, task, say, first } = discussion;
    if (place === "description")
      await api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        body: { description: wide },
      });
    else await say(writer, wide, place === "reply" ? first.id : null);
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, discussion);
    const table = page.getByRole("table");
    await expect(table).toBeVisible();
    await replyButton(page).click();
    await expect(replyBox(page)).toBeFocused();
    await expectNoHorizontalScroll(page);
    if (place === "description") return;
    for (const area of [page.locator("pre").first(), table]) {
      await area.focus();
      await expect(area).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(() => area.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
    }
  });
}
