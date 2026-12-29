import AxeBuilder from "@axe-core/playwright";
import {
  createCommentRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createTaskRoute,
  listNotificationsRoute,
  listOutcomeNoticesRoute,
  problemMediaType,
  problemType,
  updateTaskRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { openSignedIn, openWithoutChanges, signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

const wcagAa = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function untilTasks(reader: Reader, count: number) {
  await expect
    .poll(
      async () =>
        (
          await reader.api.requestAll(listNotificationsRoute, {
            query: { includeSnoozed: "true", limit: 200 },
          })
        ).length,
      { timeout: 15_000 },
    )
    .toBe(count);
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

async function openInbox(page: Page, reader: Reader) {
  await openSignedIn(page, reader.api, "/inbox");
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  return page.getByRole("list", { name: "Notifications" });
}

test.describe("project update notices in Inbox", () => {
  test.use({ serviceWorkers: "block", locale: "en-US", timezoneId: "UTC" });

  test("mention and posted updates interleave with tasks by time, open folded updates with Enter or click, mark read, update the badge, and return focus on Back", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const suffix = uniqueSuffix();
    const outcome = await api.request(createOutcomeRoute, {
      body: {
        name: `Launch ${suffix}`,
        leadTeamId: project.id,
        leadId: reader.user.id,
        teamIds: [],
      },
    });
    const mentionOutcome = await api.request(createOutcomeRoute, {
      body: {
        name: `Migration ${suffix}`,
        leadTeamId: project.id,
        teamIds: [],
      },
    });

    const assign = async (title: string) => {
      const { task } = await api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      });
      await api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        body: { assigneeId: reader.user.id },
      });
      return task;
    };
    const commentOnOwnTask = async (title: string) => {
      const { task } = await reader.api.request(createTaskRoute, {
        body: { projectId: project.id, title },
      });
      await api.request(createCommentRoute, {
        params: { ref: task.identifier },
        body: { body: "Status check" },
      });
      return task;
    };

    const olderPriorityTask = await assign(`Older priority ${suffix}`);
    const olderOtherTask = await commentOnOwnTask(`Older other ${suffix}`);
    await untilTasks(reader, 2);

    const mentionUpdate = await api.request(createOutcomeUpdateRoute, {
      params: { id: mentionOutcome.id },
      body: {
        health: "atRisk",
        body: `Need @${reader.user.handle} sign-off on **schema cutover**.`,
      },
    });
    await api.request(createOutcomeUpdateRoute, {
      params: { id: mentionOutcome.id },
      body: {
        health: "onTrack",
        body: "Later update that folds the earlier mention.",
      },
    });
    const postedUpdate = await api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: {
        health: "onTrack",
        body: "Milestone one shipped on schedule.",
      },
    });
    await untilNotices(reader, 2);

    const newerPriorityTask = await assign(`Newer priority ${suffix}`);
    const newerOtherTask = await commentOnOwnTask(`Newer other ${suffix}`);
    await untilTasks(reader, 4);

    const list = await openInbox(page, reader);
    const inboxNavLink = page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: /^Inbox/ });
    await expect(inboxNavLink).toContainText("5 unread");

    const priorityRows = list.getByRole("link");
    await expect(priorityRows).toHaveCount(3);
    await expect(priorityRows.nth(0)).toContainText(newerPriorityTask.title);
    await expect(priorityRows.nth(1)).toContainText(mentionOutcome.name);
    await expect(priorityRows.nth(1)).toContainText("At risk");
    await expect(priorityRows.nth(1)).toContainText(
      "Ada Admin mentioned you in an update",
    );
    await expect(priorityRows.nth(1)).toContainText(
      "sign-off on schema cutover.",
    );
    await expect(priorityRows.nth(1)).toContainText("Unread");
    await expect(priorityRows.nth(2)).toContainText(olderPriorityTask.title);

    await priorityRows.nth(0).focus();
    await page.keyboard.press("j");
    await expect(priorityRows.nth(1)).toBeFocused();
    await page.keyboard.press("j");
    await expect(priorityRows.nth(2)).toBeFocused();
    await page.keyboard.press("k");
    await expect(priorityRows.nth(1)).toBeFocused();

    const markedRead = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(
      `/project/${mentionOutcome.id}#project-update-${mentionUpdate.id}`,
    );
    expect((await markedRead).status()).toBe(200);
    await expect(inboxNavLink).toContainText("4 unread");

    const targetArticle = page.locator(`#project-update-${mentionUpdate.id}`);
    await expect(targetArticle).toBeVisible();
    await expect(targetArticle).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Earlier updates" }),
    ).toHaveAttribute("aria-expanded", "true");

    await page.goBack();
    await expect(page).toHaveURL("/inbox");
    const returnedMention = list.getByRole("link", {
      name: new RegExp(mentionOutcome.name),
    });
    await expect(returnedMention).toBeFocused();
    await expect(returnedMention).not.toContainText("Unread");

    await returnedMention.click();
    await expect(page).toHaveURL(
      `/project/${mentionOutcome.id}#project-update-${mentionUpdate.id}`,
    );
    await page.reload();
    await expect(targetArticle).toBeVisible();
    await expect(targetArticle).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Earlier updates" }),
    ).toHaveAttribute("aria-expanded", "true");

    await page.goto("/inbox");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

    await page.getByRole("link", { name: /^Other\b/ }).click();
    const otherRows = list.getByRole("link");
    await expect(otherRows).toHaveCount(3);
    await expect(otherRows.nth(0)).toContainText(newerOtherTask.title);
    await expect(otherRows.nth(1)).toContainText(outcome.name);
    await expect(otherRows.nth(1)).toContainText("On track");
    await expect(otherRows.nth(1)).toContainText("Ada Admin posted an update");
    await expect(otherRows.nth(1)).toContainText(
      "Milestone one shipped on schedule.",
    );
    await expect(otherRows.nth(2)).toContainText(olderOtherTask.title);

    const markedPostedRead = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await otherRows.nth(1).click();
    await expect(page).toHaveURL(
      `/project/${outcome.id}#project-update-${postedUpdate.id}`,
    );
    expect((await markedPostedRead).status()).toBe(200);
    await expect(
      page.locator(`#project-update-${postedUpdate.id}`),
    ).toBeFocused();
    await page.goBack();
    await expect(
      list.getByRole("link", { name: new RegExp(outcome.name) }),
    ).toBeFocused();
  });

  test("only-notice Inbox counts Other on empty Priority, supports read/unread/archive/undo by keyboard and mouse, ignores H, marks all in tab, and keeps notices on Archive read", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const suffix = uniqueSuffix();
    const ledProject = await api.request(createOutcomeRoute, {
      body: {
        name: `Harbor ${suffix}`,
        leadTeamId: project.id,
        leadId: reader.user.id,
        teamIds: [],
      },
    });
    await api.request(createOutcomeUpdateRoute, {
      params: { id: ledProject.id },
      body: { health: "offTrack", body: "Blocked on vendor review." },
    });
    await untilNotices(reader, 1);

    await openSignedIn(page, reader.api, "/inbox");
    await expect(page.getByText("Nothing needs you")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "1 unread in Other" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: /^Inbox$/ }),
    ).toBeVisible();

    const mentionProject = await api.request(createOutcomeRoute, {
      body: {
        name: `Compass ${suffix}`,
        leadTeamId: project.id,
        teamIds: [],
      },
    });
    await api.request(createOutcomeUpdateRoute, {
      params: { id: mentionProject.id },
      body: {
        health: "atRisk",
        body: `@${reader.user.handle} check rollout metrics.`,
      },
    });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Verify alerts ${suffix}`,
        assigneeId: reader.user.id,
      },
    });
    await untilNotices(reader, 2);
    await untilTasks(reader, 1);

    await page.reload();
    const list = page.getByRole("list", { name: "Notifications" });
    const noticeLink = list.getByRole("link", {
      name: new RegExp(mentionProject.name),
    });
    const taskLink = list.getByRole("link", { name: new RegExp(task.title) });
    const inboxNavLink = page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: /^Inbox/ });
    await expect(inboxNavLink).toContainText("2 unread");

    await noticeLink.focus();
    const readPatch = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await page.keyboard.press("u");
    expect((await readPatch).status()).toBe(200);
    await expect(noticeLink).not.toContainText("Unread");
    await expect(inboxNavLink).toContainText("1 unread");

    const unreadPatch = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await page.keyboard.press("u");
    expect((await unreadPatch).status()).toBe(200);
    await expect(noticeLink).toContainText("Unread");
    await expect(inboxNavLink).toContainText("2 unread");

    await page.keyboard.press("h");
    await expect(
      page.getByRole("dialog", { name: "Snooze until" }),
    ).toHaveCount(0);

    const archivePatch = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await page.keyboard.press("Backspace");
    expect((await archivePatch).status()).toBe(200);
    await expect(noticeLink).toHaveCount(0);
    await expect(taskLink).toBeFocused();
    await expect(
      page.getByRole("status").filter({ hasText: "Notification archived" }),
    ).toBeVisible();

    const restorePatch = answered(
      page,
      "PATCH",
      /^\/api\/v1\/outcome-notices\/[^/]+$/,
    );
    await page.keyboard.press("Control+z");
    expect((await restorePatch).status()).toBe(200);
    await expect(noticeLink).toBeVisible();
    await expect(noticeLink).toBeFocused();

    await noticeLink.hover();
    await list
      .getByRole("button", { name: `Actions for ${mentionProject.name}` })
      .click();
    await expect(page.getByRole("menuitem")).toHaveText([
      "Mark as readU",
      "ArchiveBackspace",
    ]);
    await page.getByRole("menuitem", { name: "Mark as read" }).click();
    await expect(noticeLink).not.toContainText("Unread");

    await noticeLink.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Mark as unread" }).click();
    await expect(noticeLink).toContainText("Unread");

    await noticeLink.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Archive" }).click();
    await expect(noticeLink).toHaveCount(0);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(noticeLink).toBeVisible();
    await expect(noticeLink).toBeFocused();

    await taskLink.focus();
    await page.keyboard.press("h");
    await page
      .getByRole("dialog", { name: "Snooze until" })
      .getByRole("button", { name: "1 hour" })
      .click();
    await expect(taskLink).toHaveCount(0);
    await expect(noticeLink).toBeFocused();
    const undoStatus = page
      .getByRole("status")
      .filter({ has: page.getByRole("button", { name: "Undo" }) });
    await expect(undoStatus).toContainText(`Snoozed ${task.identifier}`);

    const heldArchive = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();
    await page.route("**/api/v1/outcome-notices/*", async (route) => {
      if (route.request().method() === "PATCH") {
        heldArchive.resolve();
        await releaseArchive.promise;
      }
      await route.fallback();
    });
    await page.keyboard.press("Backspace");
    await heldArchive.promise;
    await expect(undoStatus).toHaveCount(0);
    releaseArchive.resolve();
    await page.unroute("**/api/v1/outcome-notices/*");
    await expect(undoStatus).toContainText(
      `Notification archived · ${mentionProject.name}`,
    );
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(noticeLink).toBeVisible();
    await page.keyboard.press("Control+z");
    await expect(taskLink).toBeVisible();

    await page.getByRole("button", { name: "Inbox actions" }).click();
    await page.getByRole("menuitem", { name: /Mark all as read/ }).click();
    await expect(noticeLink).not.toContainText("Unread");
    await expect(taskLink).not.toContainText("Unread");
    await expect(
      page.getByRole("link", { name: /^Other 1 unread$/ }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Inbox actions" }).click();
    await page.getByRole("menuitem", { name: /Archive read/ }).click();
    await expect(taskLink).toHaveCount(0);
    await expect(noticeLink).toBeVisible();

    await page.getByRole("link", { name: /^Other\b/ }).click();
    const postedLink = list.getByRole("link", {
      name: new RegExp(ledProject.name),
    });
    await expect(postedLink).toContainText("Unread");
    const readAllOther = answered(
      page,
      "POST",
      /^\/api\/v1\/outcome-notices\/read-all$/,
    );
    await page.keyboard.press("Alt+u");
    expect((await readAllOther).status()).toBe(204);
    await expect(postedLink).not.toContainText("Unread");
  });

  test("when project notices fail to load, tasks still show and work with Try again, and 404 shows no error", async ({
    page,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const suffix = uniqueSuffix();
    const outcome = await api.request(createOutcomeRoute, {
      body: { name: `Beacon ${suffix}`, leadTeamId: project.id, teamIds: [] },
    });
    await api.request(createOutcomeUpdateRoute, {
      params: { id: outcome.id },
      body: { health: "onTrack", body: `@${reader.user.handle} ready.` },
    });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Check queue ${suffix}`,
        assigneeId: reader.user.id,
      },
    });
    await untilNotices(reader, 1);
    await untilTasks(reader, 1);

    await page.route("**/api/v1/outcome-notices", (route) =>
      route.fulfill({
        status: 500,
        contentType: problemMediaType,
        json: { type: problemType("internal"), title: "Error", status: 500 },
      }),
    );

    await openWithoutChanges(page, reader.api, "/inbox");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    const list = page.getByRole("list", { name: "Notifications" });
    const taskLink = list.getByRole("link", { name: new RegExp(task.title) });
    await expect(taskLink).toBeVisible();
    const alert = page.getByRole("alert").filter({
      hasText: "Project updates could not load.",
    });
    await expect(alert).toBeVisible();

    await taskLink.focus();
    const taskMarkedRead = answered(
      page,
      "PATCH",
      /^\/api\/v1\/notifications\/[^/]+$/,
    );
    const failedRefresh = answered(page, "GET", /^\/api\/v1\/outcome-notices$/);
    await page.keyboard.press("u");
    expect((await taskMarkedRead).status()).toBe(200);
    expect((await failedRefresh).status()).toBe(500);
    await expect(taskLink).not.toContainText("Unread");

    await page.unroute("**/api/v1/outcome-notices");
    const retried = answered(page, "GET", /^\/api\/v1\/outcome-notices$/);
    await alert.getByRole("button", { name: "Try again" }).click();
    expect((await retried).status()).toBe(200);
    await expect(alert).toHaveCount(0);
    const noticeLink = list.getByRole("link", {
      name: new RegExp(outcome.name),
    });
    await expect(noticeLink).toBeVisible();

    await page.route("**/api/v1/outcome-notices", (route) =>
      route.fulfill({
        status: 500,
        contentType: problemMediaType,
        json: { type: problemType("internal"), title: "Error", status: 500 },
      }),
    );
    const failedPoll = answered(page, "GET", /^\/api\/v1\/outcome-notices$/);
    await page.clock.fastForward("00:30");
    expect((await failedPoll).status()).toBe(500);
    await expect(alert).toHaveCount(0);
    await expect(noticeLink).toBeVisible();
    await page.unroute("**/api/v1/outcome-notices");

    await page.route("**/api/v1/outcome-notices", (route) =>
      route.fulfill({
        status: 404,
        contentType: problemMediaType,
        json: {
          type: problemType("not-found"),
          title: "Not found",
          status: 404,
        },
      }),
    );
    await page.reload();
    await expect(taskLink).toBeVisible();
    await expect(
      list.getByRole("link", { name: new RegExp(outcome.name) }),
    ).toHaveCount(0);
    await expect(alert).toHaveCount(0);
  });

  test("390 px touch has 44 px targets and no horizontal scroll, and axe finds no WCAG 2.2 AA violations in light or dark theme", async ({
    browser,
  }) => {
    const { api, project } = await workspace();
    const reader = await newReader(api, project);
    const suffix = uniqueSuffix();
    for (const [health, name] of [
      ["onTrack", `Alpha ${suffix}`],
      ["atRisk", `Beta ${suffix}`],
      ["offTrack", `Gamma ${suffix}`],
    ] as const) {
      const outcome = await api.request(createOutcomeRoute, {
        body: { name, leadTeamId: project.id, teamIds: [] },
      });
      await api.request(createOutcomeUpdateRoute, {
        params: { id: outcome.id },
        body: {
          health,
          body: `@${reader.user.handle} update for ${name} with a longer line that wraps cleanly on narrow screens.`,
        },
      });
    }
    await untilNotices(reader, 3);

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      serviceWorkers: "block",
      locale: "en-US",
      timezoneId: "UTC",
    });
    const page = await context.newPage();
    try {
      const list = await openInbox(page, reader);
      const row = list.getByRole("link", {
        name: new RegExp(`Gamma ${suffix}`),
      });
      const actionsButton = list.getByRole("button", {
        name: `Actions for Gamma ${suffix}`,
      });
      await expect(row).toBeVisible();
      await expectNoHorizontalScroll(page);

      const [rowBox, buttonBox] = await boxesOf(row, actionsButton);
      expect(rowBox.height).toBeGreaterThanOrEqual(44);
      expect(buttonBox.width).toBeGreaterThanOrEqual(44);
      expect(buttonBox.height).toBeGreaterThanOrEqual(44);

      await actionsButton.tap();
      const menuItems = page.getByRole("menuitem");
      await expect(menuItems).toHaveCount(2);
      for (const box of await menuItems.evaluateAll((els) =>
        els.map((el) => el.getBoundingClientRect().height),
      )) {
        expect(box).toBeGreaterThanOrEqual(44);
      }
      await page.keyboard.press("Escape");

      for (const viewport of [
        { width: 390, height: 844 },
        { width: 1280, height: 844 },
      ]) {
        await page.setViewportSize(viewport);
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          const { violations } = await new AxeBuilder({ page })
            .setLegacyMode()
            .withTags(wcagAa)
            .analyze();
          expect(violations, `${viewport.width}px ${colorScheme}`).toEqual([]);
        }
      }
    } finally {
      await context.close();
    }
  });
});

test("offline shows saved project notices read-only and never shows one person's notices to another", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(
    browserName === "firefox",
    "Playwright's Firefox cannot take the service worker offline.",
  );
  const { api, project } = await workspace();
  const alice = await newReader(api, project);
  const bob = await newReader(api, project);
  const suffix = uniqueSuffix();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Secret ${suffix}`, leadTeamId: project.id, teamIds: [] },
  });
  await api.request(createOutcomeUpdateRoute, {
    params: { id: outcome.id },
    body: { health: "atRisk", body: `@${alice.user.handle} private update.` },
  });
  await untilNotices(alice, 1);

  await page.goto("/sign-in");
  await expect
    .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
    .toBe(true);
  await signIn(page, alice.credentials);

  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  const list = page.getByRole("list", { name: "Notifications" });
  const aliceNotice = list.getByRole("link", {
    name: new RegExp(outcome.name),
  });
  await expect(aliceNotice).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const cache = await caches.open("resolay-api-2");
        const keys = await cache.keys();
        return keys.some(
          (k) => new URL(k.url).pathname === "/api/v1/outcome-notices",
        );
      }),
    )
    .toBe(true);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "You're offline. Showing saved data." }),
  ).toBeVisible();
  await expect(aliceNotice).toBeVisible();

  await aliceNotice.focus();
  await page.keyboard.press("u");
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "You're offline. This change was not saved." }),
  ).toBeVisible();
  await expect(aliceNotice).toContainText("Unread");

  await setWorkerOffline(context, false);
  await openWorkspaceMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL("/sign-in");

  await signIn(page, bob.credentials);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: /^Inbox/ })
    .click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(page.getByText(outcome.name)).toHaveCount(0);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(page.getByText(outcome.name)).toHaveCount(0);
  await setWorkerOffline(context, false);
});
