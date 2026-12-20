import {
  createCommentRoute,
  createTaskRoute,
  listNotificationsRoute,
  type NotificationType,
  updateTaskRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { admin } from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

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
  return { api, project, reader, assign };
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

function markedReadOrUnread(page: Page) {
  return answered(page, "PATCH", /^\/api\/v1\/notifications\/[^/]+$/);
}

async function openInbox(page: Page, reader: Reader) {
  await signIn(page, reader.credentials);
  await page.goto("/inbox");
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

  await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Please add the laptop setup step." },
  });
  await untilInbox(reader, [
    { title: "Draft the onboarding guide", type: "taskNewComment" },
  ]);
  await page.reload();
  await expect(item).toContainText("Ada Admin commented");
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

test("H then 1 hour hides the notification, Show snoozed reveals its wake time by keyboard and hides it again when turned off, and Unsnooze brings it back", async ({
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

  const display = page.getByRole("button", { name: "Display options" });
  const showSnoozed = page.getByRole("menuitemcheckbox", {
    name: "Show snoozed",
  });
  await page.keyboard.press("Shift+Tab");
  await expect(display).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(showSnoozed).toBeFocused();
  await expect(showSnoozed).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("Space");
  await expect(display).toBeFocused();
  await expect(badges).toContainText("Snoozed until");

  await display.click();
  await expect(showSnoozed).toHaveAttribute("aria-checked", "true");
  await showSnoozed.click();
  await expect(badges).toHaveCount(0);
  await display.click();
  await expect(showSnoozed).toHaveAttribute("aria-checked", "false");
  await showSnoozed.click();
  await expect(badges).toContainText("Snoozed until");

  await badges.focus();
  await page.keyboard.press("h");
  await dialog.getByRole("button", { name: "Unsnooze" }).click();
  await expect(badges).not.toContainText("Snoozed until");
  await display.click();
  await expect(showSnoozed).toHaveAttribute("aria-checked", "true");
  await showSnoozed.click();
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

  await signIn(page, reader.credentials);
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

    await signIn(page, reader.credentials);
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

  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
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

  await signIn(page, reader.credentials);
  await page.goto("/settings/notifications");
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
