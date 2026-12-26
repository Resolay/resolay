import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  type CommentId,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi } from "./api.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

const offlineMessage = "You're offline. Showing saved data.";
const wcagAa = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const capturesFolder = join(homedir(), ".cache", "captures", "resolve-thread");

async function axeViolations(page: Page): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page })
    .setLegacyMode()
    .withTags(wcagAa)
    .options({ resultTypes: ["violations"] })
    .analyze();
  return violations.flatMap((violation) =>
    violation.nodes.map(
      (node) =>
        `${violation.id} at ${node.target.join(" ")}: ${(node.failureSummary ?? violation.help).replace(/\s+/g, " ")}`,
    ),
  );
}

async function setUpDiscussion(names?: {
  teamName?: string;
  taskTitle?: string;
  readerName?: string;
  writerName?: string;
}) {
  const { api } = await workspace();
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `T${suffix}`,
      name: names?.teamName ?? `Threads ${suffix}`,
      visibility: "private",
    },
  });
  const reader = await newReader(api, team, names?.readerName ?? "Priya Nair");
  const writer = await newReader(api, team, names?.writerName ?? "Morgan Hale");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: names?.taskTitle ?? `Plan the irrigation ${suffix}`,
    },
  });
  const say = (by: Reader, body: string, parentId: CommentId | null = null) =>
    by.api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body, parentId },
    });
  return { api, team, reader, writer, task, say };
}

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });

const timelineRows = (page: Page) => activity(page).locator("> ol > li");

const threadRows = (page: Page) =>
  timelineRows(page).filter({
    has: page.locator("article, button[aria-expanded]"),
  });

const resolvedLine = (scope: Page | Locator, text?: string | RegExp) =>
  scope
    .getByRole("button", { name: /Resolved by / })
    .filter(text ? { hasText: text } : undefined);

test("ordinary root threads offer Resolve thread in the first comment menu and at the end, and replies, hand-offs, progress updates, and deleted first comments do not", async ({
  page,
}) => {
  const { api, team, reader, writer, task, say } = await setUpDiscussion();
  const othersRoot = await say(writer, "Where should the drip line cross?");
  await say(writer, "Near the gate.", othersRoot.id);
  await say(reader, "Beside the stone.", othersRoot.id);
  const ownRoot = await say(reader, "Which timer controls zone two?");
  const deletedRoot = await say(writer, "Old manifold question.");
  await say(reader, "Still keeping the brass fitting.", deletedRoot.id);
  await writer.api.request(deleteCommentRoute, {
    params: { id: deletedRoot.id },
  });
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: {
      assigneeId: reader.user.id,
      handoffNote: "Check valve pressure first.",
    },
  });
  const suffix = randomBytes(3).toString("hex");
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `runner-${suffix}`,
      displayName: `Runner ${suffix}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const asAgent = await agentApi({
    clientId: agent.clientId,
    clientSecret: agent.clientSecret,
  });
  await asAgent.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Checked main line.", type: "agent_progress" },
  });

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const firstThread = timelineRows(page).filter({
    hasText: "Where should the drip line cross?",
  });
  await expect(
    firstThread.getByRole("button", { name: "Resolve thread", exact: true }),
  ).toBeVisible();
  const othersFirstCard = firstThread.getByRole("article").first();
  await othersFirstCard
    .getByRole("button", { name: "Comment actions" })
    .click();
  await expect(page.getByRole("menuitem")).toHaveText(["Resolve thread"]);
  await page.keyboard.press("Escape");

  const othersReplyCard = firstThread.getByRole("article").nth(1);
  await expect(
    othersReplyCard.getByRole("button", { name: "Comment actions" }),
  ).toHaveCount(0);

  const ownReplyCard = firstThread.getByRole("article").nth(2);
  await ownReplyCard.getByRole("button", { name: "Comment actions" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Edit…", "Delete…"]);
  await page.keyboard.press("Escape");

  const secondThread = timelineRows(page).filter({
    hasText: ownRoot.body,
  });
  await expect(
    secondThread.getByRole("button", { name: "Resolve thread", exact: true }),
  ).toBeVisible();
  await secondThread
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" })
    .click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Edit…",
    "Delete…",
    "Resolve thread",
  ]);
  await page.keyboard.press("Escape");

  const deletedThread = timelineRows(page).filter({
    hasText: "Still keeping the brass fitting.",
  });
  await expect(deletedThread.getByRole("article").first()).toContainText(
    "The comment was deleted.",
  );
  await expect(
    deletedThread
      .getByRole("article")
      .first()
      .getByRole("button", { name: "Comment actions" }),
  ).toHaveCount(0);
  await expect(
    deletedThread.getByRole("button", { name: /^Reply to / }),
  ).toBeVisible();
  await expect(
    deletedThread.getByRole("button", { name: "Resolve thread" }),
  ).toHaveCount(0);

  const handoffRow = timelineRows(page).filter({
    hasText: "Check valve pressure first.",
  });
  await expect(handoffRow).toBeVisible();
  await expect(
    handoffRow.getByRole("button", { name: /Resolve thread|Comment actions/ }),
  ).toHaveCount(0);

  const progressRow = timelineRows(page).filter({
    hasText: "posted a progress update",
  });
  await progressRow.locator("summary").click();
  await expect(progressRow).toContainText("Checked main line.");
  await expect(
    progressRow.getByRole("button", { name: /Resolve thread|Comment actions/ }),
  ).toHaveCount(0);
});

test("resolving collapses a thread to one line with focus kept on the line, opens by click and by keyboard, leaves a replied thread resolved, and reopens", async ({
  page,
}) => {
  const { reader, writer, task, say } = await setUpDiscussion();
  const root = await say(
    writer,
    "Where should the drip line cross the gravel path?",
  );
  await say(reader, "Run it inside a sleeve.", root.id);
  await say(writer, "Half-inch conduit works.", root.id);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const row = threadRows(page).first();
  const endResolve = row.getByRole("button", {
    name: "Resolve thread",
    exact: true,
  });
  await endResolve.focus();
  await page.keyboard.press("Enter");

  const line = resolvedLine(row);
  await expect(line).toBeVisible();
  await expect(line).toBeFocused();
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await expect(line).toContainText("Morgan Hale");
  await expect(line).toContainText(
    "Where should the drip line cross the gravel path?",
  );
  await expect(line).toContainText("2 replies");
  await expect(line).toContainText("Resolved by Priya Nair");
  await expect(row.getByRole("article")).toHaveCount(0);

  await page.keyboard.press("Enter");
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await expect(line).toBeFocused();
  await expect(row.getByRole("article")).toHaveCount(3);

  await page.keyboard.press("Space");
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await expect(line).toBeFocused();
  await expect(row.getByRole("article")).toHaveCount(0);

  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await row.getByRole("button", { name: "Reply to Morgan Hale" }).click();
  const replyField = row.getByRole("textbox", {
    name: "Reply to Morgan Hale (resolved thread)",
    exact: true,
  });
  await expect(replyField).toBeFocused();
  await expect(row).toContainText("This thread is resolved.");
  await page.keyboard.type("Shutoff valve is under the cedar box.");
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  await expect(replyField).toHaveCount(0);
  await expect(line).toContainText("3 replies");
  await expect(line).toContainText("Resolved by Priya Nair");

  const { data: afterReply } = await reader.api.request(getTaskTimelineRoute, {
    params: { ref: task.identifier },
  });
  const storedAfterReply = afterReply.find(
    (item) => item.kind === "comment" && item.comment.id === root.id,
  );
  expect(
    storedAfterReply?.kind === "comment"
      ? storedAfterReply.comment.resolvedById
      : null,
  ).toBe(reader.user.id);

  const endReopen = row.getByRole("button", {
    name: "Reopen thread",
    exact: true,
  });
  await endReopen.focus();
  await page.keyboard.press("Enter");
  await expect(line).toHaveCount(0);
  await expect(endResolve).toBeFocused();

  const firstActions = row
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" });
  await firstActions.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menuitem", { name: "Resolve thread" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(line).toBeVisible();
  await expect(line).toBeFocused();
  await expect(line).toHaveAttribute("aria-expanded", "false");

  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  const expandedActions = row
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" });
  await expandedActions.click();
  await page.getByRole("menuitem", { name: "Reopen thread" }).click();
  await expect(line).toHaveCount(0);
  await expect(
    row
      .getByRole("article")
      .first()
      .getByRole("button", { name: "Comment actions" }),
  ).toBeFocused();
});

test("a direct link and an unread Inbox mention inside a resolved thread open the thread and focus the comment", async ({
  page,
}) => {
  const { reader, writer, task, say } = await setUpDiscussion();
  const firstRoot = await say(writer, "Which beds need drip emitters?");
  const directReply = await say(
    writer,
    "Beds three and four along the fence.",
    firstRoot.id,
  );
  await writer.api.request(resolveCommentRoute, {
    params: { id: firstRoot.id },
  });

  const secondRoot = await say(writer, "Can someone verify the backflow test?");
  const mentionReply = await say(
    writer,
    `Please check the gauge @${reader.user.handle} before noon.`,
    secondRoot.id,
  );
  await writer.api.request(resolveCommentRoute, {
    params: { id: secondRoot.id },
  });

  await expect
    .poll(async () => {
      const items = await reader.api.requestAll(listNotificationsRoute, {
        query: { unreadOnly: "true", limit: 50 },
      });
      return items.find((item) => item.task.id === task.id)
        ?.unreadMentionCommentId;
    })
    .toBe(mentionReply.id);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}#comment-${directReply.id}`);

  const firstRow = threadRows(page).nth(0);
  const secondRow = threadRows(page).nth(1);
  await expect(resolvedLine(firstRow)).toHaveAttribute("aria-expanded", "true");
  await expect(resolvedLine(secondRow)).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  const directTarget = page.locator(`#comment-${directReply.id}`);
  await expect(directTarget).toBeVisible();
  await expect(directTarget).toBeInViewport();
  await expect(directTarget).toBeFocused();

  await page.goto("/inbox");
  const inboxItem = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: new RegExp(task.title) });
  await expect(inboxItem).toContainText("Unread");
  await inboxItem.click();

  await expect(page).toHaveURL(
    new RegExp(`/tasks/${task.identifier}#comment-${mentionReply.id}$`),
  );
  await expect(resolvedLine(threadRows(page).nth(1))).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  const mentionTarget = page.locator(`#comment-${mentionReply.id}`);
  await expect(mentionTarget).toBeVisible();
  await expect(mentionTarget).toBeInViewport();
  await expect(mentionTarget).toBeFocused();
});

test("resolved threads stay on one line with no horizontal scroll or WCAG violation in light mode and at 390 px, and save captures", async ({
  page,
}) => {
  const { api, team, reader, writer, task, say } = await setUpDiscussion({
    teamName: "Harbor",
    taskTitle: "Garden irrigation schedule",
    readerName: "Priya Nair",
    writerName: "Morgan Hale",
  });
  const third = await newReader(api, team, "Rowan Cho");

  const collapsedRoot = await say(
    writer,
    "Where should the drip line cross the gravel path before reaching the raised beds?",
  );
  await say(
    reader,
    "Run it through a PVC sleeve under the edging.",
    collapsedRoot.id,
  );
  await say(third, "Sleeves are stacked in the tool shed.", collapsedRoot.id);
  await reader.api.request(resolveCommentRoute, {
    params: { id: collapsedRoot.id },
  });

  const expandedRoot = await say(
    third,
    "Should morning watering start at five or six in August?",
  );
  await say(
    writer,
    "Five keeps evaporation low before sunrise.",
    expandedRoot.id,
  );
  await writer.api.request(resolveCommentRoute, {
    params: { id: expandedRoot.id },
  });

  await say(reader, "Log pressure readings after the Friday flush.");

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const firstSummary = resolvedLine(threadRows(page).nth(0));
  const secondSummary = resolvedLine(threadRows(page).nth(1));
  await expect(firstSummary).toHaveAttribute("aria-expanded", "false");
  await secondSummary.click();
  await expect(secondSummary).toHaveAttribute("aria-expanded", "true");
  await threadRows(page)
    .nth(1)
    .getByRole("button", { name: "Reply to Rowan Cho" })
    .click();
  await expect(
    threadRows(page).nth(1).getByText("This thread is resolved."),
  ).toBeVisible();

  await expectNoHorizontalScroll(page);
  expect(await axeViolations(page)).toEqual([]);

  mkdirSync(capturesFolder, { recursive: true });
  writeFileSync(
    join(capturesFolder, "thread-resolution-light.png"),
    await page.screenshot({ animations: "disabled", caret: "hide" }),
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalScroll(page);
  const lineMetrics = await firstSummary.evaluate((button) => {
    const box = button.getBoundingClientRect();
    const spans = [...button.querySelectorAll("span")].map((span) => {
      const rect = span.getBoundingClientRect();
      return {
        center: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
      };
    });
    const centers = spans.map((span) => span.center);
    return {
      buttonHeight: box.height,
      spanCount: spans.length,
      minWidth: Math.min(...spans.map((span) => span.width)),
      centerSpread: Math.max(...centers) - Math.min(...centers),
    };
  });
  expect(lineMetrics.spanCount).toBe(4);
  expect(lineMetrics.minWidth).toBeGreaterThan(20);
  expect(lineMetrics.centerSpread).toBeLessThanOrEqual(4);
  expect(lineMetrics.buttonHeight).toBeLessThanOrEqual(48);
  expect(await axeViolations(page)).toEqual([]);

  await firstSummary.scrollIntoViewIfNeeded();
  writeFileSync(
    join(capturesFolder, "thread-resolution-390px.png"),
    await page.screenshot({ animations: "disabled", caret: "hide" }),
  );
});

test("offline resolving and reopening fail like editing a comment, send nothing when back online, and still allow opening a resolved thread locally", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "firefox",
    "Playwright's Firefox cannot take the service worker offline.",
  );
  const { reader, writer, task, say } = await setUpDiscussion();
  const openRoot = await say(writer, "Check the filter mesh.");
  const closedRoot = await say(writer, "Confirm winter drain slope.");
  await reader.api.request(resolveCommentRoute, {
    params: { id: closedRoot.id },
  });

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const openRow = threadRows(page).nth(0);
  const closedRow = threadRows(page).nth(1);
  const summary = resolvedLine(closedRow);
  await expect(summary).toHaveAttribute("aria-expanded", "false");

  await context.setOffline(true);
  await expect(
    page.getByRole("status").filter({ hasText: offlineMessage }),
  ).toBeVisible();

  await summary.click();
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  await expect(
    closedRow
      .getByRole("article")
      .filter({ hasText: "Confirm winter drain slope." }),
  ).toBeVisible();

  await openRow
    .getByRole("button", { name: "Resolve thread", exact: true })
    .click();
  await expect(openRow.getByRole("alert")).toHaveText(offlineMessage);
  await expect(resolvedLine(openRow)).toHaveCount(0);

  await closedRow
    .getByRole("button", { name: "Reopen thread", exact: true })
    .click();
  await expect(closedRow.getByRole("alert")).toHaveText(offlineMessage);
  await expect(summary).toBeVisible();

  await context.setOffline(false);
  await expect(
    page.getByRole("status").filter({ hasText: offlineMessage }),
  ).toBeHidden();

  const { data: afterReconnect } = await reader.api.request(
    getTaskTimelineRoute,
    { params: { ref: task.identifier } },
  );
  const storedOpen = afterReconnect.find(
    (item) => item.kind === "comment" && item.comment.id === openRoot.id,
  );
  const storedClosed = afterReconnect.find(
    (item) => item.kind === "comment" && item.comment.id === closedRoot.id,
  );
  expect(
    storedOpen?.kind === "comment" ? storedOpen.comment.resolvedAt : "wrong",
  ).toBeNull();
  expect(
    storedClosed?.kind === "comment" ? storedClosed.comment.resolvedById : null,
  ).toBe(reader.user.id);

  await openRow
    .getByRole("button", { name: "Resolve thread", exact: true })
    .click();
  await expect(resolvedLine(openRow)).toBeVisible();
});
