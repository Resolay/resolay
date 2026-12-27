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
  reopenCommentRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const offlineMessage = "You're offline. This change was not saved.";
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
  const suffix = uniqueSuffix().toUpperCase();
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
    has: page.locator("details:not(.border-dashed)"),
  });

const threadDetails = (row: Locator) => row.locator("> details");

const resolvedLine = (scope: Page | Locator, text?: string | RegExp) =>
  scope
    .locator("summary:not([hidden])")
    .filter({ hasText: text ?? /Resolved by / });

test("ordinary root threads offer Resolve thread in the first comment menu and at the end, as does a progress update that mentions a person, and replies, hand-offs, other progress updates, and deleted first comments do not", async ({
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
  const suffix = uniqueSuffix();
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
  await asAgent.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: {
      body: `@${reader.user.handle} Is the valve open?`,
      type: "agent_progress",
    },
  });

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(resolvedLine(page)).toHaveCount(0);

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
  const asking = timelineRows(page).filter({ hasText: "Is the valve open?" });
  await asking.getByRole("button", { name: "Resolve thread" }).click();
  await expect(resolvedLine(asking)).toBeVisible();
});

test("resolving collapses a thread to one line with focus kept on the line, ignores a second click while resolving, opens by click and by keyboard, leaves a replied thread resolved, and reopens", async ({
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
  const details = threadDetails(row);
  const endResolve = row.getByRole("button", {
    name: "Resolve thread",
    exact: true,
  });
  await expect(endResolve).toBeVisible();

  let resolveRequests = 0;
  let releaseFirstResolve: (() => void) | undefined;
  const firstResolveArrived = new Promise<void>((arrived) => {
    void page.route(`**/api/v1/comments/${root.id}/resolve`, async (route) => {
      resolveRequests += 1;
      if (resolveRequests === 1) {
        arrived();
        await new Promise<void>((release) => {
          releaseFirstResolve = release;
        });
      }
      await route.continue();
    });
  });

  await endResolve.evaluate((button: HTMLButtonElement) => {
    button.focus();
    button.click();
    button.click();
  });
  await firstResolveArrived;
  await endResolve.dispatchEvent("click");
  expect(resolveRequests).toBe(1);
  releaseFirstResolve?.();

  const line = resolvedLine(row);
  await expect(line).toBeVisible();
  await page.unroute(`**/api/v1/comments/${root.id}/resolve`);
  await expect(line).toBeFocused();
  await expect(details).not.toHaveAttribute("open", "");
  await expect(line).toContainText("Morgan Hale");
  await expect(line).toContainText(
    "Where should the drip line cross the gravel path?",
  );
  await expect(line).toContainText("2 replies");
  await expect(line).toContainText("Resolved by Priya Nair");
  await expect(row.getByRole("article")).toHaveCount(0);
  expect(resolveRequests).toBe(1);

  await page.keyboard.press("Enter");
  await expect(details).toHaveAttribute("open", "");
  await expect(line).toBeFocused();
  await expect(row.getByRole("article")).toHaveCount(3);

  await page.keyboard.press("Space");
  await expect(details).not.toHaveAttribute("open", "");
  await expect(line).toBeFocused();
  await expect(row.getByRole("article")).toHaveCount(0);

  await line.click();
  await expect(details).toHaveAttribute("open", "");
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
  await expect(details).not.toHaveAttribute("open", "");

  await line.click();
  await expect(details).toHaveAttribute("open", "");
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
  await writer.api.request(resolveCommentRoute, {
    params: { id: secondRoot.id },
  });

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}#comment-${directReply.id}`);

  const firstRow = threadRows(page).nth(0);
  const secondRow = threadRows(page).nth(1);
  await expect(threadDetails(firstRow)).toHaveAttribute("open", "");
  await expect(threadDetails(secondRow)).not.toHaveAttribute("open", "");
  const directTarget = page.locator(`#comment-${directReply.id}`);
  await expect(directTarget).toBeVisible();
  await expect(directTarget).toBeInViewport();
  await expect(directTarget).toBeFocused();

  await page.goto("/inbox");
  const mentionReply = await say(
    writer,
    `Please check the gauge @${reader.user.handle} before noon.`,
    secondRoot.id,
  );
  await expect
    .poll(async () => {
      const items = await reader.api.requestAll(listNotificationsRoute, {
        query: { unreadOnly: "true", limit: 50 },
      });
      return items.find((item) => item.task.id === task.id)
        ?.unreadMentionCommentId;
    })
    .toBe(mentionReply.id);

  const inboxItem = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: new RegExp(task.title) });
  await expect(inboxItem).toContainText("Unread");
  await inboxItem.click();

  await expect(page).toHaveURL(
    new RegExp(`/tasks/${task.identifier}#comment-${mentionReply.id}$`),
  );
  await expect(threadDetails(threadRows(page).nth(1))).toHaveAttribute(
    "open",
    "",
  );
  const mentionTarget = page.locator(`#comment-${mentionReply.id}`);
  await expect(mentionTarget).toBeVisible();
  await expect(mentionTarget).toBeInViewport();
  await expect(mentionTarget).toBeFocused();
});

test("resolved threads extract plain text from Markdown previews, stay accessible in light mode at 1280 px, and save desktop capture", async ({
  page,
}) => {
  const { api, team, reader, writer, task, say } = await setUpDiscussion({
    teamName: "Harbor",
    taskTitle: "Garden irrigation schedule",
    readerName: "Priya Nair",
    writerName: "Morgan Hale",
  });
  const third = await newReader(api, team, "Jessica Washington");
  const longImage = `https://example.test/diagrams/${"a".repeat(340)}.png`;

  const collapsedRoot = await say(
    writer,
    `Check \`flow_rate\` in ![Valve schedule](${longImage}) before setting morning zones.`,
  );
  await say(
    reader,
    "Run it through a PVC sleeve under the edging.",
    collapsedRoot.id,
  );
  await say(third, "Sleeves are stacked in the tool shed.", collapsedRoot.id);
  await third.api.request(resolveCommentRoute, {
    params: { id: collapsedRoot.id },
  });

  const codeRoot = await say(
    third,
    "```javascript\nconst cache_key = user_id;\n```",
  );
  await say(writer, "Keep underscores in the key.", codeRoot.id);
  await third.api.request(resolveCommentRoute, {
    params: { id: codeRoot.id },
  });

  await say(reader, "Log pressure readings after the Friday flush.");

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);

  const firstSummary = resolvedLine(threadRows(page).nth(0));
  const secondRow = threadRows(page).nth(1);
  const secondSummary = resolvedLine(secondRow);
  await expect(threadDetails(threadRows(page).nth(0))).not.toHaveAttribute(
    "open",
    "",
  );
  await expect(firstSummary).toContainText(
    "Check flow_rate in Valve schedule before setting morning zones.",
  );
  await expect(firstSummary).not.toContainText("https://example.test");
  await expect(secondSummary).toContainText("const cache_key = user_id;");
  await expect(secondSummary).not.toContainText("javascript");

  await secondSummary.click();
  await expect(threadDetails(secondRow)).toHaveAttribute("open", "");
  await secondRow
    .getByRole("button", { name: "Reply to Jessica Washington" })
    .click();
  await expect(secondRow.getByText("This thread is resolved.")).toBeVisible();

  await expectNoHorizontalScroll(page);
  expect(await axeViolations(page)).toEqual([]);

  mkdirSync(capturesFolder, { recursive: true });
  writeFileSync(
    join(capturesFolder, "thread-resolution-light.png"),
    await page.screenshot({ animations: "disabled", caret: "hide" }),
  );
});

test.describe("at 390 px by touch", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    colorScheme: "light",
  });

  test("resolved threads meet the 44 px touch target on one line, show the resolver's full name when open, and save mobile capture", async ({
    page,
  }) => {
    const { api, team, reader, writer, task, say } = await setUpDiscussion({
      teamName: "Harbor",
      taskTitle: "Garden irrigation schedule",
      readerName: "Priya Nair",
      writerName: "Morgan Hale",
    });
    const third = await newReader(api, team, "Jessica Washington");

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
    await third.api.request(resolveCommentRoute, {
      params: { id: collapsedRoot.id },
    });

    const expandedRoot = await say(
      writer,
      "Should morning watering start at five or six in August?",
    );
    await say(
      reader,
      "Five keeps evaporation low before sunrise.",
      expandedRoot.id,
    );
    await third.api.request(resolveCommentRoute, {
      params: { id: expandedRoot.id },
    });

    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);

    const firstRow = threadRows(page).nth(0);
    const secondRow = threadRows(page).nth(1);
    const firstSummary = resolvedLine(firstRow);
    const secondSummary = resolvedLine(secondRow);

    await secondSummary.tap();
    await expect(threadDetails(secondRow)).toHaveAttribute("open", "");

    await expectNoHorizontalScroll(page);
    const lineMetrics = await firstSummary.evaluate((summary) => {
      const box = summary.getBoundingClientRect();
      const spans = [...summary.querySelectorAll("span")].map((span) => {
        const rect = span.getBoundingClientRect();
        return {
          center: rect.top + rect.height / 2,
          width: rect.width,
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
    expect(lineMetrics.buttonHeight).toBeGreaterThanOrEqual(44);
    expect(lineMetrics.buttonHeight).toBeLessThanOrEqual(48);

    const resolverNote = secondRow
      .getByRole("article")
      .first()
      .getByText("Resolved by Jessica Washington", { exact: true });
    await expect(resolverNote).toBeVisible();
    const noteTruncated = await resolverNote.evaluate(
      (el) => el.scrollWidth > el.clientWidth,
    );
    expect(noteTruncated).toBe(false);
    expect(await axeViolations(page)).toEqual([]);

    mkdirSync(capturesFolder, { recursive: true });
    await firstSummary.evaluate((el) => el.scrollIntoView({ block: "start" }));
    writeFileSync(
      join(capturesFolder, "thread-resolution-390px.png"),
      await page.screenshot({ animations: "disabled", caret: "hide" }),
    );
  });
});

test("server and offline refusals show beside the control that was used, send nothing when back online, still allow opening a resolved thread locally, and go away once the thread has the requested state", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "firefox",
    "Playwright's Firefox cannot take the service worker offline.",
  );
  const { reader, writer, task, say } = await setUpDiscussion();
  const menuRefusedRoot = await say(writer, "Inspect the main shutoff.");
  for (let index = 1; index <= 18; index++) {
    await say(
      writer,
      `Pressure reading ${index} stays steady.`,
      menuRefusedRoot.id,
    );
  }
  const endRefusedRoot = await say(writer, "Check the filter mesh.");
  const closedRoot = await say(writer, "Confirm winter drain slope.");
  await reader.api.request(resolveCommentRoute, {
    params: { id: closedRoot.id },
  });

  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page, reader.credentials);
  const followAgain = await stopFollowingChanges(page);
  await page.goto(`/tasks/${task.identifier}`);

  const longRow = threadRows(page).nth(0);
  const openRow = threadRows(page).nth(1);
  const closedRow = threadRows(page).nth(2);
  await expect(longRow.getByRole("article")).toHaveCount(19);

  await writer.api.request(deleteCommentRoute, {
    params: { id: menuRefusedRoot.id },
  });
  await longRow
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" })
    .click();
  await page.getByRole("menuitem", { name: "Resolve thread" }).click();
  const menuAlert = longRow.getByRole("alert");
  await expect(menuAlert).toHaveText("The comment was deleted");
  await expect(menuAlert).toBeInViewport();
  const menuPlacement = await longRow.evaluate((row) => {
    const alertTop =
      row.querySelector('[role="alert"]')?.getBoundingClientRect().top ?? 0;
    const firstReplyTop =
      row.querySelectorAll("article")[1]?.getBoundingClientRect().top ?? 0;
    return { alertTop, firstReplyTop };
  });
  expect(menuPlacement.alertTop).toBeLessThan(menuPlacement.firstReplyTop);
  await followAgain();

  const summary = resolvedLine(closedRow);
  await expect(threadDetails(closedRow)).not.toHaveAttribute("open", "");

  await setWorkerOffline(context, true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();

  await summary.click();
  await expect(threadDetails(closedRow)).toHaveAttribute("open", "");
  await expect(
    closedRow
      .getByRole("article")
      .filter({ hasText: "Confirm winter drain slope." }),
  ).toBeVisible();

  const endResolveButton = openRow.getByRole("button", {
    name: "Resolve thread",
    exact: true,
  });
  await endResolveButton.scrollIntoViewIfNeeded();
  await endResolveButton.click();
  const endAlert = openRow.getByRole("alert");
  await expect(endAlert).toHaveText(offlineMessage);
  await expect(endAlert).toBeInViewport();
  const endPlacement = await openRow.evaluate((row) => {
    const alertTop =
      row.querySelector('[role="alert"]')?.getBoundingClientRect().top ?? 0;
    const firstBottom =
      row.querySelector("article")?.getBoundingClientRect().bottom ?? 0;
    return { alertTop, firstBottom };
  });
  expect(endPlacement.alertTop).toBeGreaterThan(endPlacement.firstBottom);
  await expect(resolvedLine(openRow)).toHaveCount(0);

  await closedRow
    .getByRole("button", { name: "Reopen thread", exact: true })
    .click();
  await expect(closedRow.getByRole("alert")).toHaveText(offlineMessage);
  await expect(summary).toBeVisible();

  await setWorkerOffline(context, false);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeHidden();

  const { data: afterReconnect } = await reader.api.request(
    getTaskTimelineRoute,
    { params: { ref: task.identifier } },
  );
  const storedOpen = afterReconnect.find(
    (item) => item.kind === "comment" && item.comment.id === endRefusedRoot.id,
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

  await endResolveButton.click();
  await expect(resolvedLine(openRow)).toBeVisible();

  await context.route(
    `**/api/v1/comments/${endRefusedRoot.id}/reopen`,
    (route) => route.abort(),
  );
  await resolvedLine(openRow).click();
  await openRow
    .getByRole("button", { name: "Reopen thread", exact: true })
    .click();
  await expect(endAlert).toHaveText(offlineMessage);
  await reader.api.request(reopenCommentRoute, {
    params: { id: endRefusedRoot.id },
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(openRow)).toHaveCount(0);
  await expect(endAlert).toHaveCount(0);
});

test("remote resolution keeps threads open for active editors, saved drafts, open menus, focus, and text selection, browser Find opens folded replies, a late toggle leaves a reopened thread open, and remote reopen moves focus from a focused summary", async ({
  page,
  context,
}) => {
  const { reader, writer, task, say } = await setUpDiscussion();
  const replyDraftRoot = await say(writer, "Thread with active reply.");
  const editRoot = await say(reader, "Thread with active edit.");
  const selectionRoot = await say(writer, "Thread with selected text.");
  await say(writer, "Selectable quartz manifold phrase.", selectionRoot.id);
  const focusRoot = await say(writer, "Thread with focused control.");
  const menuRoot = await say(writer, "Thread with open actions menu.");
  const idleRoot = await say(writer, "Idle thread to fold.");
  await say(writer, "Hidden zebrafinch calibration note.", idleRoot.id);

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(threadRows(page)).toHaveCount(6);

  const rowReply = threadRows(page).nth(0);
  const rowEdit = threadRows(page).nth(1);
  const rowSelection = threadRows(page).nth(2);
  const rowFocus = threadRows(page).nth(3);
  const rowMenu = threadRows(page).nth(4);
  const rowIdle = threadRows(page).nth(5);

  await rowReply.getByRole("button", { name: "Reply to Morgan Hale" }).click();
  await page.keyboard.type("Unsent reply text");

  await rowEdit
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" })
    .click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  await expect(
    rowEdit.getByRole("textbox", { name: "Edit comment" }),
  ).toBeVisible();

  let releaseTimeline: (() => void) | undefined;
  let timelineReady: (() => void) | undefined;
  const timelineHeld = new Promise<void>((arrived) => {
    timelineReady = arrived;
  });
  const timelinePattern = `**/api/v1/tasks/${task.identifier}/timeline*`;
  const holdTimeline: Parameters<typeof context.route>[1] = async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as {
      data: { kind: string; comment?: { resolvedAt: string | null } }[];
    };
    const allResolved =
      body.data.filter((item) => item.comment?.resolvedAt).length === 6;
    if (!releaseTimeline && allResolved) {
      timelineReady?.();
      await new Promise<void>((release) => {
        releaseTimeline = release;
      });
    }
    await route.fulfill({ response });
  };
  await context.route(timelinePattern, holdTimeline);

  for (const id of [
    replyDraftRoot.id,
    editRoot.id,
    selectionRoot.id,
    focusRoot.id,
    menuRoot.id,
    idleRoot.id,
  ]) {
    await writer.api.request(resolveCommentRoute, { params: { id } });
  }
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await timelineHeld;

  const menuTrigger = rowMenu
    .getByRole("article")
    .first()
    .getByRole("button", { name: "Comment actions" });
  await menuTrigger.click();
  await expect(page.getByRole("menu")).toBeVisible();

  const selectable = page.locator("p", { hasText: "Selectable quartz" });
  await selectable.evaluate((paragraph) => {
    const target = paragraph.firstChild;
    if (!target) throw new Error("Missing selection target");
    const range = document.createRange();
    range.setStart(target, 11);
    range.setEnd(target, 17);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    "quartz",
  );

  releaseTimeline?.();
  await expect(resolvedLine(page)).toHaveCount(6);
  await context.unroute(timelinePattern, holdTimeline);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(menuTrigger).toBeFocused();
  await expect(threadDetails(rowMenu)).toHaveAttribute("open", "");

  await expect(threadDetails(rowReply)).toHaveAttribute("open", "");
  await expect(rowReply.getByRole("textbox")).toContainText(
    "Unsent reply text",
  );
  await expect(threadDetails(rowEdit)).toHaveAttribute("open", "");
  await expect(
    rowEdit.getByRole("textbox", { name: "Edit comment" }),
  ).toBeVisible();
  await expect(threadDetails(rowSelection)).toHaveAttribute("open", "");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    "quartz",
  );

  await writer.api.request(reopenCommentRoute, {
    params: { id: focusRoot.id },
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(rowFocus)).toHaveCount(0);
  const focusTarget = rowFocus.getByRole("button", {
    name: "Reply to Morgan Hale",
  });
  await focusTarget.focus();
  await expect(focusTarget).toBeFocused();
  await writer.api.request(resolveCommentRoute, {
    params: { id: focusRoot.id },
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(rowFocus)).toBeVisible();
  await expect(threadDetails(rowFocus)).toHaveAttribute("open", "");
  await expect(focusTarget).toBeFocused();

  await expect(threadDetails(rowIdle)).not.toHaveAttribute("open", "");
  await expect(rowIdle.getByRole("article")).toHaveCount(0);

  const cdp = await context.newCDPSession(page);
  await cdp.send("FindInPage.findFirst", { query: "zebrafinch" });
  await expect(threadDetails(rowIdle)).toHaveAttribute("open", "");
  await expect(
    rowIdle.getByRole("article").filter({ hasText: "zebrafinch" }),
  ).toBeVisible();
  await cdp.send("FindInPage.stop");

  await threadDetails(rowIdle).evaluate((details: HTMLDetailsElement) => {
    details.addEventListener(
      "toggle",
      (event) => event.stopImmediatePropagation(),
      { capture: true, once: true },
    );
    details.open = false;
  });
  await writer.api.request(reopenCommentRoute, { params: { id: idleRoot.id } });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(rowIdle)).toHaveCount(0);
  await expect(rowIdle.getByRole("article")).toHaveCount(2);
  await threadDetails(rowIdle).evaluate((details: HTMLDetailsElement) => {
    details.dispatchEvent(new Event("toggle"));
  });
  await expect(threadDetails(rowIdle)).toHaveAttribute("open", "");
  await expect(rowIdle.getByRole("article")).toHaveCount(2);

  await writer.api.request(resolveCommentRoute, {
    params: { id: idleRoot.id },
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(rowIdle)).toBeVisible();
  await resolvedLine(rowIdle).focus();
  await expect(resolvedLine(rowIdle)).toBeFocused();
  await writer.api.request(reopenCommentRoute, { params: { id: idleRoot.id } });
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(resolvedLine(rowIdle)).toHaveCount(0);
  await expect(
    rowIdle.getByRole("button", { name: "Resolve thread", exact: true }),
  ).toBeFocused();
});
