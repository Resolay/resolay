import {
  archiveNotificationRoute,
  type CommentId,
  createAgentRoute,
  createCommentRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  getTaskRoute,
  listNotificationsRoute,
  listOutcomeNoticesRoute,
  listStatusesRoute,
  Notification,
  type NotificationType,
  page as pageOf,
  restoreNotificationRoute,
  setProjectMemberRoute,
  updateCommentRoute,
  updateNotificationRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { idempotencyKey } from "@resolay/sdk";
import {
  agentApi,
  answered,
  changeCheckAnswered,
  nextChangeCheck,
  returnToWindow,
  signedInApi,
  stopFollowingChanges,
  watchReads,
} from "./api.ts";
import { expectFocusOn } from "./focus.ts";
import { admin, uniqueSuffix } from "./instance.ts";
import { boxesOf, resizeApp } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, type Request, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const NotificationPage = pageOf(Notification);

async function setUp() {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  async function assign(title: string) {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { assigneeId: reader.user.id },
    });
    return task;
  }
  async function commentOnTaskOfReader(title: string) {
    const { task } = await reader.api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
    await api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body: "Any news?" },
    });
  }
  return { api, project, reader, assign, commentOnTaskOfReader };
}

function inboxOf(reader: Reader) {
  return reader.api.requestAll(listNotificationsRoute, {
    query: { includeSnoozed: "true", limit: 200 },
  });
}

async function untilInbox(
  reader: Reader,
  expected: { title: string; type: NotificationType }[],
) {
  await expect
    .poll(
      async () =>
        (await inboxOf(reader)).map(({ task, type }) => ({
          title: task.title,
          type,
        })),
      { timeout: 15_000 },
    )
    .toEqual(expected);
}

async function untilNotices(reader: Reader, count: number) {
  await expect
    .poll(
      async () =>
        (await reader.api.request(listOutcomeNoticesRoute)).data.length,
      { timeout: 15_000 },
    )
    .toBe(count);
}

function markedReadOrUnread(page: Page) {
  return answered(page, "PATCH", /^\/api\/v1\/notifications\/[^/]+$/);
}

async function openInbox(page: Page, reader: Reader) {
  await openSignedIn(page, reader.api, "/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  const list = page.getByRole("list", { name: "Notifications" });
  return (title: string) => list.getByRole("link", { name: title });
}

test("a notification shows in the Inbox when someone else assigns a task, and the group shows their comment once they comment", async ({
  page,
}) => {
  const { api, reader, assign } = await setUp();
  const task = await assign("Draft the onboarding guide");
  await untilInbox(reader, [
    { title: "Draft the onboarding guide", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  const item = row("Draft the onboarding guide");
  await expect(item).toContainText(task.identifier);
  await expect(item).toContainText("Ada Admin assigned you");
  await expect(item).toContainText("Unread");
  const icon = item.locator("svg path");
  await expect(icon).toBeVisible();
  const assignedShape = (await icon.getAttribute("d")) ?? "";

  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Please add the laptop setup step." },
  });
  await untilInbox(reader, [
    { title: "Draft the onboarding guide", type: "taskNewComment" },
  ]);
  await page.reload();
  await expect(item).toContainText("Ada Admin commented");
  await expect(icon).toBeVisible();
  await expect(icon).not.toHaveAttribute("d", assignedShape);
  await expect(item).toContainText("Please add the laptop setup step.");
  await expect(item).toContainText("Unread");
});

test("U marks the selected notification read, and U again marks it unread", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Rotate the staging keys");
  await untilInbox(reader, [
    { title: "Rotate the staging keys", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  const item = row("Rotate the staging keys");
  await item.focus();
  const markedRead = markedReadOrUnread(page);
  await page.keyboard.press("u");
  await expect(item).not.toContainText("Unread");
  expect((await markedRead).status()).toBe(200);
  await page.reload();
  await expect(item).not.toContainText("Unread");

  await item.focus();
  const markedUnread = markedReadOrUnread(page);
  await page.keyboard.press("u");
  await expect(item).toContainText("Unread");
  expect((await markedUnread).status()).toBe(200);
  await page.reload();
  await expect(item).toContainText("Unread");
});

test.describe("while an older read of the list is under way", () => {
  test.use({ serviceWorkers: "block" });

  test("U twice leaves a notification unread", async ({ page }) => {
    const { reader, assign } = await setUp();
    await assign("Oil the hinges");
    await untilInbox(reader, [
      { title: "Oil the hinges", type: "taskAssignedToYou" },
    ]);
    const older = Promise.withResolvers<Request>();
    const answer = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    let reads = 0;
    await page.route(/notifications\?includeSnoozed=true/, async (route) => {
      if (page.url().endsWith("/inbox")) reads += 1;
      if (reads !== 2) return route.fallback();
      const response = await route.fetch();
      older.resolve(route.request());
      await answer.promise;
      await route.fulfill({ response });
    });
    await page.route(/notifications\/[^/?]+$/, async (route) => {
      await write.promise;
      await route.fallback();
    });

    const item = (await openInbox(page, reader))("Oil the hinges");
    const request = await older.promise;
    const over = Promise.withResolvers<void>();
    const end = (each: Request) => each === request && over.resolve();
    page.on("requestfailed", end);
    page.on("requestfinished", end);
    await item.focus();
    await page.keyboard.press("u");
    await expect(item).not.toContainText("Unread");
    answer.resolve();
    await over.promise;
    await page.keyboard.press("u");
    await expect(item).toContainText("Unread");
    write.resolve();
    await expect
      .poll(async () => (await inboxOf(reader))[0]?.readAt)
      .toBeNull();
    await expect(item).toContainText("Unread");
  });
});

async function toggleShowSnoozed(page: Page, on: boolean) {
  await page.getByRole("button", { name: "Display options" }).click();
  const choice = page.getByRole("menuitemcheckbox", { name: "Show snoozed" });
  await expect(choice).toHaveAttribute("aria-checked", String(!on));
  await choice.click();
  await expect(choice).toHaveAttribute("aria-checked", String(on));
  await page.keyboard.press("Escape");
  await expect(choice).toHaveCount(0);
}

test("H then 1 hour hides the notification, Show snoozed shows it with its wake time, and Unsnooze brings it back", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Order the conference badges");
  await assign("Book the venue");
  await untilInbox(reader, [
    { title: "Book the venue", type: "taskAssignedToYou" },
    { title: "Order the conference badges", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  const badges = row("Order the conference badges");
  await badges.focus();
  await page.keyboard.press("h");
  const dialog = page.getByRole("dialog", { name: "Snooze until" });
  await expect(dialog.getByRole("button", { name: "Unsnooze" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "1 hour" }).click();
  await expect(dialog).toBeHidden();
  await expect(badges).toHaveCount(0);
  await expect(row("Book the venue")).toBeFocused();

  await toggleShowSnoozed(page, true);
  await expect(badges).toContainText("Snoozed until");

  await badges.focus();
  await page.keyboard.press("h");
  await dialog.getByRole("button", { name: "Unsnooze" }).click();
  await expect(badges).not.toContainText("Snoozed until");
  await toggleShowSnoozed(page, false);
  await expect(badges).toBeVisible();
});

test("Backspace archives the selected notification and selects the next one, or the previous one at the end", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Renew the domain");
  await assign("Update the status page");
  await assign("Archive the old wiki");
  await untilInbox(reader, [
    { title: "Archive the old wiki", type: "taskAssignedToYou" },
    { title: "Update the status page", type: "taskAssignedToYou" },
    { title: "Renew the domain", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await row("Update the status page").focus();
  await page.keyboard.press("Backspace");
  await expect(row("Update the status page")).toHaveCount(0);
  await expect(row("Renew the domain")).toBeFocused();

  await page.keyboard.press("Backspace");
  await expect(row("Renew the domain")).toHaveCount(0);
  await expect(row("Archive the old wiki")).toBeFocused();

  await page.reload();
  await expect(row("Archive the old wiki")).toBeVisible();
  await expect(row("Update the status page")).toHaveCount(0);
  await expect(row("Renew the domain")).toHaveCount(0);
});

function rowActions(page: Page) {
  const list = page.getByRole("list", { name: "Notifications" });
  return {
    links: list.getByRole("link"),
    button: (title: string) =>
      list.getByRole("button", { name: `Actions for ${title}` }),
    action: (name: string) => page.getByRole("menuitem", { name }),
    oneHour: page
      .getByRole("dialog", { name: "Snooze until" })
      .getByRole("button", { name: "1 hour" }),
    undo: page.getByRole("button", { name: "Undo" }),
  };
}

test("by mouse a row's button or a right click opens its actions, and Undo brings an archived or snoozed row back to its place with the focus", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  for (const title of ["Order the chairs", "Order the desks", "Order lamps"]) {
    await assign(title);
  }
  const inOrder = ["Order lamps", "Order the desks", "Order the chairs"];
  await untilInbox(
    reader,
    inOrder.map((title) => ({ title, type: "taskAssignedToYou" })),
  );

  const row = await openInbox(page, reader);
  const { links, button, action, oneHour, undo } = rowActions(page);
  const desks = row("Order the desks");
  await expect(desks.getByRole("button")).toHaveCount(0);
  await expect(button("Order the desks")).toHaveCSS("opacity", "0");
  await desks.hover();
  await expect(button("Order the desks")).toHaveCSS("opacity", "1");
  await button("Order the desks").click();
  await expect(page.getByRole("menuitem")).toHaveText([
    "Mark as readU",
    "Snooze…H",
    "ArchiveBackspace",
  ]);
  await action("Mark as read").click();
  await expect(desks).not.toContainText("Unread");
  await expect(desks).toBeFocused();
  await expect(undo).toHaveCount(0);

  await desks.click({ button: "right" });
  await action("Mark as unread").click();
  await expect(desks).toContainText("Unread");
  await expect(desks).toBeFocused();

  await button("Order the desks").click();
  await action("Snooze").click();
  await oneHour.click();
  await expect(desks).toHaveCount(0);
  await expect(row("Order the chairs")).toBeFocused();
  await expect(page.getByRole("status").filter({ has: undo })).toContainText(
    "Snoozed",
  );
  await undo.click();
  await expect(links).toContainText(inOrder);
  await expect(desks).toBeFocused();
  await expect(undo).toHaveCount(0);

  await desks.click({ button: "right" });
  await action("Archive").click();
  await expect(desks).toHaveCount(0);
  await expect(row("Order the chairs")).toBeFocused();
  await expect(page.getByRole("status").filter({ has: undo })).toContainText(
    "Notification archived",
  );
  await undo.click();
  await expect(links).toContainText(inOrder);
  await expect(desks).toBeFocused();
  await page.reload();
  await expect(links).toContainText(inOrder);
});

test.describe("on a touch screen", () => {
  test.use({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });

  for (const action of ["Archive notification", "Snooze…"]) {
    test(`${action} works by touch on a task opened from the Inbox`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      await assign("Order the desks");
      await untilInbox(reader, [
        { title: "Order the desks", type: "taskAssignedToYou" },
      ]);
      const row = await openInbox(page, reader);
      await row("Order the desks").tap();
      const trigger = page.getByRole("button", { name: action, exact: true });
      const key = action === "Snooze…" ? "H" : "Backspace Delete";
      await expect(trigger).toHaveAttribute("aria-keyshortcuts", key);
      await expect(trigger).toHaveAttribute(
        "title",
        new RegExp(`\\(${key.replace(" ", " or ")}\\)$`),
      );
      await trigger.tap();
      const { oneHour, undo } = rowActions(page);
      if (action === "Snooze…") await oneHour.tap();
      await expect(page).toHaveURL("/inbox");
      await expect(row("Order the desks")).toHaveCount(0);
      await undo.tap();
      await expect(row("Order the desks")).toBeFocused();
      await row("Order the desks").tap();
      await expect(page.getByText("This task is archived.")).toHaveCount(0);
    });
  }

  test.describe(() => {
    test.use({ serviceWorkers: "block" });
    test("Comment focuses the editor without leaving the notification on a phone", async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      const task = await assign("Order the desks");
      for (let index = 0; index < 8; index++) {
        await reader.api.request(createCommentRoute, {
          params: { ref: task.identifier },
          body: { body: `Delivery update ${index}` },
        });
      }
      await untilInbox(reader, [
        { title: "Order the desks", type: "taskAssignedToYou" },
      ]);
      const chunk = Promise.withResolvers<void>();
      await page.route(/\/markdown-editor-[^/]+\.js$/, async (route) => {
        await chunk.promise;
        await route.continue();
      });
      const row = await openInbox(page, reader);
      await row("Order the desks").tap();
      const editor = page.getByRole("textbox", {
        name: "Comment",
        exact: true,
      });
      const placeholder = page.getByText("Leave a comment…", { exact: true });
      try {
        await expect(page.getByText("Delivery update 7")).toBeAttached();
        await expect(placeholder).toBeAttached();
        await expect(placeholder).not.toBeInViewport();
        await page
          .locator("main header")
          .getByRole("button", { name: "Write a comment", exact: true })
          .tap();
        await expect(placeholder).toBeInViewport();
      } finally {
        chunk.resolve();
      }
      await expect(editor).toBeFocused();
      await expect(editor).toBeInViewport();
      const bar = page.getByRole("group", { name: "Inbox navigation" });
      await expect(bar).toBeInViewport();
      await expect(
        bar.getByRole("button", { name: "Archive notification" }),
      ).toBeInViewport();
      await page.goBack();
      await expect(page).toHaveURL("/inbox");
    });
  });

  test("at 390 pixels every row shows a 44 pixel button, and each action and Undo work by touch", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await untilInbox(reader, [
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);

    const row = await openInbox(page, reader);
    const { button, action, oneHour, undo } = rowActions(page);
    const desks = row("Order the desks");
    const more = button("Order the desks");
    await expect(more).toHaveCSS("opacity", "1");
    const box = await more.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);

    await more.tap();
    await action("Mark as read").tap();
    await expect(desks).not.toContainText("Unread");
    await expect(desks).toBeFocused();

    for (const name of ["Snooze", "Archive"]) {
      await more.tap();
      await action(name).tap();
      if (name === "Snooze") await oneHour.tap();
      await expect(desks).toHaveCount(0);
      await expect(
        page
          .getByRole("navigation", { name: "Inbox" })
          .getByRole("link", { name: /^Priority/ }),
      ).toBeFocused();
      await undo.tap();
      await expect(desks).toBeFocused();
      await expect(undo).toHaveCount(0);
    }
  });
});

test("the closed menu of a row returns the focus to the row, but not after a key has moved it", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Order the desks");
  await assign("Paint the wall");
  await untilInbox(reader, [
    { title: "Paint the wall", type: "taskAssignedToYou" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);
  const row = await openInbox(page, reader);
  const actions = page.getByRole("button", {
    name: "Actions for Order the desks",
  });
  const menu = page.getByRole("menu");
  await actions.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row("Order the desks")).toBeFocused();

  await actions.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  const between = await page.evaluate<string[]>(`(async () => {
    const press = (key) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    press("Escape");
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
    const before = document.activeElement.tagName;
    press("j");
    const after = document.activeElement.tagName;
    await new Promise((done) => setTimeout(done));
    return [before, after];
  })()`);
  expect(between).toEqual(["BODY", "A"]);
  await expect(row("Paint the wall")).toBeFocused();
});

test("by key the actions open from the row's button, and Undo gives a snoozed row in Other back its snooze after an archive", async ({
  page,
}) => {
  const { reader, commentOnTaskOfReader } = await setUp();
  await commentOnTaskOfReader("Paint the lobby");
  await untilInbox(reader, [
    { title: "Paint the lobby", type: "taskNewComment" },
  ]);

  await page.clock.install();
  const row = await openInbox(page, reader);
  const { button, action, oneHour, undo } = rowActions(page);
  const other = page
    .getByRole("navigation", { name: "Inbox" })
    .getByRole("link", { name: /^Other/ });
  await other.click();
  const display = page.getByRole("button", { name: "Display options" });
  await display.click();
  const choice = page.getByRole("menuitemcheckbox", { name: "Show snoozed" });
  await expect(choice).toHaveAttribute("aria-checked", "false");
  await choice.click();
  await expect(choice).toHaveAttribute("aria-checked", "true");

  const lobby = row("Paint the lobby");
  const markRead = action("Mark as read");
  const openRowWhileClosing = async (previous: typeof choice) => {
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    await page.keyboard.press("Escape");
    await expect(previous).toHaveCount(0);
    await button("Paint the lobby").press("Enter");
    await expect(markRead).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(markRead).toHaveCount(0);
    await page.clock.runFor(1);
    await page.clock.resume();
    await expectFocusOn(lobby);
  };
  await openRowWhileClosing(choice);

  await display.press("Control+k");
  const command = page.getByRole("dialog", { name: "Command menu" });
  await expect(command.getByRole("combobox")).toBeFocused();
  await openRowWhileClosing(command);
  await page.keyboard.press("h");
  await oneHour.press("Enter");
  await expect(lobby).toContainText("Snoozed until");
  await expect(lobby).toBeFocused();
  await undo.press("Enter");
  await expect(lobby).not.toContainText("Snoozed until");
  await expect(lobby).toBeFocused();

  await page.keyboard.press("h");
  await oneHour.press("Enter");
  await expect(lobby).toContainText("Snoozed until");
  await expect(page.getByRole("dialog", { name: "Snooze until" })).toHaveCount(
    0,
  );
  await expect(lobby).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(lobby).toHaveCount(0);
  await expect(other).toBeFocused();
  await undo.press("Enter");
  await expect(lobby).toContainText("Snoozed until");
  await expect(lobby).toBeFocused();
});

test.describe("while the server's answer to an Undo is held back", () => {
  test.use({ serviceWorkers: "block" });

  function hold(
    page: Page,
    url: string | RegExp,
    active = () => true,
    status?: number,
  ) {
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    return {
      sent: sent.promise,
      release: () => release.resolve(),
      route: page.route(url, async (route) => {
        if (!active()) return route.fallback();
        if (status !== undefined) {
          sent.resolve();
          await release.promise;
          await route.fulfill({ status, json: {} });
          return;
        }
        const response = await route.fetch();
        sent.resolve();
        await release.promise;
        await route.fulfill({ response });
      }),
    };
  }

  test("archiving a snoozed row clears the snooze Undo while the archive is in flight, and Undo restores it even when an earlier read answers late", async ({
    page,
  }) => {
    const { reader, commentOnTaskOfReader } = await setUp();
    await commentOnTaskOfReader("Paint the lobby");
    await untilInbox(reader, [
      { title: "Paint the lobby", type: "taskNewComment" },
    ]);
    const row = await openInbox(page, reader);
    const { oneHour, undo } = rowActions(page);
    const other = page
      .getByRole("navigation", { name: "Inbox" })
      .getByRole("link", { name: /^Other/ });
    await other.click();
    await toggleShowSnoozed(page, true);
    const lobby = row("Paint the lobby");
    await lobby.focus();
    await page.keyboard.press("h");
    await oneHour.press("Enter");
    await expect(page.getByRole("status").filter({ has: undo })).toContainText(
      "Snoozed",
    );
    let holdRead = false;
    const archive = hold(page, "**/api/v1/notifications/*/archive");
    const read = hold(page, /notifications\?includeSnoozed=true/, () => {
      if (!holdRead) return false;
      holdRead = false;
      return true;
    });
    const restore = hold(page, "**/api/v1/notifications/*/restore");
    await Promise.all([archive.route, read.route, restore.route]);
    await lobby.focus();
    await page.keyboard.press("Backspace");
    await expect(lobby).toHaveCount(0);
    await expect(other).toBeFocused();
    await archive.sent;
    await expect(undo).toHaveCount(0);
    holdRead = true;
    archive.release();
    await read.sent;
    await undo.press("Enter");
    await restore.sent;
    restore.release();
    await expect(lobby).toContainText("Snoozed until");
    await expect(lobby).toBeFocused();
    read.release();
    await expect(lobby).toContainText("Snoozed until");
  });

  test("a refused Undo still shows its error when a newer archive is pending", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await assign("Paint the lobby");
    await untilInbox(reader, [
      { title: "Paint the lobby", type: "taskAssignedToYou" },
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);
    const row = await openInbox(page, reader);
    const { undo } = rowActions(page);
    await row("Order the desks").focus();
    await page.keyboard.press("Backspace");
    await expect(undo).toBeVisible();
    const restore = hold(
      page,
      "**/api/v1/notifications/*/restore",
      () => true,
      403,
    );
    const archive = hold(page, "**/api/v1/notifications/*/archive");
    await Promise.all([restore.route, archive.route]);
    await undo.click();
    await restore.sent;
    await row("Paint the lobby").focus();
    await page.keyboard.press("Backspace");
    await expect(row("Paint the lobby")).toHaveCount(0);
    restore.release();
    await archive.sent;
    await expect(page.getByRole("status").filter({ has: undo })).toContainText(
      "Forbidden",
    );
    archive.release();
  });

  for (const outcome of ["accepted", "refused"] as const) {
    test(`a double click on Undo sends one request when the restore is ${outcome}`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      await assign("Order the desks");
      await untilInbox(reader, [
        { title: "Order the desks", type: "taskAssignedToYou" },
      ]);
      const answer = Promise.withResolvers<void>();
      let sent = 0;
      await page.route("**/api/v1/notifications/*/restore", async (route) => {
        sent++;
        await answer.promise;
        if (outcome === "accepted") await route.fallback();
        else await route.fulfill({ status: 404, json: {} });
      });

      const row = await openInbox(page, reader);
      const { undo } = rowActions(page);
      const desks = row("Order the desks");
      await desks.focus();
      await page.keyboard.press("Backspace");
      await undo.dblclick();
      await expect(undo).toBeDisabled();
      answer.resolve();
      const alert = page.getByRole("main").getByRole("alert");
      if (outcome === "accepted") {
        await expect(undo).toHaveCount(0);
        await expect(desks).toBeFocused();
        await expect(alert).toHaveCount(0);
      } else {
        await expect(
          page.getByRole("status").filter({ has: undo }),
        ).toContainText("Not Found");
        await expect(undo).toBeEnabled();
        await expect(alert).toHaveCount(0);
        await expect(desks).toHaveCount(0);
      }
      expect(sent).toBe(1);
    });
  }

  test("a refused undo offers a retry and expires", async ({ page }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await untilInbox(reader, [
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);
    const row = await openInbox(page, reader);
    const { undo } = rowActions(page);
    const restore = "**/api/v1/notifications/*/restore";
    await page.clock.install();
    await page.route(restore, (route) =>
      route.fulfill({ status: 403, json: {} }),
    );
    await row("Order the desks").focus();
    await page.keyboard.press("Backspace");
    await expect(undo).toBeVisible();
    await page.keyboard.press("Control+z");
    const status = page.getByRole("status").filter({ has: undo });
    await expect(status).toContainText("Forbidden");
    await expect(row("Order the desks")).toHaveCount(0);
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(restore, async (route) => {
      await held;
      await route.fulfill({ status: 403, json: {} });
    });
    await undo.click();
    await expect(undo).toBeDisabled();
    answer();
    await expect(undo).toBeEnabled();
    await expect(status).toContainText("Forbidden");
    await page.clock.fastForward(8_001);
    await expect(undo).toHaveCount(0);
    await page.unroute(restore);
    await page.keyboard.press("Control+z");
    await expect(row("Order the desks")).toBeFocused();
  });
});

test("an expired undo shortcut is inactive outside the Inbox", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const desks = await assign("Order the desks");
  await assign("Order lamps");
  await untilInbox(reader, [
    { title: "Order lamps", type: "taskAssignedToYou" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);
  await page.clock.install();
  const row = await openInbox(page, reader);
  await row("Order lamps").click();
  await page.getByRole("button", { name: "Archive notification" }).click();
  await expect(page).toHaveURL(`/tasks/${desks.identifier}`);
  const { undo } = rowActions(page);
  await expect(undo).toBeVisible();
  for (const width of [390, 768, 1280]) {
    await resizeApp(page, { width, height: 844 });
    const message = page.getByRole("status").filter({ has: undo });
    await expect(message).toBeInViewport();
  }
  await page.clock.fastForward(8_001);
  await expect(undo).toHaveCount(0);
  const used = await page.evaluate(
    () =>
      !document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          ctrlKey: true,
          cancelable: true,
        }),
      ),
  );
  expect(used).toBe(false);
});

test("archiving near the end of a long Inbox shows Undo without moving the rows", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const titles = Array.from(
    { length: 18 },
    (_, index) => `Check shipment ${index + 1}`,
  );
  for (const title of titles) await assign(title);
  await untilInbox(
    reader,
    titles.toReversed().map((title) => ({
      title,
      type: "taskAssignedToYou",
    })),
  );
  await page.setViewportSize({ width: 1024, height: 560 });
  await page.clock.install();
  const row = await openInbox(page, reader);
  const archived = row("Check shipment 4");
  const staying = row("Check shipment 5");
  await archived.evaluate((element) => {
    const height = element.getBoundingClientRect().height;
    window.scrollTo(
      0,
      document.documentElement.scrollHeight - innerHeight - height * 1.5,
    );
    element.focus({ preventScroll: true });
  });
  await expect(archived).toBeInViewport();
  const position = () =>
    staying.evaluate((element) => ({
      scroll: window.scrollY,
      row: element.getBoundingClientRect().top,
    }));
  const before = await position();
  expect(before.scroll).toBeGreaterThan(0);
  await page.keyboard.press("Backspace");
  await expect(archived).toHaveCount(0);
  const { undo } = rowActions(page);
  await expect(undo).toBeInViewport();
  expect(await position()).toEqual(before);
  await page.clock.fastForward(8_001);
  await expect(undo).toHaveCount(0);
  expect(await position()).toEqual(before);
});

for (const width of [390, 1280]) {
  test.describe(() => {
    test.use({ hasTouch: width === 390 });
    test(`an archive replaces the creation notice at ${width} pixels`, async ({
      page,
    }) => {
      const { reader, assign, project } = await setUp();
      const lamps = await assign("Order lamps");
      await assign("Order desks");
      await untilInbox(reader, [
        { title: "Order desks", type: "taskAssignedToYou" },
        { title: "Order lamps", type: "taskAssignedToYou" },
      ]);
      await page.setViewportSize({ width, height: 844 });
      const row = await openInbox(page, reader);
      await row("Order desks").click();
      await page.keyboard.press("c");
      const composer = page.getByRole("dialog", { name: "New task" });
      await composer
        .getByRole("combobox", { name: "Team" })
        .selectOption(project.id);
      await composer
        .getByRole("textbox", { name: "Title" })
        .fill("Check delivery");
      await composer.getByRole("button", { name: "Create task" }).click();
      const open = page.getByRole("link", { name: "Open", exact: true });
      await expect(open).toBeVisible();
      await page.getByRole("button", { name: "Archive notification" }).click();
      await expect(page).toHaveURL(`/tasks/${lamps.identifier}`);
      await expect(rowActions(page).undo).toBeVisible();
      await expect(open).toHaveCount(0);
      const heading = page.getByRole("heading", {
        name: "Order lamps",
        level: 1,
      });
      await expect(heading).toBeFocused();
      const title = heading.getByRole("textbox", { name: "Task title" });
      await title.click();
      await expect(title).toBeFocused();
      if (width === 390) {
        await page.getByRole("button", { name: "Write a comment" }).tap();
      } else {
        await page
          .getByRole("textbox", { name: "Comment", exact: true })
          .click();
      }
      await expect(
        page.getByRole("textbox", { name: "Comment", exact: true }),
      ).toBeFocused();
    });
  });
}

test.describe(() => {
  test.use({ serviceWorkers: "block" });

  for (const [action, description] of [
    ["archive", "archiving a notification"],
    ["snooze", "snoozing a notification"],
    ["next", "opening the next notification"],
  ] as const) {
    test(`focus stays on the Inbox link while ${description}`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      const lamps = await assign("Order lamps");
      await assign("Order desks");
      await untilInbox(reader, [
        { title: "Order desks", type: "taskAssignedToYou" },
        { title: "Order lamps", type: "taskAssignedToYou" },
      ]);
      await stopFollowingChanges(page);
      const row = await openInbox(page, reader);
      await row("Order desks").click();
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const path = {
        archive: /\/api\/v1\/notifications\/[^/]+\/archive$/,
        snooze: /\/api\/v1\/notifications\/[^/?]+$/,
        next: new RegExp(`/api/v1/tasks/${lamps.identifier}[?]`),
      }[action];
      await page.route(
        path,
        async (route) => {
          const response = await route.fetch();
          held.resolve();
          await release.promise;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      const seen = answered(
        page,
        "POST",
        new RegExp(`/tasks/${lamps.identifier}/notifications/read$`),
      );
      if (action === "archive") {
        await page
          .getByRole("button", { name: "Archive notification" })
          .click();
      } else if (action === "snooze") {
        await page.getByRole("button", { name: "Snooze…" }).click();
        await rowActions(page).oneHour.click();
      } else {
        await page.getByTitle("Next notification").click();
      }
      await held.promise;
      const navigation = page.getByRole("navigation", { name: "Main" });
      const inbox = navigation.getByRole("link", { name: /^Inbox/ });
      await navigation
        .getByRole("link", { name: "My tasks" })
        .press("Shift+Tab");
      await expect(inbox).toBeFocused();
      release.resolve();
      await expect(
        page.getByRole("heading", { name: "Order lamps", level: 1 }),
      ).toBeVisible();
      await seen;
      await expectFocusOn(inbox);
    });
  }

  test("a delayed Undo keeps focus after leaving and returning to a row", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order lamps");
    await assign("Order desks");
    await untilInbox(reader, [
      { title: "Order desks", type: "taskAssignedToYou" },
      { title: "Order lamps", type: "taskAssignedToYou" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    const lamps = row("Order lamps");
    const desks = row("Order desks");
    await desks.press("Backspace");
    await expect(desks).toHaveCount(0);
    await expect(lamps).toBeFocused();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/notifications/*/restore", async (route) => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await page.keyboard.press("Control+z");
    await held.promise;
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "Actions for Order lamps" }),
    ).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(lamps).toBeFocused();
    release.resolve();
    await expect(desks).toBeVisible();
    await expect(rowActions(page).undo).toHaveCount(0);
    await expectFocusOn(lamps);
  });

  test("a delayed mention after an archive leaves the next task title focused", async ({
    page,
  }) => {
    const { api, project, reader, assign } = await setUp();
    const lamps = await assign("Order lamps");
    const agent = await api.request(createAgentRoute, {
      body: {
        displayName: "Delivery agent",
        handle: reader.user.handle.replace("reader", "delivery"),
      },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
    const delivery = await agentApi(agent);
    const comment = await delivery.request(createCommentRoute, {
      params: { ref: lamps.identifier },
      body: {
        body: `@${reader.user.handle} Which lamps?`,
        type: "agent_progress",
      },
    });
    await delivery.request(updateCommentRoute, {
      params: { id: comment.id },
      body: { body: "Which lamps?" },
    });
    await assign("Order desks");
    await untilInbox(reader, [
      { title: "Order desks", type: "taskAssignedToYou" },
      { title: "Order lamps", type: "taskCommentMention" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    await row("Order desks").click();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    await page.route(
      `**/api/v1/tasks/${lamps.identifier}/timeline`,
      async (route) => {
        if (++reads === 1) return route.continue();
        const response = await route.fetch();
        held.resolve();
        await release.promise;
        await route.fulfill({ response });
      },
    );
    await page.getByRole("button", { name: "Archive notification" }).click();
    await expect(page).toHaveURL(
      `/tasks/${lamps.identifier}#comment-${comment.id}`,
    );
    await held.promise;
    const title = page
      .getByRole("heading", { name: "Order lamps", level: 1 })
      .getByRole("textbox", { name: "Task title" });
    const mention = page.locator(`#comment-${comment.id}`);
    await expect(mention).toBeAttached();
    await expect(mention).toBeHidden();
    await title.click();
    await expect(title).toBeFocused();
    release.resolve();
    await expect(mention).toBeVisible();
    await expectFocusOn(title);
    await page.keyboard.press("End");
    await page.keyboard.type(" today");
    await expect(title).toHaveValue("Order lamps today");
    await page.keyboard.press("Escape");
  });
});

test.describe(() => {
  test.use({ serviceWorkers: "block" });
  test("three delayed undos focus each restored Inbox row", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    const titles = [
      "Order desks",
      "Order lamps",
      "Order chairs",
      "Order tables",
    ];
    for (const title of titles) await assign(title);
    await untilInbox(
      reader,
      titles.toReversed().map((title) => ({
        title,
        type: "taskAssignedToYou",
      })),
    );
    const restore = "**/api/v1/notifications/*/restore";
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    await row("Order tables").focus();
    for (const title of titles.slice(1).toReversed()) {
      await page.keyboard.press("Backspace");
      await expect(row(title)).toHaveCount(0);
    }
    for (const title of titles.slice(1)) {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(
        restore,
        async (route) => {
          held.resolve();
          await release.promise;
          await route.fallback();
        },
        { times: 1 },
      );
      await page.keyboard.press("Control+z");
      await held.promise;
      await expect(row(title)).toHaveCount(0);
      release.resolve();
      await expect(row(title)).toBeFocused();
    }
    await page.keyboard.press("Backspace");
    await expect(row("Order tables")).toHaveCount(0);
  });
});

test("the Undo message leaves the focus alone, stays while its button has the focus and goes away by itself", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Order the desks");
  await assign("Order lamps");
  await untilInbox(reader, [
    { title: "Order lamps", type: "taskAssignedToYou" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);

  await page.clock.install();
  const row = await openInbox(page, reader);
  const { undo } = rowActions(page);
  await row("Order lamps").focus();
  await page.keyboard.press("Backspace");
  await expect(undo).toBeVisible();
  await expect(row("Order the desks")).toBeFocused();
  await undo.focus();
  await page.clock.fastForward(20_000);
  await expect(undo).toBeFocused();
  await row("Order the desks").focus();
  await page.clock.fastForward(8_000);
  await expect(undo).toHaveCount(0);
  await expect(row("Order the desks")).toBeFocused();
});

test("Ctrl+Z takes back the last archive or snooze and then the one before, and stays with the text in a field", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const titles = ["Order the desks", "Order lamps", "Order chairs"];
  for (const title of titles) await assign(title);
  await untilInbox(
    reader,
    titles.toReversed().map((title) => ({ title, type: "taskAssignedToYou" })),
  );

  const row = await openInbox(page, reader);
  const { links, oneHour, undo } = rowActions(page);
  await row("Order chairs").focus();
  await page.keyboard.press("Backspace");
  await expect(row("Order lamps")).toBeFocused();
  await page.keyboard.press("h");
  await oneHour.click();
  await expect(links).toHaveCount(1);
  await expect(undo).toBeVisible();

  await page.keyboard.press("h");
  await page.getByLabel("Date and time").focus();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Escape");
  await expect(row("Order the desks")).toBeFocused();
  await expect(links).toHaveCount(1);

  await page.keyboard.press("Control+Shift+z");
  await expect(links).toHaveCount(1);
  await page.keyboard.press("Control+Z");
  await expect(row("Order lamps")).toBeFocused();
  await expect(undo).toHaveCount(0);
  await expect(links).toHaveCount(2);
  await page.keyboard.press("Meta+z");
  await expect(row("Order chairs")).toBeFocused();
  await expect(links).toHaveCount(3);
  await page.keyboard.press("Control+z");
  await page.reload();
  await expect(links).toHaveCount(3);
});

test.describe("in the UTC time zone", () => {
  test.use({ timezoneId: "UTC" });
  test("a row shows how long ago it came, renews it by itself, and holds the full time with its zone", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await untilInbox(reader, [
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);
    const at = (await inboxOf(reader))[0]?.createdAt ?? "";
    await page.clock.install({ time: new Date(at) });
    const row = await openInbox(page, reader);
    const time = row("Order the desks").locator("time");
    await expect(time).toContainText("now");
    await expect(time).toHaveAttribute("datetime", at);
    await expect(time).toHaveAttribute("title", /\d:\d\d:\d\d.* UTC$/);
    await setWorkerOffline(page.context(), true);
    await page.clock.fastForward("05:20");
    await expect(time).toHaveText("5 min5 minutes ago");
    await page.clock.fastForward("03:00:00");
    await expect(time).toHaveText("3 h3 hours ago");
  });
});

test("the keys on a task opened from the Inbox leave a newer comment there, wait while text is selected, and Esc keeps the place", async ({
  page,
}) => {
  const { api, reader, assign } = await setUp();
  const desks = await assign("Order the desks");
  const lamps = await assign("Order lamps");
  await api.request(updateTaskRoute, {
    params: { ref: lamps.identifier },
    body: {
      description: Array.from({ length: 60 }, (_, i) => `Lamp ${i}`).join(
        "\n\n",
      ),
    },
  });
  await untilInbox(reader, [
    { title: "Order lamps", type: "taskAssignedToYou" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);
  await page.clock.install();
  const row = await openInbox(page, reader);
  await row("Order lamps").click();
  const heading = (name: string) =>
    page.getByRole("heading", { name, level: 1 });
  await expect(
    page.getByRole("button", { name: "Archive notification" }),
  ).toBeVisible();
  await expect(page.getByText("Lamp 59")).toBeAttached();

  await api.request(createCommentRoute, {
    params: { ref: lamps.identifier },
    body: { body: "Brass, please." },
  });
  await untilInbox(reader, [
    { title: "Order lamps", type: "taskNewComment" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);
  const reread = answered(page, "GET", /^\/api\/v1\/notifications$/);
  await page.clock.fastForward(5_000);
  const comment = page.getByText("Brass, please.");
  await expect(comment).toBeVisible();
  await reread;

  await comment.selectText();
  const { oneHour } = rowActions(page);
  await page.keyboard.press("h");
  await expect(oneHour).toHaveCount(0);
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await comment.scrollIntoViewIfNeeded();
  const place = await page.evaluate(() => window.scrollY);
  expect(place).toBeGreaterThan(0);
  await page.keyboard.press("h");
  await expect(oneHour).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(oneHour).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(place);

  await page.keyboard.press("Backspace");
  await expect(page).toHaveURL(`/tasks/${desks.identifier}`);
  await expect(heading("Order the desks")).toBeFocused();
  await page.goto("/inbox?tab=other");
  await expect(row("Order lamps")).toContainText("Brass, please.");
});

test("on a task opened from the Inbox, Backspace archives and H snoozes its notification, and each opens the next one of the tab", async ({
  page,
}) => {
  const { reader, assign, commentOnTaskOfReader } = await setUp();
  const desks = await assign("Order the desks");
  const lamps = await assign("Order lamps");
  await commentOnTaskOfReader("Paint the lobby");
  const chairs = await assign("Order chairs");
  await untilInbox(reader, [
    { title: "Order chairs", type: "taskAssignedToYou" },
    { title: "Paint the lobby", type: "taskNewComment" },
    { title: "Order lamps", type: "taskAssignedToYou" },
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  const { links, oneHour } = rowActions(page);
  const actions = page.getByRole("group", { name: "Notification actions" });
  await row("Order chairs").focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/tasks/${chairs.identifier}`);
  await expect(actions).toBeVisible();

  const comment = page.getByRole("textbox", { name: "Comment", exact: true });
  await comment.click();
  await page.keyboard.type("Oak");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("h");
  await expect(comment).toHaveText("Oah");
  await comment.blur();
  await page.keyboard.press("Backspace");
  await expect(page).toHaveURL(`/tasks/${lamps.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Order lamps", level: 1 }),
  ).toBeFocused();

  await page.keyboard.press("h");
  await oneHour.click();
  await expect(page).toHaveURL(`/tasks/${desks.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Order the desks", level: 1 }),
  ).toBeFocused();
  await expect(actions).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(page).toHaveURL("/inbox");
  await expect(links).toHaveCount(0);
  await untilInbox(reader, [
    { title: "Paint the lobby", type: "taskNewComment" },
    { title: "Order lamps", type: "taskAssignedToYou" },
  ]);
  await page.keyboard.press("Control+z");
  await expect(row("Order the desks")).toBeFocused();

  await page.goto(`/tasks/${desks.identifier}`);
  await expect(comment).toBeVisible();
  await expect(actions).toHaveCount(0);
  await page.keyboard.press("Backspace");
  await page.goto("/inbox");
  await expect(row("Order the desks")).toBeVisible();
});

test("an opened notification that another session archives leaves its task open and gives its title the focus", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const roof = await assign("Check the roof");
  const lift = await assign("Check the lift");
  await expect.poll(() => inboxOf(reader)).toHaveLength(2);
  const [newest] = await inboxOf(reader);
  if (!newest) throw new Error("Expected a notification");
  const reads = watchReads(page, (request) =>
    request.url().includes("/api/v1/notifications"),
  );
  const change = async (
    route: typeof archiveNotificationRoute | typeof restoreNotificationRoute,
  ) => {
    await reads.settled();
    await reader.api.request(route, { params: { id: newest.id } });
    await page.clock.fastForward(31_000);
    await returnToWindow(page);
  };
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 320 });
  const row = await openInbox(page, reader);
  const snooze = page.getByRole("dialog", { name: "Snooze until" });
  const actions = page.getByRole("group", { name: "Notification actions" });
  const title = page.getByRole("heading", { name: lift.title, level: 1 });
  const inboxLink = page.getByRole("link", { name: /^Inbox/ });
  const marked = answered(page, "POST", /\/notifications\/read$/);
  await row(lift.title).click();
  await marked;
  await expect(inboxLink).toHaveAccessibleName("Inbox 1 unread");
  await actions.getByRole("button", { name: "Snooze…" }).press("Enter");
  await expect(snooze).toBeVisible();
  await change(archiveNotificationRoute);
  await expectFocusOn(title);
  await expect(snooze).toBeHidden();

  await change(restoreNotificationRoute);
  await expect(actions).toBeVisible();
  await expect(snooze).toBeHidden();
  await actions.getByRole("button", { name: "Archive notification" }).focus();
  await page.evaluate(() => window.scrollTo(0, 400));
  await change(archiveNotificationRoute);
  await expectFocusOn(title);
  await expect(title).not.toBeInViewport();

  await change(restoreNotificationRoute);
  await expect(actions).toBeVisible();
  await inboxLink.focus();
  await change(archiveNotificationRoute);
  await expect(actions).toBeHidden();
  await expectFocusOn(inboxLink);
  await expect(page).toHaveURL(`/tasks/${lift.identifier}`);
  const unread = (await inboxOf(reader)).filter(({ readAt }) => !readAt);
  expect(unread.map(({ task }) => task.id)).toEqual([roof.id]);
});

test("Undo follows an archived notification to the next task and leaves text undo to the editor", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const desks = await assign("Order the desks");
  await assign("Order lamps");
  const assigned = (title: string) => ({
    title,
    type: "taskAssignedToYou" as const,
  });
  await untilInbox(reader, [
    assigned("Order lamps"),
    assigned("Order the desks"),
  ]);

  const row = await openInbox(page, reader);
  await row("Order lamps").click();
  await expect(
    page.getByRole("heading", { name: "Order lamps", level: 1 }),
  ).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(page).toHaveURL(`/tasks/${desks.identifier}`);
  const { undo } = rowActions(page);
  await expect(page.getByRole("status").filter({ has: undo })).toContainText(
    "Notification archived",
  );
  await expect(
    page.getByRole("heading", { name: "Order the desks", level: 1 }),
  ).toBeFocused();

  const editor = page.getByRole("textbox", { name: "Comment", exact: true });
  await editor.press("x");
  await expect(editor).toHaveText("x");
  await editor.press("Control+z");
  await expect(editor).toHaveText("");
  await untilInbox(reader, [assigned("Order the desks")]);
  await page
    .getByRole("button", { name: "Task actions", exact: true })
    .press("Control+z");
  await untilInbox(reader, [
    assigned("Order lamps"),
    assigned("Order the desks"),
  ]);
  await expect(undo).toHaveCount(0);
});

test("Undo follows a snoozed notification back to the Inbox", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Order the desks");
  await untilInbox(reader, [
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await row("Order the desks").click();
  await expect(
    page.getByRole("heading", { name: "Order the desks", level: 1 }),
  ).toBeVisible();
  const { oneHour, undo } = rowActions(page);
  await page.keyboard.press("h");
  await oneHour.click();
  await expect(page).toHaveURL("/inbox");
  await expect(row("Order the desks")).toHaveCount(0);
  await expect(page.getByRole("status").filter({ has: undo })).toContainText(
    "Snoozed",
  );
  await expect(page.getByRole("dialog", { name: "Snooze until" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("heading", { name: "Inbox", level: 1 }),
  ).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(row("Order the desks")).toBeFocused();
});

test("with single-key shortcuts off, buttons stay available and Backspace leaves the notification", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Order the desks");
  await untilInbox(reader, [
    { title: "Order the desks", type: "taskAssignedToYou" },
  ]);
  await page.addInitScript(() =>
    localStorage.setItem("resolay.single-key-shortcuts.off", "true"),
  );
  const row = await openInbox(page, reader);
  await row("Order the desks").click();
  await expect(
    page.getByRole("heading", { name: "Order the desks", level: 1 }),
  ).toBeVisible();
  for (const name of ["Archive notification", "Snooze…"]) {
    const trigger = page.getByRole("button", { name, exact: true });
    await expect(trigger).toBeVisible();
    await expect(trigger).not.toHaveAttribute("aria-keyshortcuts", /./);
    await expect(trigger).not.toHaveAttribute("title", /./);
  }
  const archives: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/archive")) archives.push(request.url());
  });
  await page.keyboard.press("Backspace");
  await page.goBack();
  await page.reload();
  await expect(row("Order the desks")).toBeVisible();
  expect(archives).toEqual([]);
});

test("Alt+U marks every notification on the page read, and one that arrived after the page loaded stays unread", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Review the hiring plan");
  await assign("Approve the travel budget");
  await untilInbox(reader, [
    { title: "Approve the travel budget", type: "taskAssignedToYou" },
    { title: "Review the hiring plan", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await expect(row("Approve the travel budget")).toContainText("Unread");
  await expect(row("Review the hiring plan")).toContainText("Unread");

  await assign("Answer the security questionnaire");
  await untilInbox(reader, [
    { title: "Answer the security questionnaire", type: "taskAssignedToYou" },
    { title: "Approve the travel budget", type: "taskAssignedToYou" },
    { title: "Review the hiring plan", type: "taskAssignedToYou" },
  ]);
  const markedAllRead = answered(
    page,
    "POST",
    /^\/api\/v1\/notifications\/read-all$/,
  );
  await page.keyboard.press("Alt+KeyU");

  await expect(row("Answer the security questionnaire")).toContainText(
    "Unread",
  );
  await expect(row("Approve the travel budget")).not.toContainText("Unread");
  await expect(row("Review the hiring plan")).not.toContainText("Unread");
  expect((await markedAllRead).status()).toBe(204);
  await page.reload();
  await expect(row("Answer the security questionnaire")).toContainText(
    "Unread",
  );
  await expect(row("Approve the travel budget")).not.toContainText("Unread");
});

test("Shift+Backspace archives the read notifications and keeps the unread ones", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Sign the vendor contract");
  await assign("Plan the offsite");
  await untilInbox(reader, [
    { title: "Plan the offsite", type: "taskAssignedToYou" },
    { title: "Sign the vendor contract", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await row("Sign the vendor contract").focus();
  await page.keyboard.press("u");
  await expect(row("Sign the vendor contract")).not.toContainText("Unread");
  await page.keyboard.press("Shift+Backspace");
  await expect(row("Sign the vendor contract")).toHaveCount(0);
  await expect(row("Plan the offsite")).toContainText("Unread");

  await page.reload();
  await expect(row("Sign the vendor contract")).toHaveCount(0);
  await expect(row("Plan the offsite")).toContainText("Unread");
});

test("Shift+Backspace archives read task and project update notifications together, moves focus to the unread notice, and Undo brings both back as read", async ({
  page,
}) => {
  const { api, project, reader, assign } = await setUp();
  const suffix = uniqueSuffix();
  await assign("Review the launch checklist");
  const readOutcome = await api.request(createOutcomeRoute, {
    body: { name: `Alpha ${suffix}`, leadTeamId: project.id, teamIds: [] },
  });
  await api.request(createOutcomeUpdateRoute, {
    params: { id: readOutcome.id },
    body: { health: "onTrack", body: `@${reader.user.handle} launch ready.` },
  });
  const unreadOutcome = await api.request(createOutcomeRoute, {
    body: { name: `Beta ${suffix}`, leadTeamId: project.id, teamIds: [] },
  });
  await api.request(createOutcomeUpdateRoute, {
    params: { id: unreadOutcome.id },
    body: { health: "atRisk", body: `@${reader.user.handle} check metrics.` },
  });
  await untilInbox(reader, [
    { title: "Review the launch checklist", type: "taskAssignedToYou" },
  ]);
  await untilNotices(reader, 2);

  const row = await openInbox(page, reader);
  const taskRow = row("Review the launch checklist");
  const readNotice = row(readOutcome.name);
  const unreadNotice = row(unreadOutcome.name);

  await taskRow.focus();
  await page.keyboard.press("u");
  await expect(taskRow).not.toContainText("Unread");

  await readNotice.focus();
  await page.keyboard.press("u");
  await expect(readNotice).not.toContainText("Unread");

  await page.keyboard.press("Shift+Backspace");
  await expect(taskRow).toHaveCount(0);
  await expect(readNotice).toHaveCount(0);
  await expect(unreadNotice).toBeVisible();
  await expect(unreadNotice).toContainText("Unread");
  await expect(unreadNotice).toBeFocused();

  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const status = page.getByRole("status").filter({ has: undo });
  await expect(status).toHaveCount(1);
  await expect(status).toContainText("Archived read notifications");

  await undo.click();
  await expect(taskRow).toBeVisible();
  await expect(taskRow).not.toContainText("Unread");
  await expect(readNotice).toBeVisible();
  await expect(readNotice).not.toContainText("Unread");
  await expect(unreadNotice).toContainText("Unread");

  await page.reload();
  await expect(taskRow).toBeVisible();
  await expect(taskRow).not.toContainText("Unread");
  await expect(readNotice).toBeVisible();
  await expect(readNotice).not.toContainText("Unread");
  await expect(unreadNotice).toContainText("Unread");
});

test("Archive read in the Inbox actions menu works when the tab holds only a read project update", async ({
  page,
}) => {
  const { api, project, reader } = await setUp();
  const suffix = uniqueSuffix();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Gamma ${suffix}`, leadTeamId: project.id, teamIds: [] },
  });
  await api.request(createOutcomeUpdateRoute, {
    params: { id: outcome.id },
    body: { health: "onTrack", body: `@${reader.user.handle} all clear.` },
  });
  await untilNotices(reader, 1);

  const row = await openInbox(page, reader);
  const notice = row(outcome.name);
  await notice.focus();
  await page.keyboard.press("u");
  await expect(notice).not.toContainText("Unread");

  await page.getByRole("button", { name: "Inbox actions" }).click();
  const archive = page.getByRole("menuitem", { name: "Archive read" });
  await expect(archive).toBeEnabled();
  await archive.click();
  await expect(notice).toHaveCount(0);

  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(page.getByRole("status").filter({ has: undo })).toContainText(
    "Archived read notifications",
  );
  await undo.click();
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText("Unread");
});

for (const width of [1280, 390]) {
  test.describe(`Inbox actions at ${width} pixels`, () => {
    test.use({ hasTouch: width === 390, viewport: { width, height: 844 } });

    test("mark the open tab read, archive it and offer Undo", async ({
      page,
    }) => {
      const { reader, assign, commentOnTaskOfReader } = await setUp();
      await assign("Plan the offsite");
      await commentOnTaskOfReader("Check the reservations");
      await untilInbox(reader, [
        { title: "Check the reservations", type: "taskNewComment" },
        { title: "Plan the offsite", type: "taskAssignedToYou" },
      ]);
      const row = await openInbox(page, reader);
      const trigger = page.getByRole("button", { name: "Inbox actions" });
      const mark = page.getByRole("menuitem", { name: "Mark all as read" });
      const archive = page.getByRole("menuitem", { name: "Archive read" });
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      if (width === 390) await trigger.tap();
      else await trigger.click();
      await expect(mark).toContainText("Alt+U");
      await expect(archive).toContainText("Shift+Backspace");
      await expect(archive).toBeDisabled();
      if (width === 390) await mark.tap();
      else await mark.click();
      await expect(row("Plan the offsite")).not.toContainText("Unread");
      await expect(
        page.getByRole("link", { name: "Other 1 unread" }),
      ).toBeVisible();

      if (width === 390) await trigger.tap();
      else await trigger.press("Enter");
      await expect(mark).toBeDisabled();
      if (width === 390) await archive.tap();
      else {
        await expect(archive).toBeFocused();
        await page.keyboard.press("Enter");
      }
      await expect(row("Plan the offsite")).toHaveCount(0);
      await expect(
        page.getByRole("status").filter({ has: undo }),
      ).toContainText("Archived read notifications");
      if (width === 390) await undo.tap();
      else await undo.click();
      await expect(row("Plan the offsite")).toBeVisible();
      await expect(row("Plan the offsite")).not.toContainText("Unread");
    });
  });
}

test.describe("while the test can hold a request", () => {
  test.use({ serviceWorkers: "block" });

  test("twenty quick archives advance the focus, roll back a refusal, and refresh the Inbox once", async ({
    page,
  }) => {
    const { api, project, reader } = await setUp();
    const titles = Array.from(
      { length: 60 },
      (_, index) => `Review item ${index + 1}`,
    );
    for (const title of titles.toReversed()) {
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, assigneeId: reader.user.id },
      });
    }
    await untilInbox(
      reader,
      titles.map((title) => ({ title, type: "taskAssignedToYou" })),
    );
    const notifications = await inboxOf(reader);
    const ids = notifications.slice(0, 20).map(({ id }) => id);
    const refused = ids[9];
    await stopFollowingChanges(page);
    await openInbox(page, reader);
    const links = page
      .getByRole("list", { name: "Notifications" })
      .getByRole("link");
    const row = (title: string) =>
      links.filter({ has: page.getByText(title, { exact: true }) });
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(
      nav.getByRole("link", { name: "Inbox 60 unread" }),
    ).toBeVisible();
    const writes: string[] = [];
    let reads = 0;
    let readsAtLastWrite = -1;
    const list = /\/api\/v1\/notifications\?includeSnoozed=true/;
    const releaseFirst = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const releaseLast = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    await page.route(list, (route) => {
      reads += 1;
      return route.fallback();
    });
    await page.route("**/api/v1/notifications/*/archive", async (route) => {
      const id =
        new URL(route.request().url()).pathname.split("/").at(-2) ?? "";
      writes.push(id);
      if (writes.length === 1) {
        first.resolve();
        await releaseFirst.promise;
      }
      if (writes.length === ids.length) {
        readsAtLastWrite = reads;
        last.resolve();
        await releaseLast.promise;
      }
      if (id === refused) return route.fulfill({ status: 403 });
      await route.fallback();
    });
    try {
      await row("Review item 1").focus();
      for (let index = 0; index < 20; index++)
        await page.keyboard.press("Backspace");
      await first.promise;
      await last.promise;
      await expect.soft(row("Review item 21")).toBeFocused();
      expect.soft(await row("Review item 20").count()).toBe(0);
      releaseFirst.resolve();
      await expect
        .soft(page.getByRole("main").getByRole("alert"))
        .toContainText("Forbidden");
      await expect(row("Review item 10")).toBeVisible();
      expect.soft(await row("Review item 20").count()).toBe(0);
      expect(writes).toEqual(ids);
      expect.soft(readsAtLastWrite).toBe(0);
      const refresh = page.waitForResponse((response) =>
        list.test(response.url()),
      );
      releaseLast.resolve();
      await refresh;
      await expect(
        nav.getByRole("link", { name: "Inbox 41 unread" }),
      ).toBeVisible();
      await expect(links.nth(0)).toContainText("Review item 10");
      await expect(links.nth(1)).toContainText("Review item 21");
      expect(reads).toBe(1);
      await page.keyboard.press("Control+z");
      await expect(row("Review item 20")).toBeVisible();
      await expect(row("Review item 19")).toHaveCount(0);
      await expect(
        nav.getByRole("link", { name: "Inbox 42 unread" }),
      ).toBeVisible();
    } finally {
      releaseFirst.resolve();
      releaseLast.resolve();
    }
  });

  test("two quick archives both stay archived across a reload while the first answer is held", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Renew the domain");
    await assign("Update the status page");
    await assign("Archive the old wiki");
    await untilInbox(reader, [
      { title: "Archive the old wiki", type: "taskAssignedToYou" },
      { title: "Update the status page", type: "taskAssignedToYou" },
      { title: "Renew the domain", type: "taskAssignedToYou" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    const firstSent = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let firstHeld = false;
    await page.route("**/api/v1/notifications/*/archive", async (route) => {
      const response = await route.fetch();
      if (!firstHeld) {
        firstHeld = true;
        firstSent.resolve();
        await releaseFirst.promise;
      }
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await row("Update the status page").focus();
      await page.keyboard.press("Backspace");
      await firstSent.promise;
      await expect(row("Update the status page")).toHaveCount(0);
      await expect(row("Renew the domain")).toBeFocused();
      await page.keyboard.press("Backspace");
      await expect(row("Renew the domain")).toHaveCount(0);
      await expect(row("Archive the old wiki")).toBeFocused();
      await page.reload();
      releaseFirst.resolve();
      await expect(row("Archive the old wiki")).toBeVisible();
      await expect(row("Update the status page")).toHaveCount(0);
      await expect(row("Renew the domain")).toHaveCount(0);
    } finally {
      releaseFirst.resolve();
    }
  });

  test("Undo of an archive whose request is still in flight keeps the notification in the Inbox", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Renew the domain");
    await assign("Update the status page");
    await untilInbox(reader, [
      { title: "Update the status page", type: "taskAssignedToYou" },
      { title: "Renew the domain", type: "taskAssignedToYou" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    const archiveSent = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();
    const order: string[] = [];
    await page.route("**/api/v1/notifications/*/archive", async (route) => {
      order.push("archive:start");
      archiveSent.resolve();
      await releaseArchive.promise;
      const response = await route.fetch();
      order.push("archive:done");
      await route.fulfill({ response });
    });
    await page.route("**/api/v1/notifications/*/restore", async (route) => {
      order.push("restore:start");
      await route.fallback();
    });
    try {
      await row("Update the status page").focus();
      await page.keyboard.press("Backspace");
      await archiveSent.promise;
      await expect(row("Update the status page")).toHaveCount(0);
      await page.keyboard.press("Control+z");
      releaseArchive.resolve();
      await expect(row("Update the status page")).toBeVisible();
      expect(order).toEqual(["archive:start", "archive:done", "restore:start"]);
      await page.reload();
      await expect(row("Update the status page")).toBeVisible();
      await expect(row("Renew the domain")).toBeVisible();
    } finally {
      releaseArchive.resolve();
    }
  });

  test("snooze, mark all as read, and archive read update the list before the server answers", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await assign("Review the chairs");
    await assign("Schedule the delivery");
    await untilInbox(reader, [
      { title: "Schedule the delivery", type: "taskAssignedToYou" },
      { title: "Review the chairs", type: "taskAssignedToYou" },
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    const snooze = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const archive = Promise.withResolvers<void>();
    await page.route(
      /\/api\/v1\/notifications\/[^/?]+(?:\?returnId=true)?$/,
      async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === "PATCH") await snooze.promise;
        else if (path.endsWith("/read-all")) await read.promise;
        else if (path.endsWith("/archive-read")) await archive.promise;
        await route.fallback();
      },
    );
    const delivery = row("Schedule the delivery");
    const chairs = row("Review the chairs");
    const desks = row("Order the desks");
    await delivery.focus();
    try {
      await page.keyboard.press("h");
      await page.getByRole("button", { name: "1 hour" }).click();
      await expect.soft(delivery).toHaveCount(0);
      await expect(chairs).toBeFocused();
      await page.keyboard.press("Alt+KeyU");
      await expect.soft(chairs).not.toContainText("Unread");
      await page.keyboard.press("Shift+Backspace");
      await expect.soft(chairs).toHaveCount(0);
      await expect.soft(desks).toHaveCount(0);
      await expect
        .soft(page.getByRole("link", { name: "Priority", exact: true }))
        .toBeFocused();
    } finally {
      snooze.resolve();
      read.resolve();
      archive.resolve();
    }
    await expect(
      page.getByRole("status").filter({
        has: page.getByRole("button", { name: "Undo", exact: true }),
      }),
    ).toContainText("Archived read notifications");
    await page.keyboard.press("Control+z");
    await expect(chairs).toBeVisible();
    await expect(chairs).not.toContainText("Unread");
    await expect(delivery).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await expect(delivery).toBeVisible();
  });

  test("an earlier Inbox refresh cannot bring back the next archived row", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    await assign("Order the desks");
    await assign("Review the chairs");
    await untilInbox(reader, [
      { title: "Review the chairs", type: "taskAssignedToYou" },
      { title: "Order the desks", type: "taskAssignedToYou" },
    ]);
    await stopFollowingChanges(page);
    const row = await openInbox(page, reader);
    const chairs = row("Review the chairs");
    const desks = row("Order the desks");
    const nav = page.getByRole("navigation", { name: "Main" });
    await expect(
      nav.getByRole("link", { name: "Inbox 2 unread" }),
    ).toBeVisible();
    const oldRead = Promise.withResolvers<Request>();
    const releaseRead = Promise.withResolvers<void>();
    await page.route(
      /\/api\/v1\/notifications\?includeSnoozed=true/,
      async (route) => {
        const response = await route.fetch();
        oldRead.resolve(route.request());
        await releaseRead.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const secondWrite = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    let writes = 0;
    await page.route("**/api/v1/notifications/*/archive", async (route) => {
      if (++writes === 2) {
        secondWrite.resolve();
        await releaseWrite.promise;
      }
      await route.fallback();
    });
    try {
      await chairs.press("Backspace");
      const request = await oldRead.promise;
      const readEnded = Promise.withResolvers<void>();
      const end = (each: Request) => {
        if (each === request) readEnded.resolve();
      };
      page.on("requestfailed", end);
      page.on("requestfinished", end);
      await expect(desks).toBeFocused();
      await page.keyboard.press("Backspace");
      await expect(desks).toHaveCount(0);
      await secondWrite.promise;
      releaseRead.resolve();
      await readEnded.promise;
      await expect(desks).toHaveCount(0);
    } finally {
      releaseRead.resolve();
      releaseWrite.resolve();
    }
    await expect(
      nav.getByRole("link", { name: "Inbox", exact: true }),
    ).toBeVisible();
  });

  for (const previouslyArchived of [1, 2]) {
    const archived =
      previouslyArchived === 1 ? "one notification" : "both notifications";
    test(`Archive read offers Undo for its own changes after another tab archives ${archived}`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      await assign("Review the quote");
      await assign("Confirm the booking");
      await untilInbox(reader, [
        { title: "Confirm the booking", type: "taskAssignedToYou" },
        { title: "Review the quote", type: "taskAssignedToYou" },
      ]);
      const notifications = await inboxOf(reader);
      for (const { id } of notifications)
        await reader.api.request(updateNotificationRoute, {
          params: { id },
          body: { read: true },
        });
      await stopFollowingChanges(page);
      const row = await openInbox(page, reader);
      await expect(row("Confirm the booking")).toBeVisible();
      await expect(row("Review the quote")).toBeVisible();
      await page.getByRole("button", { name: "Inbox actions" }).click();
      for (const { id } of notifications.slice(0, previouslyArchived))
        await reader.api.request(archiveNotificationRoute, { params: { id } });
      await page.getByRole("menuitem", { name: "Archive read" }).click();
      await expect(row("Review the quote")).toHaveCount(0);
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      if (previouslyArchived === 2) {
        await expect(undo).toHaveCount(0);
      } else {
        await undo.click();
        await expect(row("Review the quote")).toBeVisible();
      }
      await expect(row("Confirm the booking")).toHaveCount(0);
    });
  }

  for (const undoWith of ["key", "button", "pending key"] as const) {
    test(`Archive read keeps Undo order with the ${undoWith}`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      await assign("Review the quote");
      const single = await assign("Confirm the booking");
      const expected = [
        { title: single.title, type: "taskAssignedToYou" },
        { title: "Review the quote", type: "taskAssignedToYou" },
      ] as const;
      await untilInbox(reader, [...expected]);
      const [, read] = await inboxOf(reader);
      if (!read) throw new Error("Expected a notification to mark read");
      await reader.api.request(updateNotificationRoute, {
        params: { id: read.id },
        body: { read: true },
      });
      await stopFollowingChanges(page);
      const row = await openInbox(page, reader);
      await expect(row("Review the quote")).toBeVisible();
      const archived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(
        "**/api/v1/notifications/archive-read?*",
        async (route) => {
          const response = await route.fetch();
          archived.resolve();
          await release.promise;
          await route.fulfill({ response });
        },
      );
      await page.keyboard.press("Shift+Delete");
      try {
        await archived.promise;
        await untilInbox(reader, [expected[0]]);
        if (undoWith === "pending key") {
          await page.keyboard.press("Control+z");
        } else {
          await row(single.title).focus();
          await page.keyboard.press("Delete");
        }
      } finally {
        release.resolve();
      }
      if (undoWith !== "pending key") {
        const undo = page.getByRole("button", { name: "Undo", exact: true });
        await expect(
          page.getByRole("status").filter({ has: undo }),
        ).toContainText(`Notification archived · ${single.identifier}`);
        if (undoWith === "button") await undo.click();
        else await page.keyboard.press("Control+z");
        await expect(row(single.title)).toBeVisible();
        await expect(row("Review the quote")).toHaveCount(0);
        await page.keyboard.press("Control+z");
      }
      await untilInbox(reader, [...expected]);
      await expect(row("Review the quote")).toBeVisible();
    });
  }

  test("Shift+Delete queues behind Delete and each Ctrl+Z restores its own archive", async ({
    page,
  }) => {
    const { api, reader, assign } = await setUp();
    await assign("Confirm the renewal");
    const task = await assign("Sign the contract");
    await assign("File the expense report");
    await untilInbox(reader, [
      { title: "File the expense report", type: "taskAssignedToYou" },
      { title: "Sign the contract", type: "taskAssignedToYou" },
      { title: "Confirm the renewal", type: "taskAssignedToYou" },
    ]);
    for (const { id } of await inboxOf(reader)) {
      await reader.api.request(updateNotificationRoute, {
        params: { id },
        body: { read: true },
      });
    }
    const row = await openInbox(page, reader);
    const firstArchived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/v1/notifications/*/archive", async (route) => {
      const archived = await route.fetch();
      firstArchived.resolve();
      await release.promise;
      await route.fulfill({ response: archived });
    });
    await page.route(
      "**/api/v1/notifications/archive-read?*",
      async (route) => {
        const archived = await route.fetch();
        await api.request(createCommentRoute, {
          params: { ref: task.identifier },
          body: { body: "A newer comment" },
        });
        await untilInbox(reader, [
          { title: "Sign the contract", type: "taskNewComment" },
        ]);
        await route.fulfill({ response: archived });
      },
    );
    try {
      await row("File the expense report").focus();
      await page.keyboard.press("Delete");
      await firstArchived.promise;
      await expect(row("File the expense report")).toHaveCount(0);
      await page.keyboard.press("Shift+Delete");
    } finally {
      release.resolve();
    }
    await expect(
      page.getByRole("status").filter({
        has: page.getByRole("button", { name: "Undo", exact: true }),
      }),
    ).toContainText("Archived read notifications");
    await expect(row("Confirm the renewal")).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await expect(row("Sign the contract")).toContainText("A newer comment");
    await expect(row("Sign the contract")).toContainText("Unread");
    await expect(row("Confirm the renewal")).toBeVisible();
    await expect(row("Confirm the renewal")).not.toContainText("Unread");
    await expect(row("File the expense report")).toHaveCount(0);
    await page.keyboard.press("Control+z");
    await expect(row("File the expense report")).toBeVisible();
  });

  for (const status of [204, 403]) {
    test(`Archive read keeps the earlier Undo after a ${status} response`, async ({
      page,
    }) => {
      const { reader, assign } = await setUp();
      const older = await assign("Confirm the booking");
      await assign("Check the reservations");
      await untilInbox(reader, [
        { title: "Check the reservations", type: "taskAssignedToYou" },
        { title: older.title, type: "taskAssignedToYou" },
      ]);
      const [notification] = await inboxOf(reader);
      if (!notification) throw new Error("Expected a notification");
      await reader.api.request(updateNotificationRoute, {
        params: { id: notification.id },
        body: { read: true },
      });
      await stopFollowingChanges(page);
      const row = await openInbox(page, reader);
      const undo = page.getByRole("button", { name: "Undo", exact: true });
      const notice = page.getByRole("status").filter({ has: undo });
      await row(older.title).focus();
      await page.keyboard.press("Delete");
      await expect(notice).toContainText(
        `Notification archived · ${older.identifier}`,
      );
      await page.route("**/api/v1/notifications/archive-read?*", (route) =>
        route.fulfill({ status }),
      );
      const refreshed = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/v1/notifications" &&
          url.searchParams.get("includeSnoozed") === "true"
        );
      });
      await page.keyboard.press("Shift+Backspace");
      await refreshed;
      if (status === 403)
        await expect(page.getByRole("main").getByRole("alert")).toContainText(
          "Forbidden",
        );
      await expect(row("Check the reservations")).toBeVisible();
      await expect(notice).toContainText(
        `Notification archived · ${older.identifier}`,
      );
      await page.keyboard.press("Control+z");
      await expect(row(older.title)).toBeVisible();
    });
  }

  test("Archive read brings back a failed project update, shows the error, and lets Undo restore the archived task", async ({
    page,
  }) => {
    const { api, project, reader, assign } = await setUp();
    const suffix = uniqueSuffix();
    await assign("Prepare the rollout");
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: `Delta ${suffix}`, leadTeamId: project.id, teamIds: [] },
    });
    await api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: { health: "onTrack", body: `@${reader.user.handle} ready.` },
    });
    await untilInbox(reader, [
      { title: "Prepare the rollout", type: "taskAssignedToYou" },
    ]);
    await untilNotices(reader, 1);
    const [notification] = await inboxOf(reader);
    if (!notification) throw new Error("Expected a notification");
    await reader.api.request(updateNotificationRoute, {
      params: { id: notification.id },
      body: { read: true },
    });
    await stopFollowingChanges(page);

    const row = await openInbox(page, reader);
    const taskRow = row("Prepare the rollout");
    const noticeRow = row(outcome.name);
    await noticeRow.focus();
    await page.keyboard.press("u");
    await expect(noticeRow).not.toContainText("Unread");

    await page.route(
      "**/api/v1/outcome-notices/*",
      (route) => {
        if (route.request().method() === "PATCH")
          return route.fulfill({ status: 500 });
        return route.fallback();
      },
      { times: 1 },
    );

    await page.keyboard.press("Shift+Backspace");
    await expect(taskRow).toHaveCount(0);
    await expect(noticeRow).toBeVisible();
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();

    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(page.getByRole("status").filter({ has: undo })).toContainText(
      "Archived read notifications",
    );
    await undo.click();
    await expect(taskRow).toBeVisible();
    await expect(taskRow).not.toContainText("Unread");
    await expect(noticeRow).toBeVisible();
    await expect(noticeRow).not.toContainText("Unread");
  });

  test("marking a visited notification unread stays unread across a reload", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    const task = await assign("Refresh the release notes");
    await untilInbox(reader, [
      { title: "Refresh the release notes", type: "taskAssignedToYou" },
    ]);
    const [notification] = await inboxOf(reader);
    if (!notification) throw new Error("Expected the task notification");
    await reader.api.request(updateNotificationRoute, {
      params: { id: notification.id },
      body: { read: true },
    });

    const row = await openInbox(page, reader);
    const readPath = new RegExp(
      `^/api/v1/tasks/${task.identifier}/notifications/read$`,
    );
    const readStarted = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    await page.route(
      (url) => readPath.test(url.pathname),
      async (route) => {
        readStarted.resolve();
        await releaseRead.promise;
        await route.fallback();
      },
      { times: 1 },
    );

    const read = answered(page, "POST", readPath);
    const unread = markedReadOrUnread(page);
    try {
      await row("Refresh the release notes").click();
      await readStarted.promise;
      await page.goBack();
      await expect(page).toHaveURL("/inbox");
      await expect(row("Refresh the release notes")).not.toContainText(
        "Unread",
      );
      await row("Refresh the release notes").focus();
      await page.keyboard.press("u");
      await expect(row("Refresh the release notes")).toContainText("Unread");
    } finally {
      releaseRead.resolve();
    }
    await read;
    await unread;
    await page.reload();
    await expect(row("Refresh the release notes")).toContainText("Unread");
    await expect
      .poll(async () => (await inboxOf(reader))[0]?.readAt ?? null)
      .toBeNull();
  });

  test("a snooze chosen after another session archived the notification gives the title the focus, unless the person moved it", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    const lift = await assign("Check the lift");
    await expect.poll(() => inboxOf(reader)).toHaveLength(1);
    const [notification] = await inboxOf(reader);
    if (!notification) throw new Error("Expected a notification");
    const params = { id: notification.id };
    const reads = watchReads(page, (request) =>
      request.url().includes("/api/v1/notifications"),
    );
    const row = await openInbox(page, reader);
    const inboxLink = page.getByRole("link", { name: /^Inbox/ });
    const actions = page.getByRole("group", { name: "Notification actions" });
    const { oneHour } = rowActions(page);
    const marked = answered(page, "POST", /\/notifications\/read$/);
    await row(lift.title).click();
    await marked;
    await expect(inboxLink).toHaveAccessibleName("Inbox");
    const archiveUnderSnoozeView = async () => {
      await actions.getByRole("button", { name: "Snooze…" }).press("Enter");
      await expect(oneHour).toBeVisible();
      await reads.settled();
      await reader.api.request(archiveNotificationRoute, { params });
    };

    await archiveUnderSnoozeView();
    await oneHour.click();
    await expect(actions).toBeHidden();
    await expectFocusOn(
      page.getByRole("heading", { name: lift.title, level: 1 }),
    );

    await reader.api.request(restoreNotificationRoute, { params });
    await page.reload();
    await archiveUnderSnoozeView();
    await withHeldRead(
      page,
      new RegExp(`^/api/v1/notifications/${notification.id}$`),
      async (waitForSnooze) => {
        await oneHour.click();
        await waitForSnooze();
        await expect(oneHour).toBeHidden();
        await inboxLink.focus();
      },
    );
    await expect(actions).toBeHidden();
    await expectFocusOn(inboxLink);
  });

  test("going forward to the same task without its notification closes the snooze view for good", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    const lift = await assign("Check the lift");
    await reader.api.request(createCommentRoute, {
      params: { ref: lift.identifier },
      body: { body: lift.identifier },
    });
    const row = await openInbox(page, reader);
    const actions = page.getByRole("group", { name: "Notification actions" });
    const { oneHour } = rowActions(page);
    await row(lift.title).click();
    await page
      .getByRole("main")
      .getByRole("link", { name: new RegExp(`^${lift.identifier}`) })
      .click();
    await expect(actions).toBeHidden();
    await page.goBack();
    await actions.getByRole("button", { name: "Snooze…" }).press("Enter");
    await expect(oneHour).toBeVisible();
    await page.goForward();
    await expectFocusOn(
      page.getByRole("heading", { name: lift.title, level: 1 }),
    );
    await page.goBack();
    await expect(actions).toBeVisible();
    await expect(oneHour).toBeHidden();
  });
});

test.describe("returning to the Inbox while it refreshes", () => {
  test.use({ serviceWorkers: "block" });

  test("Back to Inbox after J and K restores the last row and the list scroll", async ({
    page,
  }) => {
    const { reader, assign } = await setUp();
    const titles = Array.from(
      { length: 18 },
      (_, index) => `Delivery ${index + 1}`,
    );
    for (const title of titles) await assign(title);
    await page.setViewportSize({ width: 1200, height: 440 });
    const row = await openInbox(page, reader);
    const middle = row("Delivery 12");
    const last = row("Delivery 11");
    const scroll = await middle.evaluate((element) => {
      if (!(element instanceof HTMLAnchorElement))
        throw new Error("Expected an Inbox link");
      element.scrollIntoView({ block: "center" });
      const y = window.scrollY;
      element.click();
      return y;
    });
    expect(scroll).toBeGreaterThan(0);
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    await page.route(
      (url) =>
        url.pathname === "/api/v1/notifications" &&
        url.searchParams.get("includeSnoozed") === "true",
      async (route) => {
        if (hold) {
          reading.resolve();
          await release.promise;
        }
        await route.fallback();
      },
    );
    for (const [key, title] of [
      ["j", "Delivery 11"],
      ["j", "Delivery 10"],
      ["k", "Delivery 11"],
    ] as const) {
      await page
        .getByRole("heading", { name: /^Delivery /, level: 1 })
        .waitFor();
      if (key === "k") hold = true;
      await page.keyboard.press(key);
      await expect(
        page.getByRole("heading", { name: title, exact: true, level: 1 }),
      ).toBeVisible();
    }
    try {
      await reading.promise;
      await page.getByRole("link", { name: "Back to Inbox" }).click();
      await expect.soft(last).toBeFocused();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scroll);
    } finally {
      release.resolve();
    }
  });
});

test("bulk Inbox shortcuts send with rows shown even when their menu entries are disabled", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Review the quote");
  await untilInbox(reader, [
    { title: "Review the quote", type: "taskAssignedToYou" },
  ]);
  const row = await openInbox(page, reader);
  const item = row("Review the quote");
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const archive = answered(
    page,
    "POST",
    /^\/api\/v1\/notifications\/archive-read$/,
  );
  await page.keyboard.press("Shift+Backspace");
  expect((await archive).status()).toBe(204);
  await expect(item).toContainText("Unread");
  await expect(undo).toHaveCount(0);

  const mark = answered(page, "POST", /^\/api\/v1\/notifications\/read-all$/);
  await page.keyboard.press("Alt+KeyU");
  expect((await mark).status()).toBe(204);
  await expect(item).not.toContainText("Unread");
  await page.keyboard.press("Shift+Backspace");
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(item).toBeVisible();
  const markAgain = answered(
    page,
    "POST",
    /^\/api\/v1\/notifications\/read-all$/,
  );
  await page.keyboard.press("Alt+KeyU");
  expect((await markAgain).status()).toBe(204);
});

for (const width of [1280, 390]) {
  test(`at ${width} pixels the Priority and Other tabs each list their own notifications, keep the tab in the address, and Alt+U marks only the open tab read`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { reader, assign, commentOnTaskOfReader } = await setUp();
    await assign("Sign the lease");
    await commentOnTaskOfReader("Paint the lobby");
    await untilInbox(reader, [
      { title: "Paint the lobby", type: "taskNewComment" },
      { title: "Sign the lease", type: "taskAssignedToYou" },
    ]);

    const row = await openInbox(page, reader);
    const tabs = page.getByRole("navigation", { name: "Inbox" });
    const priority = tabs.getByRole("link", { name: /^Priority/ });
    const other = tabs.getByRole("link", { name: /^Other/ });
    await expect(priority).toHaveAccessibleName("Priority 1 unread");
    await expect(other).toHaveAccessibleName("Other 1 unread");
    await expect(priority).toHaveAttribute("aria-current", "page");
    await expect(other).not.toHaveAttribute("aria-current");
    const [firstTab, secondTab] = await boxesOf(priority, other);
    expect(firstTab.y).toBe(secondTab.y);
    await expect(row("Sign the lease")).toBeVisible();
    await expect(row("Paint the lobby")).toHaveCount(0);

    await other.press("Enter");
    await expect(page).toHaveURL("/inbox?tab=other");
    await expect(other).toHaveAttribute("aria-current", "page");
    await expect(priority).not.toHaveAttribute("aria-current");
    await expect(other).toBeFocused();
    await expect(row("Sign the lease")).toHaveCount(0);
    await page.keyboard.press("j");
    await expect(row("Paint the lobby")).toBeFocused();

    const markedAllRead = answered(
      page,
      "POST",
      /^\/api\/v1\/notifications\/read-all$/,
    );
    await page.keyboard.press("Alt+KeyU");
    expect((await markedAllRead).status()).toBe(204);
    await expect(other).toHaveAccessibleName("Other");
    await expect(priority).toHaveAccessibleName("Priority 1 unread");
    await page.reload();
    await expect(row("Paint the lobby")).not.toContainText("Unread");

    await page.goBack();
    await expect(page).toHaveURL("/inbox");
    await expect(row("Sign the lease")).toContainText("Unread");
  });
}

test("an empty Priority tab links to the unread notifications in Other, and an empty Other tab says so", async ({
  page,
}) => {
  const { reader, commentOnTaskOfReader } = await setUp();
  await commentOnTaskOfReader("Water the plants");
  await untilInbox(reader, [
    { title: "Water the plants", type: "taskNewComment" },
  ]);

  const row = await openInbox(page, reader);
  const other = page
    .getByRole("navigation", { name: "Inbox" })
    .getByRole("link", { name: /^Other/ });
  await expect(page.getByText("Nothing needs you")).toBeVisible();
  const message = page.getByText(
    "Assignments, hand-offs, mentions and failed checks show up here.",
  );
  const link = page.getByRole("link", { name: "1 unread in Other" });
  await expect(link).toBeVisible();
  const [textBox, linkBox] = await boxesOf(message, link);
  if (!textBox || !linkBox)
    throw new Error("Expected the empty inbox text and link");
  expect(linkBox.y).toBeGreaterThan(textBox.y + textBox.height);
  expect(linkBox.x + linkBox.width / 2).toBeCloseTo(
    textBox.x + textBox.width / 2,
    0,
  );
  await link.click();
  await expect(page).toHaveURL("/inbox?tab=other");
  await expect(other).toBeFocused();
  await row("Water the plants").focus();
  await page.keyboard.press("Backspace");
  await expect(page.getByText("No other notifications")).toBeVisible();
});

test("archiving or snoozing the last row of a tab moves focus to the open tab", async ({
  page,
}) => {
  const { reader, assign, commentOnTaskOfReader } = await setUp();
  await assign("Sign the lease");
  await commentOnTaskOfReader("Paint the lobby");
  await untilInbox(reader, [
    { title: "Paint the lobby", type: "taskNewComment" },
    { title: "Sign the lease", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  const tabs = page.getByRole("navigation", { name: "Inbox" });
  const priority = tabs.getByRole("link", { name: /^Priority/ });
  const other = tabs.getByRole("link", { name: /^Other/ });

  await row("Sign the lease").focus();
  await page.keyboard.press("h");
  const dialog = page.getByRole("dialog", { name: "Snooze until" });
  await dialog.getByRole("button", { name: "1 hour" }).click();
  await expect(dialog).toBeHidden();
  await expect(row("Sign the lease")).toHaveCount(0);
  await expect(priority).toBeFocused();

  await other.click();
  await expect(row("Paint the lobby")).toBeVisible();
  await row("Paint the lobby").focus();
  await page.keyboard.press("Backspace");
  await expect(row("Paint the lobby")).toHaveCount(0);
  await expect(other).toBeFocused();
});

test("an address such as /inbox?tab=priority marks the shown tab as current", async ({
  page,
}) => {
  const { reader } = await setUp();
  await openSignedIn(page, reader.api, "/inbox?tab=priority");
  const tabs = page.getByRole("navigation", { name: "Inbox" });
  const priority = tabs.getByRole("link", { name: /^Priority/ });
  const other = tabs.getByRole("link", { name: /^Other/ });
  await expect(priority).toHaveAttribute("aria-current", "page");
  await expect(other).not.toHaveAttribute("aria-current");

  await page.goto("/inbox?tab=other&extra=1");
  await expect(other).toHaveAttribute("aria-current", "page");
  await expect(priority).not.toHaveAttribute("aria-current");
});

test.describe("while the test can answer the page's requests", () => {
  test.use({ serviceWorkers: "block" });

  test("on an open Inbox page, the light poll and the question for changes each update both counts after a new notification and leave the list alone when nothing changed", async ({
    page,
  }) => {
    const { reader, assign, commentOnTaskOfReader } = await setUp();
    await assign("Sign the lease");
    await untilInbox(reader, [
      { title: "Sign the lease", type: "taskAssignedToYou" },
    ]);

    let listReads = 0;
    page.on("request", (request) => {
      if (
        page.url().endsWith("/inbox") &&
        request.method() === "GET" &&
        request.url().includes("/api/v1/notifications?includeSnoozed=true")
      ) {
        listReads++;
      }
    });

    await page.clock.install();
    const followAgain = await stopFollowingChanges(page);
    await openInbox(page, reader);
    const nav = page.getByRole("navigation", { name: "Main" });
    const tabs = page.getByRole("navigation", { name: "Inbox" });
    const priority = tabs.getByRole("link", { name: /^Priority/ });
    const other = tabs.getByRole("link", { name: /^Other/ });
    await expect(
      nav.getByRole("link", { name: "Inbox 1 unread" }),
    ).toBeVisible();
    await expect(priority).toHaveAccessibleName("Priority 1 unread");
    await expect(other).toHaveAccessibleName("Other");
    const readsAfterOpen = listReads;

    const unchangedPoll = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        response.url().includes("/api/v1/notifications?unreadOnly=true"),
    );
    await page.clock.fastForward(30_000);
    expect((await unchangedPoll).status()).toBe(200);
    expect(listReads).toBe(readsAfterOpen);

    await commentOnTaskOfReader("Paint the lobby");
    await untilInbox(reader, [
      { title: "Paint the lobby", type: "taskNewComment" },
      { title: "Sign the lease", type: "taskAssignedToYou" },
    ]);

    await page.clock.fastForward(30_000);

    await expect(
      nav.getByRole("link", { name: "Inbox 2 unread" }),
    ).toBeVisible();
    await expect(priority).toHaveAccessibleName("Priority 1 unread");
    await expect(other).toHaveAccessibleName("Other 1 unread");
    expect(listReads).toBe(readsAfterOpen + 1);

    const nextAnswer = async (after = 5_000) => {
      const answer = page.waitForResponse(/changesOnly=true/);
      await page.clock.fastForward(after);
      return (await answer).json();
    };
    await followAgain();
    await nextAnswer(60_000);
    await expect.poll(() => listReads).toBe(readsAfterOpen + 2);
    expect(await nextAnswer()).toMatchObject({ changed: false });
    expect(await nextAnswer()).toMatchObject({ changed: false });
    expect(listReads).toBe(readsAfterOpen + 2);

    await commentOnTaskOfReader("Sweep the stairs");
    await expect
      .poll(async () => (await inboxOf(reader)).length, { timeout: 15_000 })
      .toBe(3);
    await page.clock.fastForward(5_000);
    await expect(other).toHaveAccessibleName("Other 2 unread");
    await expect(
      nav.getByRole("link", { name: "Inbox 3 unread" }),
    ).toBeVisible();
  });
});

test.describe("while the server's answer names no tab", () => {
  test.use({ serviceWorkers: "block" });

  test("the Inbox shows one list without tabs, and Alt+U marks all of it read", async ({
    page,
  }) => {
    const { reader, assign, commentOnTaskOfReader } = await setUp();
    await assign("Sign the lease");
    await commentOnTaskOfReader("Paint the lobby");
    await untilInbox(reader, [
      { title: "Paint the lobby", type: "taskNewComment" },
      { title: "Sign the lease", type: "taskAssignedToYou" },
    ]);
    await page.route("**/api/v1/notifications?*", async (route) => {
      const response = await route.fetch();
      const body = NotificationPage.parse(await response.json());
      await route.fulfill({
        response,
        json: {
          ...body,
          data: body.data.map(({ inboxTab, ...item }) => item),
        },
      });
    });

    const row = await openInbox(page, reader);
    await expect(row("Sign the lease")).toContainText("Unread");
    await expect(row("Paint the lobby")).toContainText("Unread");
    await expect(page.getByRole("navigation", { name: "Inbox" })).toHaveCount(
      0,
    );
    await page.keyboard.press("Alt+KeyU");
    await expect(row("Sign the lease")).not.toContainText("Unread");
    await expect(row("Paint the lobby")).not.toContainText("Unread");
  });
});

test.describe("a comment in the Inbox", () => {
  test.use({ serviceWorkers: "block" });

  test("a row shows the latest unread mention and returns to the latest comment as soon as it is marked read", async ({
    page,
  }) => {
    const { api, project, reader, assign } = await setUp();
    const { api: colleague } = await newReader(
      api,
      project,
      "Venue coordinator",
    );
    const task = await assign("Book the venue");
    const row = await openInbox(page, reader);
    const item = row("Book the venue");
    const say = (by: typeof api, body: string) =>
      by.request(createCommentRoute, {
        params: { ref: task.identifier },
        body: { body },
      });
    await say(colleague, `@${reader.user.handle} which venue?`);
    const mention = await say(api, `@${reader.user.handle} which date?`);
    await say(colleague, "Any date works.");
    await untilInbox(reader, [
      { title: "Book the venue", type: "taskNewComment" },
    ]);
    const badge = Promise.withResolvers<void>();
    const badgeWaiting = Promise.withResolvers<void>();
    await page.route(/notifications\?unreadOnly=true&limit=/, async (route) => {
      const response = await route.fetch();
      badgeWaiting.resolve();
      await badge.promise;
      await route.fulfill({ response });
    });
    await page.reload();
    await badgeWaiting.promise;
    await expect(item).toContainText("Ada Admin mentioned you");
    await expect(item).toContainText("which date?");
    await expect(item).not.toContainText("Any date works.");
    await expect(item).toHaveAttribute(
      "href",
      `/tasks/${task.identifier}#comment-${mention.id}`,
    );
    const answer = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    await page.route("**/api/v1/notifications/*", async (route) => {
      writing.resolve();
      await answer.promise;
      await route.fallback();
    });

    await item.focus();
    await page.keyboard.press("KeyU");
    await expect(item).not.toContainText("Unread");
    await expect(item).toContainText("Venue coordinator commented");
    await expect(item).toContainText("Any date works.");
    await writing.promise;
    await assign("Hire the caterer");
    await untilInbox(reader, [
      { title: "Hire the caterer", type: "taskAssignedToYou" },
      { title: "Book the venue", type: "taskNewComment" },
    ]);
    badge.resolve();
    await expect(row("Hire the caterer")).toBeVisible();
    await expect(row("Book the venue")).not.toContainText("Unread");
    const saved = markedReadOrUnread(page);
    answer.resolve();
    await saved;
    await expect(item).not.toContainText("which date?");
  });

  test("the Inbox shows a comment as text without Markdown marks, and an answer saved without that text shows the Markdown", async ({
    page,
  }) => {
    const { api, reader, assign } = await setUp();
    const task = await assign("Order the desks");
    const markdown = "**Ready**, see [the list](https://a.example) and `desks`";
    await api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body: markdown },
    });
    await untilInbox(reader, [
      { title: "Order the desks", type: "taskNewComment" },
    ]);

    const row = await openInbox(page, reader);
    await expect(
      row("Order the desks").getByText("Ready, see the list and desks", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(row("Order the desks")).not.toContainText(/[*`[\]]/);

    await page.route("**/api/v1/notifications?*", async (route) => {
      const response = await route.fetch();
      const body = NotificationPage.parse(await response.json());
      for (const { comment } of body.data) delete comment?.text;
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(row("Order the desks")).toContainText(markdown);
  });
});

for (const { on, use } of [
  { on: "a desktop", use: { viewport: { width: 1440, height: 900 } } },
  {
    on: "a phone",
    use: { hasTouch: true, viewport: { width: 390, height: 844 } },
  },
]) {
  test.describe(`a mention on ${on}`, () => {
    test.use(use);

    async function mentions() {
      const { api, project, reader, assign } = await setUp();
      const say = async (
        ref: string,
        body: string,
        parentId: CommentId | null = null,
        by = api,
      ) =>
        by.request(createCommentRoute, {
          params: { ref },
          body: { body, parentId },
        });
      const follow = async (ref: string) => {
        for (let index = 1; index <= 6; index++)
          await say(ref, `Delivery update ${index}\n\nNothing to do.`);
      };
      return { api, project, reader, assign, say, follow };
    }

    test("opening its notification shows the comment under six later ones, and Back, Backspace and H go on", async ({
      page,
    }) => {
      const { reader, assign, say, follow } = await mentions();
      const at = `@${reader.user.handle}`;
      const plain = await assign("Sweep the stairs");
      const venue = await assign("Book the venue");
      const first = await say(venue.identifier, `${at} Osaka?`);
      await follow(venue.identifier);
      const lamps = await assign("Order lamps");
      const thread = await say(lamps.identifier, "Which lamps?");
      const nested = await say(lamps.identifier, `${at} brass?`, thread.id);
      await follow(lamps.identifier);
      await untilInbox(reader, [
        { title: "Order lamps", type: "taskNewComment" },
        { title: "Book the venue", type: "taskNewComment" },
        { title: "Sweep the stairs", type: "taskAssignedToYou" },
      ]);
      const shows = async (ref: string, id: string) => {
        await expect(page).toHaveURL(`/tasks/${ref}#comment-${id}`);
        await expect(page.locator(`#comment-${id}`)).toBeFocused();
        await expect(page.locator(`#comment-${id}`)).toBeInViewport({
          ratio: 1,
        });
      };

      const row = await openInbox(page, reader);
      await expect(row("Order lamps")).toContainText("mentioned you");
      await row("Order lamps").click();
      await shows(lamps.identifier, nested.id);
      await page.goBack();
      await expect(page).toHaveURL("/inbox");
      await expect(row("Order lamps")).toBeFocused();
      await expect(row("Order lamps")).not.toContainText("mentioned you");
      await expect(row("Book the venue")).toContainText("mentioned you");

      await row("Book the venue").focus();
      await page.keyboard.press("Backspace");
      await expect(row("Book the venue")).toHaveCount(0);
      await rowActions(page).undo.click();
      await expect(row("Book the venue")).toBeFocused();

      await row("Order lamps").click();
      await expect(page).toHaveURL(`/tasks/${lamps.identifier}`);
      await expect(
        page.getByRole("button", { name: "Archive notification" }),
      ).toBeVisible();
      await page.keyboard.press("Backspace");
      await shows(venue.identifier, first.id);
      await page.keyboard.press("h");
      await rowActions(page).oneHour.click();
      await expect(page).toHaveURL(`/tasks/${plain.identifier}`);
      await expect(
        page.getByRole("heading", { name: "Sweep the stairs", level: 1 }),
      ).toBeFocused();
    });

    test("opening its notification unfolds the progress updates that hold it, and a deleted comment leaves the task at its top", async ({
      page,
    }) => {
      const { api, project, reader, assign, say, follow } = await mentions();
      const at = `@${reader.user.handle}`;
      const agent = await api.request(createAgentRoute, {
        body: {
          displayName: "Venue scout",
          handle: reader.user.handle.replace("reader", "scout"),
        },
      });
      await api.request(setProjectMemberRoute, {
        params: { key: project.key, actorId: agent.id },
        body: { role: "member" },
      });
      const scout = await agentApi(agent);
      const venue = await assign("Book the venue");
      const progress = await scout.request(createCommentRoute, {
        params: { ref: venue.identifier },
        body: { body: `${at} two halls are free`, type: "agent_progress" },
      });
      await scout.request(updateCommentRoute, {
        params: { id: progress.id },
        body: { body: "Two halls are free" },
      });
      await follow(venue.identifier);
      const lamps = await assign("Order lamps");
      const gone = await say(lamps.identifier, `${at} brass?`);
      await follow(lamps.identifier);
      await api.request(deleteCommentRoute, { params: { id: gone.id } });
      await untilInbox(reader, [
        { title: "Order lamps", type: "taskNewComment" },
        { title: "Book the venue", type: "taskNewComment" },
      ]);

      const row = await openInbox(page, reader);
      await row("Book the venue").click();
      await expect(page.locator(`#comment-${progress.id}`)).toBeFocused();
      await expect(page.locator(`#comment-${progress.id}`)).toBeInViewport();
      await page.goBack();
      await row("Order lamps").click();
      await expect(page).toHaveURL(`/tasks/${lamps.identifier}`);
      await expect(
        page
          .getByRole("region", { name: "Activity" })
          .getByText("Delivery update 6"),
      ).toBeAttached();
      await expect(
        page.getByRole("heading", { name: "Order lamps", level: 1 }),
      ).toBeInViewport();
    });

    test.describe("answered on the task page", () => {
      test.use({ serviceWorkers: "block" });

      test("it leaves the unread count with the reply, and a mention in another thread stays", async ({
        page,
      }) => {
        const { reader, assign, say } = await mentions();
        const at = `@${reader.user.handle}`;
        const { identifier } = await assign("Book the venue");
        await untilInbox(reader, [
          { title: "Book the venue", type: "taskAssignedToYou" },
        ]);
        const row = await openInbox(page, reader);
        const read = answered(
          page,
          "POST",
          new RegExp(`^/api/v1/tasks/${identifier}/notifications/read$`),
        );
        await row("Book the venue").click();
        await read;
        await page.evaluate(() => {
          document.hasFocus = () => false;
        });
        const timelineHasDate = page.waitForResponse(
          async (response) =>
            response.request().method() === "GET" &&
            new URL(response.url()).pathname ===
              `/api/v1/tasks/${identifier}/timeline` &&
            response.ok() &&
            (await response.text()).includes("which date?"),
          { timeout: 15_000 },
        );
        const place = await say(identifier, `${at} which venue?`);
        const date = await say(identifier, `${at} which date?`);
        const unreadMention = async () => {
          const [item] = await inboxOf(reader);
          return item?.unreadMentionCommentId;
        };
        await expect.poll(unreadMention).toBe(place.id);
        await timelineHasDate;
        await expect(page.getByText("which date?")).toBeVisible();
        await stopFollowingChanges(page);
        const menu = page.getByRole("button", { name: "Open navigation" });
        const link = page
          .getByRole("navigation", { name: "Main" })
          .getByRole("link", { name: /^Inbox/ });
        const count = async (name: string) => {
          if (on === "a phone") await menu.click();
          await expect(link).toHaveAccessibleName(name);
          if (on === "a phone") await page.keyboard.press("Escape");
        };
        const reply = async (index: number, text: string) => {
          await page
            .getByRole("button", { name: /^Reply to / })
            .nth(index)
            .click();
          const editor = page.getByRole("textbox", { name: /^Reply to / });
          await editor.click();
          await page.keyboard.type(text);
          await page.keyboard.press("Control+Enter");
          await expect(editor).toHaveCount(0);
        };
        await count("Inbox 1 unread");
        await reply(0, "Osaka.");
        await expect.poll(unreadMention).toBe(date.id);
        await count("Inbox 1 unread");
        await reply(1, "In May.");
        await count("Inbox");
        expect(await unreadMention()).toBeNull();
      });
    });
  });
}

for (const width of [1280, 390]) {
  test.describe(`on a fresh page ${width} pixels wide`, () => {
    test.use({ serviceWorkers: "block", viewport: { width, height: 800 } });

    async function longTask() {
      const { api, project, reader, assign } = await setUp();
      const { identifier } = await assign("Book the venue");
      const params = { ref: identifier };
      const say = (body: string) =>
        api.request(createCommentRoute, { params, body: { body } });
      const lines = Array.from({ length: 100 }, (_, index) => `Hall ${index}`);
      await say(["![Plan](https://a.example/plan.png)", ...lines].join("\n\n"));
      const update = async () => {
        for (let index = 1; index <= 6; index++) await say(`Update ${index}`);
        await untilInbox(reader, [
          { title: "Book the venue", type: "taskNewComment" },
        ]);
      };
      return { api, project, reader, params, say, update };
    }

    async function opensAt(
      page: Page,
      reader: Reader,
      id: string,
      text: string,
    ) {
      const row = await openInbox(page, reader);
      const reread = Promise.withResolvers<void>();
      let reads = 0;
      page.on("requestfinished", (request) => {
        if (request.url().endsWith("/timeline") && ++reads === 2)
          reread.resolve();
      });
      await page.route(/\/markdown-view-[^/]+\.js$/, async (route) => {
        await reread.promise;
        await route.continue();
      });
      await row("Book the venue").click();
      const target = page.locator(`#comment-${id}`);
      await expect(page.getByText("Hall 99", { exact: true })).toBeAttached();
      await expect(target).toContainText(text);
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport({ ratio: 1 });
      return target;
    }

    test("a mention under a long comment is in view once the texts are there", async ({
      page,
    }) => {
      const { reader, say, update } = await longTask();
      const { id } = await say(`@${reader.user.handle} which hall?`);
      await update();
      const target = await opensAt(page, reader, id, "which hall?");
      const context = page.locator("[data-task-context]");
      await expect(
        page.getByRole("heading", { level: 1 }),
      ).not.toBeInViewport();
      await expect(context).toBeVisible();
      await expect(context).toContainText("Book the venue");
      await expect(context).toHaveAttribute("aria-hidden", "true");
      await expect(context).toBeInViewport({ ratio: 1 });
      const [mention, line] = await boxesOf(target, context);
      expect(mention.y).toBeGreaterThan(line.y + line.height);

      await typeBelowTaskContext(page);
    });

    test("a mention in a hand-off note is in view and focused in the activity", async ({
      page,
    }) => {
      const { api, project, reader, params, update } = await longTask();
      const other = await newReader(api, project);
      const { change } = await api.request(updateTaskRoute, {
        params,
        body: {
          delegateId: other.user.id,
          handoffNote: `@${reader.user.handle} knows the halls`,
        },
      });
      const id = change?.handoff?.id;
      if (!id) throw new Error("The hand-off carries its note");
      await update();
      const note = await opensAt(page, reader, id, "knows the halls");
      await expect(page.getByText("knows the halls")).toHaveCount(1);
      await expect(note).toHaveCount(1);
    });
  });
}

test("opening a notification opens its task and marks it read", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const task = await assign("Migrate the build cache");
  await untilInbox(reader, [
    { title: "Migrate the build cache", type: "taskAssignedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await row("Migrate the build cache").click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Migrate the build cache" }),
  ).toBeVisible();
  await expect
    .poll(async () => (await inboxOf(reader))[0]?.readAt ?? null)
    .not.toBeNull();

  await page.goto("/inbox");
  await expect(row("Migrate the build cache")).toBeVisible();
  await expect(row("Migrate the build cache")).not.toContainText("Unread");
});

test("the Inbox link shows the unread count and drops it once everything is read", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  await assign("Collect the quarterly numbers");
  await assign("Send the board update");
  await untilInbox(reader, [
    { title: "Send the board update", type: "taskAssignedToYou" },
    { title: "Collect the quarterly numbers", type: "taskAssignedToYou" },
  ]);

  await openSignedIn(page, reader.api);
  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Inbox 2 unread" })).toBeVisible();

  await nav.getByRole("link", { name: "Inbox 2 unread" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await page.keyboard.press("Alt+KeyU");
  await expect(
    nav.getByRole("link", { name: "Inbox", exact: true }),
  ).toBeVisible();
});

test.describe("while more unread notifications exist than one page holds", () => {
  test.use({ serviceWorkers: "block" });

  test("the Inbox link shows 99+ unread", async ({ page }) => {
    const { reader } = await setUp();
    await page.route(
      "**/api/v1/notifications?unreadOnly=true&limit=100",
      (route) => route.fulfill({ json: { data: [], nextCursor: "next" } }),
    );

    await openSignedIn(page, reader.api);
    await expect(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: "Inbox 99+ unread" }),
    ).toBeVisible();
  });
});

test("a person subscribes to a task and unsubscribes again, and each choice holds after a reload", async ({
  page,
}) => {
  const { api, project, reader } = await setUp();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Tune the search ranking" },
  });

  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const people = page
    .getByRole("list", { name: "Subscribers" })
    .getByRole("img");
  async function expectSubscribers(names: string[]) {
    await expect(people).toHaveCount(names.length);
    for (const [index, name] of names.entries()) {
      await expect(people.nth(index)).toHaveAccessibleName(name);
    }
  }
  const subscribe = page.getByRole("button", {
    name: "Subscribe",
    exact: true,
  });
  const unsubscribe = page.getByRole("button", { name: "Unsubscribe" });
  await expectSubscribers([admin.displayName]);

  await subscribe.click();
  await expect(unsubscribe).toBeVisible();
  await expectSubscribers([admin.displayName, reader.user.displayName]);
  await page.reload();
  await expect(unsubscribe).toBeVisible();
  await expectSubscribers([admin.displayName, reader.user.displayName]);

  await unsubscribe.click();
  await expect(subscribe).toBeVisible();
  await expectSubscribers([admin.displayName]);
  await page.reload();
  await expect(subscribe).toBeVisible();
  await expectSubscribers([admin.displayName]);
});

test("a preference cell and a channel switch hold after a reload, and a channel that is off keeps its cells", async ({
  page,
}) => {
  const { reader } = await setUp();

  await openSignedIn(page, reader.api, "/settings/account/notifications");
  const grid = page.getByRole("region", { name: "Desktop and mobile" });
  await expect(grid).toContainText(
    "Your Inbox always gets every notification.",
  );
  await expect(grid.getByText("Email")).toHaveCount(0);
  const mentionsOnMobile = grid.getByRole("checkbox", {
    name: "Mentions on Mobile",
  });
  const desktop = grid.getByRole("switch", { name: "Desktop" });
  const assignmentsOnDesktop = grid.getByRole("checkbox", {
    name: "Assignments on Desktop",
  });
  await expect(mentionsOnMobile).toBeChecked();
  await expect(desktop).toBeChecked();

  await mentionsOnMobile.click();
  await expect(mentionsOnMobile).not.toBeChecked();
  await desktop.click();
  await expect(desktop).not.toBeChecked();
  await expect(assignmentsOnDesktop).toBeDisabled();
  await expect(assignmentsOnDesktop).toBeChecked();

  await page.reload();
  await expect(mentionsOnMobile).not.toBeChecked();
  await expect(
    grid.getByRole("checkbox", { name: "Mentions on Desktop" }),
  ).toBeChecked();
  await expect(desktop).not.toBeChecked();
  await expect(grid.getByRole("switch", { name: "Mobile" })).toBeChecked();
  await expect(assignmentsOnDesktop).toBeDisabled();
  await expect(assignmentsOnDesktop).toBeChecked();
  await expect(
    grid.getByRole("checkbox", { name: "Assignments on Mobile" }),
  ).toBeEnabled();
});

test("Inbox shows hand-back and delegation notes on one line, and names finished and canceled status changes", async ({
  page,
}) => {
  const { api, project, reader } = await setUp();
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = statuses.find((status) => status.type === "completed");
  const canceled = statuses.find((status) => status.type === "canceled");
  expect(done).toBeDefined();
  expect(canceled).toBeDefined();
  const beacon = await api.request(createAgentRoute, {
    body: {
      displayName: "Beacon",
      handle: reader.user.handle.replace("reader", "beacon"),
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: beacon.id },
    body: { role: "member" },
  });
  const bot = await agentApi(beacon);

  const { task: handedBack } = await reader.api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Check invoice rounding",
      assigneeId: reader.user.id,
      delegateId: beacon.id,
    },
  });
  await bot.request(updateTaskRoute, {
    params: { ref: handedBack.identifier },
    body: {
      delegateId: null,
      handoffNote: "**Error** or wait?\n\nTwo currencies disagree.",
    },
  });

  const { task: silentHandBack } = await reader.api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Refresh cache headers",
      assigneeId: reader.user.id,
      delegateId: beacon.id,
    },
  });
  await bot.request(updateTaskRoute, {
    params: { ref: silentHandBack.identifier },
    body: { delegateId: null },
  });

  const { task: finished } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Export CSV totals" },
  });
  await bot.request(updateTaskRoute, {
    params: { ref: finished.identifier },
    body: { statusId: done?.id },
  });

  const { task: dropped } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Retire old webhook" },
  });
  await bot.request(updateTaskRoute, {
    params: { ref: dropped.identifier },
    body: { statusId: canceled?.id },
  });

  await untilInbox(reader, [
    { title: "Retire old webhook", type: "taskStatusChanged" },
    { title: "Export CSV totals", type: "taskStatusChanged" },
    { title: "Refresh cache headers", type: "taskReturnedToYou" },
    { title: "Check invoice rounding", type: "taskReturnedToYou" },
  ]);

  const row = await openInbox(page, reader);
  await expect(row("Check invoice rounding")).toContainText(
    "Beacon handed it back to you",
  );
  await expect(row("Check invoice rounding")).toContainText(
    "Error or wait? Two currencies disagree.",
  );
  await expect(row("Refresh cache headers")).toContainText(
    "Beacon handed it back to you",
  );
  await expect(row("Refresh cache headers")).not.toContainText(
    "Error or wait?",
  );

  await page.getByRole("link", { name: /^Other\b/ }).click();
  await expect(row("Export CSV totals")).toContainText(
    "Beacon changed the status · now completed",
  );
  await expect(row("Retire old webhook")).toContainText(
    "Beacon changed the status · now canceled",
  );
});

async function openTaskForComments(page: Page) {
  const { api, project, reader, assign } = await setUp();
  const task = await assign("Check the open task");
  await untilInbox(reader, [{ title: task.title, type: "taskAssignedToYou" }]);
  const path = `/api/v1/tasks/${task.identifier}`;
  const readPath = new RegExp(`^${path}/notifications/read$`);
  const nextRead = () => answered(page, "POST", readPath);
  const inboxLink = page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Inbox", exact: true });
  await page.clock.install();
  const following = changeCheckAnswered(page);
  const initialRead = nextRead();
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  expect((await initialRead).status()).toBe(204);
  await following;
  await expect(inboxLink).toBeVisible();

  const sequences: number[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      readPath.test(new URL(request.url()).pathname)
    ) {
      sequences.push(request.postDataJSON().upToEventSeq);
    }
  });
  const addComment = async (body: string) => {
    const comment = await api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body },
    });
    await expect
      .poll(() => inboxOf(reader))
      .toMatchObject([
        {
          type: "taskNewComment",
          task: { title: task.title },
          comment: { id: comment.id },
        },
      ]);
  };
  const seeComment = async (body: string) => {
    await nextChangeCheck(page);
    await expect(page.getByText(body, { exact: true })).toBeVisible();
  };
  const readAt = async () => (await inboxOf(reader))[0]?.readAt;
  const failCommentRead = async (body: string) => {
    await page.route(
      (url) => readPath.test(url.pathname),
      (route) => route.fulfill({ status: 500, body: "" }),
      { times: 1 },
    );
    const failed = nextRead();
    await addComment(body);
    await seeComment(body);
    expect((await failed).status()).toBe(500);
    const checked = changeCheckAnswered(page);
    await nextChangeCheck(page);
    await checked;
    expect(await readAt()).toBeNull();
    expect(sequences).toEqual([expect.any(Number)]);
  };
  const addUnrelatedTask = () =>
    api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Unrelated activity" },
    });
  return {
    path,
    readPath,
    nextRead,
    inboxLink,
    sequences,
    addComment,
    addUnrelatedTask,
    seeComment,
    readAt,
    failCommentRead,
  };
}

async function withHeldRead(
  page: Page,
  path: RegExp,
  whileHeld: (waitForRead: () => Promise<void>) => Promise<void>,
) {
  let arrived = false;
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => path.test(url.pathname),
    async (route) => {
      arrived = true;
      await release.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await whileHeld(() => expect.poll(() => arrived).toBe(true));
  } finally {
    release.resolve();
  }
}

const focusTask = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("a comment on a focused open task clears its Inbox count", async ({
  page,
}) => {
  const task = await openTaskForComments(page);
  const read = task.nextRead();
  await task.addComment("A new detail");
  await task.seeComment("A new detail");
  await expect.poll(task.readAt).toEqual(expect.any(String));
  expect((await read).status()).toBe(204);
  await expect(task.inboxLink).toBeVisible();
});

test.describe("when a read for the open task is held or fails", () => {
  test.use({ serviceWorkers: "block" });

  test("a second comment is read after the open task's pending read finishes", async ({
    page,
  }) => {
    const task = await openTaskForComments(page);
    await withHeldRead(page, task.readPath, async (waitForRead) => {
      await task.addComment("First held comment");
      await task.seeComment("First held comment");
      await waitForRead();
      await task.addComment("Second held comment");
      await task.seeComment("Second held comment");
      expect(task.sequences).toEqual([expect.any(Number)]);
      expect(await task.readAt()).toBeNull();
    });
    await expect.poll(task.readAt).toEqual(expect.any(String));
    expect(task.sequences).toHaveLength(2);
    expect(task.sequences[1]).toBeGreaterThan(task.sequences[0] ?? -1);
  });

  test("new activity retries a failed read on a focused open task", async ({
    page,
  }) => {
    const task = await openTaskForComments(page);
    await task.failCommentRead("Comment whose read fails");

    const retried = task.nextRead();
    await withHeldRead(page, task.readPath, async (waitForRead) => {
      await task.addComment("Comment after the failure");
      await task.seeComment("Comment after the failure");
      await waitForRead();
      const refreshed = answered(
        page,
        "GET",
        new RegExp(`^${task.path}/timeline$`),
      );
      await task.addUnrelatedTask();
      await focusTask(page);
      expect((await refreshed).ok()).toBe(true);
    });
    await expect.poll(task.readAt).toEqual(expect.any(String));
    expect((await retried).status()).toBe(204);
    await expect(task.inboxLink).toBeVisible();
    expect(task.sequences).toHaveLength(2);
    expect(task.sequences[1]).toBeGreaterThan(task.sequences[0] ?? -1);
  });

  test("returning to the open task retries its failed read for the same activity", async ({
    page,
  }) => {
    const task = await openTaskForComments(page);
    await task.failCommentRead("Retry when returning");

    const retried = task.nextRead();
    await focusTask(page);
    await expect.poll(task.readAt).toEqual(expect.any(String));
    expect((await retried).status()).toBe(204);
    expect(task.sequences).toHaveLength(2);
    expect(task.sequences[1]).toBe(task.sequences[0]);
  });
});

test("opening a task marks its unread notifications read, while hover, Peek, a background tab, manual unread, and snooze keep theirs", async ({
  page,
  context,
}) => {
  const { api, project, reader, assign } = await setUp();
  const opened = await assign("Verify nightly backup");
  const peeked = await assign("Inspect queue lag");
  const snoozed = await assign("Audit key rotation");
  await untilInbox(reader, [
    { title: "Audit key rotation", type: "taskAssignedToYou" },
    { title: "Inspect queue lag", type: "taskAssignedToYou" },
    { title: "Verify nightly backup", type: "taskAssignedToYou" },
  ]);

  const [snoozedItem] = (await inboxOf(reader)).filter(
    (item) => item.task.id === snoozed.id,
  );
  if (!snoozedItem) throw new Error("Expected snoozed notification");
  const snoozeUntil = new Date(Date.now() + 3_600_000).toISOString();
  await reader.api.request(updateNotificationRoute, {
    params: { id: snoozedItem.id },
    body: { snoozedUntilAt: snoozeUntil },
  });

  await openSignedIn(page, reader.api, "/");
  const inboxNav = page.getByRole("navigation", { name: "Main" });
  await expect(
    inboxNav.getByRole("link", { name: "Inbox 2 unread" }),
  ).toBeVisible();

  const peekRow = page.getByRole("link", { name: "Inspect queue lag" });
  await peekRow.hover();
  await peekRow.focus();
  await page.keyboard.press("Space");
  await expect(
    page.getByRole("dialog", { name: `Peek at ${peeked.identifier}` }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    inboxNav.getByRole("link", { name: "Inbox 2 unread" }),
  ).toBeVisible();

  const background = await context.newPage();
  await background.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
  });
  await background.goto(`/tasks/${peeked.identifier}`);
  await expect(
    background.getByRole("heading", { name: "Inspect queue lag" }),
  ).toBeVisible();
  expect(
    (await inboxOf(reader)).find((item) => item.task.id === peeked.id)?.readAt,
  ).toBeNull();
  await background.close();

  let openedVisits = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname ===
        `/api/v1/tasks/${opened.identifier}/notifications/read`
    ) {
      openedVisits += 1;
    }
  });
  const readDone = answered(
    page,
    "POST",
    new RegExp(`^/api/v1/tasks/${opened.identifier}/notifications/read$`),
  );
  await page.getByRole("link", { name: "Verify nightly backup" }).click();
  await readDone;
  await expect(
    inboxNav.getByRole("link", { name: "Inbox 1 unread" }),
  ).toBeVisible();

  const [openedItem] = (await inboxOf(reader)).filter(
    (item) => item.task.id === opened.id,
  );
  if (!openedItem) throw new Error("Expected opened notification");
  expect(openedItem.readAt).not.toBeNull();
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  const other = await context.newPage();
  await other.goto("/inbox");
  const manualRow = other.getByRole("link", { name: "Verify nightly backup" });
  await manualRow.focus();
  const markedUnread = markedReadOrUnread(other);
  await other.keyboard.press("u");
  await markedUnread;
  await expect(manualRow).toContainText("Unread");
  const timelinePath = new RegExp(
    `^/api/v1/tasks/${opened.identifier}/timeline$`,
  );
  await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Unrelated activity" },
  });
  const returned = answered(page, "GET", timelinePath);
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event("focus"));
  });
  await returned;
  expect(openedVisits).toBe(1);
  expect(
    (await inboxOf(reader)).find((item) => item.task.id === opened.id)?.readAt,
  ).toBeNull();
  await page.evaluate(() => {
    document.hasFocus = () => false;
  });
  await api.request(createCommentRoute, {
    params: { ref: opened.identifier },
    body: { body: "Follow-up note" },
  });
  await untilInbox(reader, [
    { title: "Verify nightly backup", type: "taskNewComment" },
    { title: "Audit key rotation", type: "taskAssignedToYou" },
    { title: "Inspect queue lag", type: "taskAssignedToYou" },
  ]);
  await expect(
    other
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox 2 unread" }),
  ).toBeVisible();
  expect(openedVisits).toBe(1);
  expect(
    (await inboxOf(reader)).find((item) => item.task.id === opened.id)?.readAt,
  ).toBeNull();
  const followUpRead = answered(
    page,
    "POST",
    new RegExp(`^/api/v1/tasks/${opened.identifier}/notifications/read$`),
  );
  await page.bringToFront();
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event("focus"));
  });
  await followUpRead;
  await expect(page.getByText("Follow-up note")).toBeVisible();
  expect(
    (await inboxOf(reader)).find((item) => item.task.id === opened.id)?.readAt,
  ).not.toBeNull();
  expect(openedVisits).toBe(2);
  await other.close();

  await page.goto(`/tasks/${snoozed.identifier}`);
  await expect(
    page.getByRole("heading", { name: "Audit key rotation" }),
  ).toBeVisible();
  const afterSnoozed = (await inboxOf(reader)).find(
    (item) => item.task.id === snoozed.id,
  );
  expect(afterSnoozed?.snoozedUntilAt).toBe(snoozeUntil);
  expect(afterSnoozed?.readAt).toBeNull();

  await inboxNav.getByRole("link", { name: /^Inbox\b/ }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Verify nightly backup" }),
  ).not.toContainText("Unread");
  await expect(
    page.getByRole("link", { name: "Inspect queue lag" }),
  ).toContainText("Unread");
});

test.describe(() => {
  test.use({ serviceWorkers: "block" });
  test("a comment arriving between the page timeline load and the visit read stays unread", async ({
    page,
  }) => {
    const { api, reader, assign } = await setUp();
    const task = await assign("Check webhook retries");
    await untilInbox(reader, [
      { title: "Check webhook retries", type: "taskAssignedToYou" },
    ]);

    await openSignedIn(page, reader.api);
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      `**/api/v1/tasks/${task.identifier}/notifications/read`,
      async (route) => {
        arrived.resolve();
        await release.promise;
        await route.continue();
      },
    );
    await page.goto(`/tasks/${task.identifier}`);
    await arrived.promise;
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    await api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body: "New detail after page load" },
    });
    await untilInbox(reader, [
      { title: "Check webhook retries", type: "taskNewComment" },
    ]);
    const readDone = answered(
      page,
      "POST",
      new RegExp(`^/api/v1/tasks/${task.identifier}/notifications/read$`),
    );
    release.resolve();
    await readDone;
    const [item] = await inboxOf(reader);
    expect(item?.type).toBe("taskNewComment");
    expect(item?.readAt).toBeNull();
    await expect(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: "Inbox 1 unread" }),
    ).toBeVisible();
  });
});

test("reopening a cached task after a new comment shows the comment and marks its Inbox row read", async ({
  page,
}) => {
  const { api, reader, assign } = await setUp();
  const task = await assign("Review billing export");
  await untilInbox(reader, [
    { title: "Review billing export", type: "taskAssignedToYou" },
  ]);

  await page.clock.install();
  const followAgain = await stopFollowingChanges(page);
  const row = await openInbox(page, reader);
  let timelineGets = 0;
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname ===
        `/api/v1/tasks/${task.identifier}/timeline`
    ) {
      timelineGets += 1;
    }
  });
  const firstRead = answered(
    page,
    "POST",
    new RegExp(`^/api/v1/tasks/${task.identifier}/notifications/read$`),
  );
  await row("Review billing export").click();
  await firstRead;
  await expect(
    page.getByRole("heading", { name: "Review billing export" }),
  ).toBeVisible();
  expect(timelineGets).toBe(1);

  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Inbox" })
    .click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Updated totals are ready." },
  });
  await untilInbox(reader, [
    { title: "Review billing export", type: "taskNewComment" },
  ]);
  const following = changeCheckAnswered(page);
  await followAgain();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await nextChangeCheck(page);
  await following;
  await expect(row("Review billing export")).toContainText(
    "Updated totals are ready.",
  );
  await expect(row("Review billing export")).toContainText("Unread");

  const secondRead = answered(
    page,
    "POST",
    new RegExp(`^/api/v1/tasks/${task.identifier}/notifications/read$`),
  );
  await row("Review billing export").click();
  await secondRead;
  await expect(page.getByText("Updated totals are ready.")).toBeVisible();
  const [item] = await inboxOf(reader);
  expect(item?.type).toBe("taskNewComment");
  expect(item?.readAt).not.toBeNull();
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox", exact: true }),
  ).toBeVisible();
});

test("bringing a background task tab to the front after a new comment shows the comment and marks it read", async ({
  page,
  context,
}) => {
  const { api, reader, assign } = await setUp();
  const task = await assign("Check export schedule");
  await untilInbox(reader, [
    { title: "Check export schedule", type: "taskAssignedToYou" },
  ]);

  await openSignedIn(page, reader.api);
  const background = await context.newPage();
  await background.addInitScript(() => {
    let state = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
    (window as unknown as { __bringToFront?: () => void }).__bringToFront =
      () => {
        state = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      };
  });
  await background.goto(`/tasks/${task.identifier}`);
  await expect(
    background.getByRole("heading", { name: "Check export schedule" }),
  ).toBeVisible();

  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Moved to 06:00 UTC." },
  });
  await untilInbox(reader, [
    { title: "Check export schedule", type: "taskNewComment" },
  ]);
  expect((await inboxOf(reader))[0]?.readAt).toBeNull();

  const readDone = answered(
    background,
    "POST",
    new RegExp(`^/api/v1/tasks/${task.identifier}/notifications/read$`),
  );
  await background.evaluate(() => {
    (window as unknown as { __bringToFront?: () => void }).__bringToFront?.();
  });
  await readDone;
  await expect(background.getByText("Moved to 06:00 UTC.")).toBeVisible();
  const [item] = await inboxOf(reader);
  expect(item?.type).toBe("taskNewComment");
  expect(item?.readAt).not.toBeNull();
  await expect(
    background
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Inbox", exact: true }),
  ).toBeVisible();
  await background.close();
});

test("Inbox flow shows human assignment and delegation notes", async ({
  page,
}) => {
  const { api, project, reader } = await setUp();
  for (const [title, holder] of [
    ["Review the proof", { assigneeId: reader.user.id }],
    ["Check the layout", { delegateId: reader.user.id }],
  ] as const) {
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        handoffNote: "Check the caption.\n\nCompare the source.",
        ...holder,
      },
    });
  }
  await untilInbox(reader, [
    { title: "Check the layout", type: "taskDelegatedToYou" },
    { title: "Review the proof", type: "taskAssignedToYou" },
  ]);
  const row = await openInbox(page, reader);
  const handoff = page.getByRole("region", {
    name: /^Ada Admin handed this to you/,
  });

  for (const title of ["Review the proof", "Check the layout"]) {
    await expect(row(title)).toContainText("Check the caption.");
    await expect(row(title)).toContainText(
      "Check the caption. Compare the source.",
    );
    await expect(
      row(title).getByText("Check the caption. Compare the source."),
    ).toHaveCSS("white-space", "nowrap");
    await row(title).click();
    await expect(handoff).toContainText("Compare the source.");
    if (title === "Review the proof") {
      await expect(page.getByRole("button", { name: /Give back/ })).toHaveCount(
        0,
      );
    }
    await page.goBack();
  }
});

async function returnedDraft() {
  const { api, project, reader, assign } = await setUp();
  const agent = await api.request(createAgentRoute, {
    body: {
      displayName: "Draft reviewer",
      handle: `review-${reader.user.handle}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const { task } = await reader.api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Check the draft",
      assigneeId: reader.user.id,
      delegateId: agent.id,
    },
  });
  const params = { ref: task.identifier };
  const bot = await agentApi(agent);
  const returnTask = (handoffNote: string) =>
    bot.request(updateTaskRoute, {
      params,
      body: { delegateId: null, handoffNote },
    });
  return { api, reader, assign, agent, task, params, returnTask };
}

async function answerHandoff(page: Page, person: string, note: string) {
  const name = `Give back to ${person}…`;
  await page.getByRole("button", { name }).click();
  const dialog = page.getByRole("dialog", { name });
  await dialog.getByRole("textbox", { name: "Hand-off note" }).fill(note);
  await dialog.getByRole("button", { name: "Give back", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test("Inbox flow Give back opens the next shown snoozed row and Undo restores only the notification", async ({
  page,
}) => {
  const { api, reader, assign, agent, task, params, returnTask } =
    await returnedDraft();
  const awake = await assign("Prepare the release");
  const older = await assign("Prepare the next draft");
  await returnTask("Which heading should we use?");
  await untilInbox(reader, [
    { title: "Check the draft", type: "taskReturnedToYou" },
    { title: "Prepare the next draft", type: "taskAssignedToYou" },
    { title: "Prepare the release", type: "taskAssignedToYou" },
  ]);
  const snoozed = (await inboxOf(reader)).find(
    ({ task }) => task.id === older.id,
  );
  if (!snoozed) throw new Error("Expected a notification to snooze");
  await reader.api.request(updateNotificationRoute, {
    params: { id: snoozed.id },
    body: { snoozedUntilAt: new Date(Date.now() + 3_600_000).toISOString() },
  });
  const row = await openInbox(page, reader);
  await toggleShowSnoozed(page, true);
  await row("Check the draft").click();
  await page.getByRole("button", { name: "Next notification" }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${older.identifier}$`));
  await expect(
    page.getByRole("heading", { name: "Prepare the next draft", level: 1 }),
  ).toBeFocused();
  await page.keyboard.press("k");
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
  await answerHandoff(page, "Draft reviewer", "Use the shorter heading.");
  await expect(page).toHaveURL(new RegExp(`/tasks/${older.identifier}$`));
  const undo = page.getByRole("button", { name: "Undo notification archive" });
  await expect(undo).toBeVisible();

  expect((await inboxOf(reader)).map(({ task }) => task.id)).toEqual([
    older.id,
    awake.id,
  ]);
  await undo.click();
  await expect
    .poll(async () => (await inboxOf(reader)).map(({ task }) => task.id))
    .toEqual([task.id, older.id, awake.id]);
  expect(
    (await api.request(getTaskRoute, { params, query: {} })).delegateId,
  ).toBe(agent.id);
  const secondHandBack = "Ready for a second look.";
  await returnTask(secondHandBack);
  await expect
    .poll(
      async () =>
        (await inboxOf(reader)).find(({ task: item }) => item.id === task.id)
          ?.comment?.excerpt,
    )
    .toBe(secondHandBack);
  await page.goto(`/tasks/${task.identifier}`);
  await answerHandoff(page, "Draft reviewer", "Please check the caption too.");
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.identifier}$`));
  await expect(undo).toHaveCount(0);
  expect((await inboxOf(reader)).map(({ task }) => task.id)).toEqual([
    task.id,
    older.id,
    awake.id,
  ]);
});

async function typeBelowTaskContext(page: Page) {
  const context = page.locator("[data-task-context]");
  const editor = page.getByRole("textbox", { name: "Description" });
  await editor.evaluate((node) => {
    const line = document.querySelector("[data-task-context]");
    if (!line) throw new Error("Expected task context");
    window.scrollBy(
      0,
      node.getBoundingClientRect().top -
        line.getBoundingClientRect().bottom +
        24,
    );
  });
  await expect(context).toBeVisible();
  await editor.evaluate((node) =>
    (node as HTMLElement).focus({ preventScroll: true }),
  );
  await expect
    .poll(async () => {
      const [field, line] = await boxesOf(editor, context);
      return field.y - line.y - line.height;
    })
    .toBeGreaterThanOrEqual(0);
  await page.keyboard.type("Draft");
  await expect(editor).toContainText("Draft");
  await expect
    .poll(() =>
      editor.evaluate((node) => {
        const selection = getSelection();
        const line = document.querySelector("[data-task-context]");
        if (
          !line ||
          !selection?.focusNode ||
          !node.contains(selection.focusNode)
        )
          return -Infinity;
        return (
          selection.getRangeAt(0).getBoundingClientRect().top -
          line.getBoundingClientRect().bottom
        );
      }),
    )
    .toBeGreaterThanOrEqual(0);
}

test("Inbox flow offers Give back to an active person outside a public team", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const giver = await newReader(api, project, "Outside reviewer");
  const team = await api.request(createProjectRoute, {
    body: {
      key: `T${uniqueSuffix().toUpperCase()}`,
      name: "Review team",
      visibility: "public",
    },
  });
  const reader = await newReader(api, team);
  const { task } = await reader.api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Review the release",
      assigneeId: giver.user.id,
    },
  });
  const params = { ref: task.identifier };
  await giver.api.request(updateTaskRoute, {
    params,
    body: {
      delegateId: reader.user.id,
      handoffNote: "Please review the draft.",
    },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await answerHandoff(page, "Outside reviewer", "Ready to publish.");
  expect(
    (await api.request(getTaskRoute, { params, query: {} })).holderId,
  ).toBe(giver.user.id);
});

test.describe("without a service worker", () => {
  test.use({ serviceWorkers: "block" });

  for (const destination of ["the next task", "the Inbox"] as const) {
    test(`Give back focuses ${destination} after the dialog closes`, async ({
      page,
    }) => {
      const { reader, assign, task, returnTask } = await returnedDraft();
      const next =
        destination === "the next task"
          ? await assign("Review the next draft")
          : null;
      await returnTask("Which heading should we use?");
      await untilInbox(reader, [
        { title: task.title, type: "taskReturnedToYou" },
        ...(next
          ? [{ title: next.title, type: "taskAssignedToYou" as const }]
          : []),
      ]);
      await stopFollowingChanges(page);
      const row = await openInbox(page, reader);
      await row(task.title).click();
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route("**/api/v1/notifications/*/archive", async (route) => {
        const response = await route.fetch();
        held.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
      await answerHandoff(page, "Draft reviewer", "Use the shorter heading.");
      await held.promise;
      await expect(
        page.getByRole("button", { name: "Delegate to…" }),
      ).toBeFocused();
      release.resolve();
      await expect(page).toHaveURL(
        next ? `/tasks/${next.identifier}` : "/inbox",
      );
      await expectFocusOn(
        page.getByRole("heading", { name: next?.title ?? "Inbox", level: 1 }),
      );
    });
  }

  for (const outcome of ["saved", "refused"] as const)
    test(`activity arriving during Give back is handled when the action is ${outcome}`, async ({
      page,
    }) => {
      const { api, reader, assign, task, params, returnTask } =
        await returnedDraft();
      const next = await assign("Review the next draft");
      await returnTask("Which heading should we use?");
      const row = await openInbox(page, reader);
      const initialRead = answered(
        page,
        "POST",
        new RegExp(`^/api/v1/tasks/${task.identifier}/notifications/read$`),
      );
      await row(task.title).click();
      await initialRead;
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
        if (route.request().method() !== "PATCH") return route.fallback();
        held.resolve();
        await release.promise;
        if (outcome === "refused")
          return route.fulfill({ status: 403, json: {} });
        await route.fallback();
      });
      try {
        const name = "Give back to Draft reviewer…";
        await page.getByRole("button", { name }).click();
        const dialog = page.getByRole("dialog", { name });
        await dialog
          .getByRole("textbox", { name: "Hand-off note" })
          .fill("Use the shorter heading.");
        await dialog
          .getByRole("button", { name: "Give back", exact: true })
          .click();
        await held.promise;
        await api.request(createCommentRoute, {
          params,
          body: { body: "A new caption" },
        });
        const refreshed = answered(
          page,
          "GET",
          new RegExp(`^/api/v1/tasks/${task.identifier}/timeline$`),
        );
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await refreshed;
        await expect(page.getByText("A new caption")).toBeVisible();
        await untilInbox(reader, [
          { title: task.title, type: "taskNewComment" },
          { title: next.title, type: "taskAssignedToYou" },
        ]);
        expect(
          (await inboxOf(reader)).find((item) => item.task.id === task.id)
            ?.readAt,
        ).toBeNull();
        const resumed =
          outcome === "refused"
            ? answered(
                page,
                "POST",
                new RegExp(
                  `^/api/v1/tasks/${task.identifier}/notifications/read$`,
                ),
              )
            : null;
        release.resolve();
        if (resumed) {
          await resumed;
          await expect(page).toHaveURL(
            new RegExp(`/tasks/${task.identifier}$`),
          );
          expect(
            (await inboxOf(reader)).find((item) => item.task.id === task.id)
              ?.readAt,
          ).not.toBeNull();
        } else {
          await expect(page).toHaveURL(
            new RegExp(`/tasks/${next.identifier}$`),
          );
          expect(
            (await inboxOf(reader)).find((item) => item.task.id === task.id)
              ?.readAt,
          ).toBeNull();
        }
      } finally {
        release.resolve();
      }
    });

  test("Inbox flow Give back archives the opened notification and preserves new unread activity", async ({
    page,
  }) => {
    const { api, reader, assign, task, params, returnTask } =
      await returnedDraft();
    const next = await assign("Review the next draft");
    await returnTask("Which heading should we use?");
    const opened = () =>
      inboxOf(reader).then((rows) =>
        rows.find((row) => row.task.id === task.id),
      );
    await expect
      .poll(async () => (await opened())?.type)
      .toBe("taskReturnedToYou");
    const original = await opened();
    if (!original) throw new Error("Expected the hand-off notification");
    const row = await openInbox(page, reader);
    await row(task.title).click();
    await expect
      .poll(async () => (await opened())?.readAt)
      .toEqual(expect.any(String));
    const archive = answered(
      page,
      "POST",
      /\/api\/v1\/notifications\/[^/]+\/archive$/,
    );
    await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
      if (route.request().method() === "PATCH") {
        await api.request(createCommentRoute, {
          params,
          body: { body: "Please check the caption too." },
        });
        await expect
          .poll(async () => (await opened())?.type)
          .toBe("taskNewComment");
      }
      await route.fallback();
    });
    await answerHandoff(page, "Draft reviewer", "Use the shorter heading.");
    const archived = await archive;
    expect(new URL(archived.url()).pathname).toBe(
      `/api/v1/notifications/${original.id}/archive`,
    );
    expect(archived.ok()).toBe(true);
    await expect(page).toHaveURL(new RegExp(`/tasks/${next.identifier}$`));
    const later = await opened();
    expect(later).toMatchObject({ type: "taskNewComment", readAt: null });
    expect(later?.id).not.toBe(original.id);
  });

  test("Inbox flow confirms a saved Give back when archiving fails and can retry the archive", async ({
    page,
  }) => {
    const { api, reader, assign, task, params, agent, returnTask } =
      await returnedDraft();
    const next = await assign("Review the next draft");
    await returnTask("Which heading should we use?");
    const row = await openInbox(page, reader);
    const archive = "**/api/v1/notifications/*/archive";
    await page.route(archive, (route) =>
      route.fulfill({ status: 403, json: {} }),
    );
    await row(task.title).click();
    await answerHandoff(page, "Draft reviewer", "Use the shorter heading.");
    await expect(
      page.getByRole("alert").filter({
        hasText: "Task given back. The notification could not be archived.",
      }),
    ).toBeVisible();
    expect(
      (await api.request(getTaskRoute, { params, query: {} })).delegateId,
    ).toBe(agent.id);
    expect((await inboxOf(reader)).some((row) => row.task.id === task.id)).toBe(
      true,
    );
    await page.unroute(archive);
    await page
      .getByRole("button", { name: "Archive notification", exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${next.identifier}$`));
  });
});

for (const [width, focus] of [
  [1280, "Next notification"],
  [900, "Next notification"],
  [1280, "Archive notification"],
] as const) {
  test(`${focus} keeps focus when another session archives the last notification at ${width} pixels`, async ({
    page,
    request,
  }) => {
    const { reader, assign } = await setUp();
    const last = await assign("Last review");
    const middle = await assign("Middle review");
    const first = await assign("First review");
    await reader.api.request(createCommentRoute, {
      params: { ref: middle.identifier },
      body: { body: "Review this paragraph.\n\n".repeat(60) },
    });
    await untilInbox(reader, [
      { title: first.title, type: "taskAssignedToYou" },
      { title: middle.title, type: "taskAssignedToYou" },
      { title: last.title, type: "taskAssignedToYou" },
    ]);
    const other = await signedInApi(reader.credentials);
    await page.setViewportSize({ width, height: 720 });
    await page.clock.install();
    const reads = watchReads(page, (request) =>
      request.url().includes("/api/v1/notifications?"),
    );
    const row = await openInbox(page, reader);
    const read = answered(
      page,
      "POST",
      new RegExp(`^/api/v1/tasks/${middle.identifier}/notifications/read$`),
    );
    await row(middle.title).click();
    expect((await read).status()).toBe(204);
    const badge = page.getByRole("link", { name: /^Inbox \d+ unread$/ });
    await expect(badge).toHaveAccessibleName("Inbox 2 unread");
    await reads.settled();
    const remaining = [
      { task: { id: first.id }, readAt: null },
      { task: { id: middle.id }, readAt: expect.any(String) },
    ];
    const rows = await inboxOf(reader);
    expect(rows).toMatchObject([
      ...remaining,
      { task: { id: last.id }, readAt: null },
    ]);
    const target = rows[2];
    if (!target) throw new Error("Expected a last notification");
    const previous = page.getByRole("button", {
      name: "Previous notification",
    });
    const next = page.getByRole("button", { name: "Next notification" });
    const focused = page.getByRole("button", { name: focus, exact: true });
    await expect(previous).toBeEnabled();
    await expect(next).toBeEnabled();
    await previous.focus();
    await page.keyboard.press("Tab");
    await expect(next).toBeFocused();
    if (focus !== "Next notification") await focused.focus();
    await expect(focused).toBeFocused();
    const scroll = await page.evaluate(() => {
      window.scrollTo(0, 480);
      return window.scrollY;
    });
    expect(scroll).toBeGreaterThan(0);
    const { name, value, url } = other.sessionCookie();
    const archive = await request.post(
      archiveNotificationRoute.path.replace("{id}", target.id),
      {
        headers: {
          origin: url,
          cookie: `${name}=${value}`,
          "idempotency-key": idempotencyKey(),
        },
      },
    );
    expect(archive.status()).toBe(204);
    const refresh = async (query: string) => {
      const sent = await page.waitForRequest(
        (request) =>
          request.method() === "GET" &&
          request.url().endsWith(`/api/v1/notifications?${query}`),
      );
      const response = await sent.response();
      if (!response) throw new Error(`No response to ${query}`);
      expect(response.status()).toBe(200);
      return NotificationPage.parse(await response.json());
    };
    const count = refresh("unreadOnly=true&limit=100");
    const list = refresh("includeSnoozed=true&limit=200");
    await page.clock.fastForward(30_000);
    expect(await count).toMatchObject({
      data: [remaining[0]],
      nextCursor: null,
    });
    expect(await list).toMatchObject({ data: remaining, nextCursor: null });
    await expect(badge).toHaveAccessibleName("Inbox 1 unread");
    await expect(next).toBeDisabled();
    await expect(previous).toBeEnabled();
    await expect(page).toHaveURL(`/tasks/${middle.identifier}`);
    expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
    await expectFocusOn(focused);
    if (focus !== "Next notification") return;
    await expect(next).toHaveAttribute("tabindex", "-1");
    for (const key of ["Enter", "Space", "j"]) {
      await page.keyboard.press(key);
      await expect(page).toHaveURL(`/tasks/${middle.identifier}`);
      await expect(next).toBeFocused();
    }
    await page.keyboard.press("Shift+Tab");
    await expect(previous).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`/tasks/${first.identifier}`);
  });
}

test("Inbox flow previous and next stay in the tab and preserve notifications", async ({
  page,
}) => {
  const { reader, assign, commentOnTaskOfReader } = await setUp();
  await assign("Unopened review");
  const older = await assign("First review");
  await commentOnTaskOfReader("Discussion in Other");
  const newer = await assign("Second review");
  for (const task of [older, newer]) {
    await reader.api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: {
        body: Array.from(
          { length: 60 },
          (_, index) => `Paragraph ${index}`,
        ).join("\n\n"),
      },
    });
  }
  await untilInbox(reader, [
    { title: "Second review", type: "taskAssignedToYou" },
    { title: "Discussion in Other", type: "taskNewComment" },
    { title: "First review", type: "taskAssignedToYou" },
    { title: "Unopened review", type: "taskAssignedToYou" },
  ]);
  const discussion = (await inboxOf(reader)).find(
    ({ task }) => task.title === "Discussion in Other",
  );
  if (!discussion) throw new Error("Expected a notification in Other");
  await reader.api.request(updateNotificationRoute, {
    params: { id: discussion.id },
    body: { read: true },
  });
  const readStates = async () =>
    Object.fromEntries(
      (await inboxOf(reader)).map(({ task, readAt }) => [task.title, readAt]),
    );
  const readBefore = await readStates();
  const row = await openInbox(page, reader);
  await row("Second review").click();
  const previous = page.getByRole("button", { name: "Previous notification" });
  const next = page.getByRole("button", { name: "Next notification" });
  await expect(previous).toBeDisabled();

  await next.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${older.identifier}$`));
  await expect(
    page.getByRole("heading", { name: "First review", level: 1 }),
  ).toBeFocused();
  await page.keyboard.press("k");
  await expect(page).toHaveURL(new RegExp(`/tasks/${newer.identifier}$`));
  await expect(
    page.getByRole("heading", { name: "Second review", level: 1 }),
  ).toBeFocused();
  await page.keyboard.press("j");
  await expect(page).toHaveURL(new RegExp(`/tasks/${older.identifier}$`));
  await expect(
    page.getByRole("heading", { name: older.title, exact: true, level: 1 }),
  ).toBeVisible();
  await typeBelowTaskContext(page);
  await expect(page.locator("[data-task-context]")).toContainText(
    `${older.identifier} · First review`,
  );
  await previous.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${newer.identifier}$`));
  await expect.poll(readStates).toEqual({
    ...readBefore,
    "Second review": expect.any(String),
    "First review": expect.any(String),
  });
  await page.goBack();
  await expect(row("Second review")).toBeFocused();
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(
    help.getByRole("listitem").filter({ hasText: "Next notification" }),
  ).toContainText("Task opened from Inbox");
  await expect(
    help.getByRole("listitem").filter({ hasText: "Previous notification" }),
  ).toContainText("Task opened from Inbox");
});

test("Inbox flow archive notices identify the notification and the task", async ({
  page,
}) => {
  const { reader, assign } = await setUp();
  const task = await assign("File the result");
  await untilInbox(reader, [
    { title: "File the result", type: "taskAssignedToYou" },
  ]);
  const row = await openInbox(page, reader);
  await row("File the result").click();
  await page
    .getByRole("button", { name: "Archive notification", exact: true })
    .click();
  const notice = page
    .getByRole("status")
    .filter({ has: rowActions(page).undo });
  await expect(notice).toContainText(
    `Notification archived · ${task.identifier}`,
  );

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page
    .getByRole("menuitem", { name: "Archive task", exact: true })
    .click();
  await expect(notice).toContainText(`Task archived · ${task.identifier}`);
});

test("Inbox flow marks when a task waits for the reader", async ({ page }) => {
  const { api, project, reader } = await setUp();
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = data.find(({ type }) => type === "unstarted");
  if (!status) throw new Error("Expected an unstarted status");
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Approve the cover",
      statusId: status.id,
      assigneeId: reader.user.id,
    },
  });
  await untilInbox(reader, [
    { title: "Approve the cover", type: "taskAssignedToYou" },
  ]);
  const row = await openInbox(page, reader);
  await expect(row("Approve the cover")).toHaveAccessibleName(
    /Waiting for you/,
  );
  await expect(
    row("Approve the cover").getByTitle("Waiting for you"),
  ).toBeVisible();
});
