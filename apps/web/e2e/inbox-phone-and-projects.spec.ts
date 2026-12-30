import AxeBuilder from "@axe-core/playwright";
import type { Browser } from "@playwright/test";
import {
  createAgentRoute,
  createCommentRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  deleteOutcomeUpdateRoute,
  listNotificationsRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", locale: "en-US", timezoneId: "UTC" });

async function untilInboxCount(
  reader: Awaited<ReturnType<typeof newReader>>,
  count: number,
) {
  await expect
    .poll(async () => {
      const page = await reader.api.request(listNotificationsRoute, {
        query: { includeSnoozed: "true", limit: 200 },
      });
      return page.data.length;
    })
    .toBe(count);
}

async function openPhoneContext(browser: Browser, time?: Date) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    locale: "en-US",
    timezoneId: "UTC",
  });
  const page = await context.newPage();
  if (time) await page.clock.install({ time });
  return { context, page };
}

test("Inbox row question wraps to two lines on a 390 px touch screen without shifting, and stays single-line when wide", async ({
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const suffix = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `hearth-${suffix}`,
      displayName: "Hearth",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const agentClient = await agentApi(agent);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Plan staging window",
      assigneeId: reader.user.id,
      delegateId: agent.id,
    },
  });
  const question =
    "Can we switch the staging database migration to Thursday at 10:00 or should we hold until Friday morning?";
  await agentClient.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId: null, handoffNote: question },
  });
  await untilInboxCount(reader, 1);

  const { context, page } = await openPhoneContext(browser);
  try {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let intercepted = false;
    await page.route(
      /\/api\/v1\/notifications\?includeSnoozed=true/,
      async (route) => {
        if (!intercepted) {
          intercepted = true;
          const response = await route.fetch();
          held.resolve();
          await release.promise;
          await route.fulfill({ response });
          return;
        }
        await route.continue();
      },
    );
    const opening = openSignedIn(page, reader.api, "/inbox");
    await held.promise;
    const header = page.locator("header").first();
    const main = page.getByRole("main");
    await expect(main).toBeVisible();
    const [heldHeader, heldMain] = await boxesOf(header, main);

    release.resolve();
    await opening;
    const list = page.getByRole("list", { name: "Notifications" });
    const snippet = list.getByText(question);
    await expect(snippet).toBeVisible();
    await expectNoHorizontalScroll(page);

    const [loadedHeader, loadedMain] = await boxesOf(header, main);
    expect(loadedHeader.y).toBe(heldHeader.y);
    expect(loadedHeader.height).toBe(heldHeader.height);
    expect(loadedMain.y).toBe(heldMain.y);

    const narrowStyle = await snippet.evaluate((el) => {
      const style = getComputedStyle(el);
      const lineHeight = parseFloat(style.lineHeight);
      const rect = el.getBoundingClientRect();
      return {
        height: rect.height,
        lineHeight,
        clamp: style.webkitLineClamp,
        whiteSpace: style.whiteSpace,
      };
    });
    expect(narrowStyle.clamp).toBe("2");
    expect(narrowStyle.height).toBeGreaterThan(narrowStyle.lineHeight * 1.4);
    expect(narrowStyle.height).toBeLessThanOrEqual(
      narrowStyle.lineHeight * 2.4,
    );

    await page.setViewportSize({ width: 1280, height: 844 });
    const wideStyle = await snippet.evaluate((el) => {
      const style = getComputedStyle(el);
      const lineHeight = parseFloat(style.lineHeight);
      const rect = el.getBoundingClientRect();
      return {
        height: rect.height,
        lineHeight,
        whiteSpace: style.whiteSpace,
      };
    });
    expect(wideStyle.whiteSpace).toBe("nowrap");
    expect(wideStyle.height).toBeLessThanOrEqual(wideStyle.lineHeight * 1.3);
  } finally {
    await context.close();
  }
});

test("finished tasks say now completed or now canceled in Inbox regardless of newest notification, once for screen readers", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = statuses.find((s) => s.type === "completed");
  const canceled = statuses.find((s) => s.type === "canceled");
  if (!done || !canceled) throw new Error("Expected terminal statuses");

  const { task: finished } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Ship nightly backup" },
  });
  await api.request(updateTaskRoute, {
    params: { ref: finished.identifier },
    body: { statusId: done.id },
  });
  await api.request(createCommentRoute, {
    params: { ref: finished.identifier },
    body: { body: "Backup checksum verified." },
  });

  const { task: dropped } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Legacy export job" },
  });
  await api.request(updateTaskRoute, {
    params: { ref: dropped.identifier },
    body: { statusId: canceled.id },
  });
  await api.request(createCommentRoute, {
    params: { ref: dropped.identifier },
    body: { body: `@${reader.user.handle} no longer needed.` },
  });
  await untilInboxCount(reader, 2);

  await openSignedIn(page, reader.api, "/inbox");
  const mentionRow = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: /Legacy export job/ });
  await expect(mentionRow).toContainText("· now canceled");
  const mentionName = await mentionRow.textContent();
  expect(mentionName?.match(/now canceled/g)).toHaveLength(1);

  await page.getByRole("link", { name: /^Other\b/ }).click();
  const commentRow = page
    .getByRole("list", { name: "Notifications" })
    .getByRole("link", { name: /Ship nightly backup/ });
  await expect(commentRow).toContainText("· now completed");
  const commentName = await commentRow.textContent();
  expect(commentName?.match(/now completed/g)).toHaveLength(1);
});

test("Snooze on 390 px touch offers Later today with times, matches keyboard and button, blocks past times, and uses 44 px buttons", async ({
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Review staging deploy",
      assigneeId: reader.user.id,
    },
  });
  await untilInboxCount(reader, 1);

  const tomorrow = new Date(Date.now() + 2 * 86_400_000);
  const year = tomorrow.getUTCFullYear();
  const month = tomorrow.getUTCMonth();
  const day = tomorrow.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  const isoDay = `${year}-${pad(month + 1)}-${pad(day)}`;
  const morning = new Date(Date.UTC(year, month, day, 7, 0, 0));
  const later = new Date(Date.UTC(year, month, day, 10, 0, 0));
  const nextDay = new Date(Date.UTC(year, month, day + 1, 9, 0, 0));
  const nextMonday = new Date(
    Date.UTC(year, month, day + (7 - ((morning.getUTCDay() + 6) % 7)), 9, 0, 0),
  );
  const dayTime = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });

  const { context, page } = await openPhoneContext(browser, morning);
  try {
    await openSignedIn(page, reader.api, "/inbox");
    const list = page.getByRole("list", { name: "Notifications" });
    await list.getByRole("button", { name: `Actions for ${task.title}` }).tap();
    await page.getByRole("menuitem", { name: /Snooze/ }).tap();

    const dialog = page.getByRole("dialog", { name: "Snooze until" });
    await expect(dialog).toBeVisible();
    const buttonChoices = async () =>
      dialog.locator("button").evaluateAll((buttons) =>
        buttons.map((b) => ({
          text: b.textContent?.trim() ?? "",
          height: b.getBoundingClientRect().height,
        })),
      );

    const fromMenu = await buttonChoices();
    expect(fromMenu.map((b) => b.text)).toEqual([
      "1 hour8:00 AM",
      "Later today10:00 AM",
      `Tomorrow${dayTime.format(nextDay)}`,
      `Next week${dayTime.format(nextMonday)}`,
      "Snooze",
    ]);
    for (const button of fromMenu) {
      expect(button.height).toBeGreaterThanOrEqual(44);
    }

    const input = dialog.getByLabel("Date and time");
    await expect(input).toHaveAttribute("min", `${isoDay}T07:01`);
    await input.fill(`${isoDay}T06:00`);
    await dialog.getByRole("button", { name: "Snooze", exact: true }).tap();
    await expect(dialog).toBeVisible();
    expect(
      await input.evaluate((el) => (el as HTMLInputElement).validity.valid),
    ).toBe(false);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await list.getByRole("link", { name: new RegExp(task.title) }).focus();
    await page.keyboard.press("h");
    await expect(dialog).toBeVisible();
    const fromKey = await buttonChoices();
    expect(fromKey.map((b) => b.text)).toEqual(fromMenu.map((b) => b.text));

    await dialog.getByRole("button", { name: /Later today/ }).tap();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => {
        const res = await reader.api.request(listNotificationsRoute, {
          query: { includeSnoozed: "true", limit: 200 },
        });
        const at = res.data.find((n) => n.task.id === task.id)?.snoozedUntilAt;
        return at ? Math.abs(Date.parse(at) - later.getTime()) < 60_000 : false;
      })
      .toBe(true);
  } finally {
    await context.close();
  }

  const { context: staleContext, page: stalePage } = await openPhoneContext(
    browser,
    new Date(Date.UTC(year, month, day, 14, 59, 0)),
  );
  try {
    await openSignedIn(stalePage, reader.api, "/inbox");
    await stalePage.getByRole("button", { name: "Display options" }).tap();
    await stalePage
      .getByRole("menuitemcheckbox", { name: "Show snoozed" })
      .tap();
    await stalePage.keyboard.press("Escape");
    const list = stalePage.getByRole("list", { name: "Notifications" });
    await list.getByRole("button", { name: `Actions for ${task.title}` }).tap();
    await stalePage.getByRole("menuitem", { name: /Snooze/ }).tap();
    const dialog = stalePage.getByRole("dialog", { name: "Snooze until" });
    await dialog.getByRole("button", { name: "Unsnooze" }).tap();
    await expect(dialog).toBeHidden();

    await list.getByRole("button", { name: `Actions for ${task.title}` }).tap();
    await stalePage.getByRole("menuitem", { name: /Snooze/ }).tap();
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: /Later today/ }),
    ).toContainText("5:59 PM");

    await stalePage.clock.fastForward("03:01:00");
    await dialog.getByRole("button", { name: /Later today/ }).tap();
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Choose a future date and time."),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: /Later today/ }),
    ).toHaveCount(0);
    const oneHour = dialog.getByRole("button", { name: /1 hour/ });
    const shownTime = await oneHour.locator("time").getAttribute("datetime");
    expect(shownTime).toBeTruthy();

    const beforeSend = await reader.api.request(listNotificationsRoute, {
      query: { includeSnoozed: "true", limit: 200 },
    });
    expect(
      beforeSend.data.find((n) => n.task.id === task.id)?.snoozedUntilAt,
    ).toBeNull();

    await oneHour.tap();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => {
        const res = await reader.api.request(listNotificationsRoute, {
          query: { includeSnoozed: "true", limit: 200 },
        });
        return res.data.find((n) => n.task.id === task.id)?.snoozedUntilAt;
      })
      .toBe(shownTime);
  } finally {
    await staleContext.close();
  }

  const { context: lateContext, page: latePage } = await openPhoneContext(
    browser,
    new Date(Date.UTC(year, month, day, 16, 0, 0)),
  );
  try {
    await openSignedIn(latePage, reader.api, "/inbox");
    await latePage.getByRole("button", { name: "Display options" }).tap();
    await latePage
      .getByRole("menuitemcheckbox", { name: "Show snoozed" })
      .tap();
    await latePage.keyboard.press("Escape");
    const list = latePage.getByRole("list", { name: "Notifications" });
    await list.getByRole("button", { name: `Actions for ${task.title}` }).tap();
    await latePage.getByRole("menuitem", { name: /Snooze/ }).tap();
    const dialog = latePage.getByRole("dialog", { name: "Snooze until" });
    await expect(
      dialog.getByRole("button", { name: /Later today/ }),
    ).toHaveCount(0);
    const unsnoozeBox = await dialog
      .getByRole("button", { name: "Unsnooze" })
      .boundingBox();
    expect(unsnoozeBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  } finally {
    await lateContext.close();
  }
});

test("a phone keeps notification actions in sight when Inbox opens a mention", async ({
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project, "Jules Reed");
  const { task: oldest } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Update the visitor map",
      assigneeId: reader.user.id,
    },
  });
  await untilInboxCount(reader, 1);
  const { task: next } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Order new trail signs",
      assigneeId: reader.user.id,
    },
  });
  await untilInboxCount(reader, 2);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Review the garden trail",
      description: Array.from(
        { length: 16 },
        (_, i) => `Section ${i + 1} needs a review before the trail opens.`,
      ).join("\n\n"),
    },
  });
  const mention = await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: `@${reader.user.handle} the east gate is ready to open.` },
  });
  await untilInboxCount(reader, 3);

  const { context, page } = await openPhoneContext(browser);
  try {
    await openSignedIn(page, reader.api, "/inbox");
    await page.getByRole("link", { name: /Review the garden trail/ }).tap();
    await expect(page).toHaveURL(
      `/tasks/${task.identifier}#comment-${mention.id}`,
    );
    const comment = page.locator(`#comment-${mention.id}`);
    await expect(comment).toBeFocused();
    await expect(comment).toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    const bar = page.getByRole("group", { name: "Inbox navigation" });
    const archive = bar.getByRole("button", { name: "Archive notification" });
    const snooze = bar.getByRole("button", { name: "Snooze…" });
    const previous = bar.getByRole("button", { name: "Previous notification" });
    const forward = bar.getByRole("button", { name: "Next notification" });
    const back = bar.getByRole("link", { name: "Back to Inbox" });
    for (const control of [archive, snooze]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    for (const name of ["Archive notification", "Snooze…"]) {
      await expect(page.getByRole("button", { name, exact: true })).toHaveCount(
        1,
      );
    }
    await expect(archive).toHaveAttribute(
      "aria-keyshortcuts",
      "Backspace Delete",
    );
    await expect(snooze).toHaveAttribute("aria-keyshortcuts", "H");
    await expect(archive).toHaveAttribute(
      "title",
      "Archive notification (Backspace or Delete)",
    );
    await expect(snooze).toHaveAttribute("title", "Snooze notification (H)");

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expectNoHorizontalScroll(page);
      const row = [back, archive, snooze, previous, forward] as const;
      for (const control of row) {
        await expect(control).toBeInViewport({ ratio: 1 });
      }
      const controls = await boxesOf(...row);
      let right = 0;
      for (const box of controls) {
        expect(box.y).toBe(controls[0].y);
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(right);
        right = box.x + box.width;
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const { violations } = await new AxeBuilder({ page })
      .include('[aria-label="Inbox navigation"]')
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .setLegacyMode()
      .options({ resultTypes: ["violations"] })
      .analyze();
    expect(violations).toEqual([]);

    const refusal = "This notification could not be archived.";
    await page.route(
      "**/api/v1/notifications/*/archive",
      (route) =>
        route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: { type: "about:blank", status: 403, title: refusal },
        }),
      { times: 1 },
    );
    const before = await boxesOf(archive, snooze);
    await archive.tap();
    await expect(
      page.getByRole("alert").filter({ hasText: refusal }),
    ).toBeInViewport({ ratio: 1 });
    await expect(comment).toBeInViewport();
    expect(await boxesOf(archive, snooze)).toEqual(before);

    await snooze.tap();
    await page
      .getByRole("dialog", { name: "Snooze until" })
      .getByRole("button", { name: /^Tomorrow/ })
      .tap();
    await expect(page).toHaveURL(`/tasks/${next.identifier}`);
    await expect(
      page.getByRole("heading", { name: next.title, level: 1 }),
    ).toBeFocused();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(page.getByRole("status").filter({ has: undo })).toContainText(
      `Snoozed ${task.identifier}`,
    );
    await forward.tap();
    await expect(page).toHaveURL(`/tasks/${oldest.identifier}`);
    await previous.tap();
    await expect(page).toHaveURL(`/tasks/${next.identifier}`);

    await archive.tap();
    await expect(page).toHaveURL(`/tasks/${oldest.identifier}`);
    await expect(page.getByRole("status").filter({ has: undo })).toContainText(
      `Notification archived · ${next.identifier}`,
    );
    await undo.tap();
    await untilInboxCount(reader, 3);
  } finally {
    await context.close();
  }
});

test("answering from phone Inbox opens the next notification at the top while direct #comment links still scroll", async ({
  browser,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const suffix = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `watch-${suffix}`,
      displayName: "Watch",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const agentClient = await agentApi(agent);

  const { task: nextTask } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "TLS certificate renewal",
      assigneeId: reader.user.id,
    },
  });
  for (let i = 0; i < 12; i++) {
    await api.request(createCommentRoute, {
      params: { ref: nextTask.identifier },
      body: { body: `Log entry ${i}\n\nMore details for line ${i}.` },
    });
  }
  const mention = await api.request(createCommentRoute, {
    params: { ref: nextTask.identifier },
    body: {
      body: `FYI @${reader.user.handle} **renewal completed**.\n\n\`\`\`\ncert-expiry: 2027-03-28\n\`\`\``,
    },
  });
  for (let i = 0; i < 6; i++) {
    await api.request(createCommentRoute, {
      params: { ref: nextTask.identifier },
      body: { body: `Follow-up check ${i}\n\nVerified ingress ${i}.` },
    });
  }

  const { task: questionTask } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Approve Thursday slot",
      assigneeId: reader.user.id,
      delegateId: agent.id,
    },
  });
  await agentClient.request(updateTaskRoute, {
    params: { ref: questionTask.identifier },
    body: { delegateId: null, handoffNote: "Is Thursday 10:00 good?" },
  });
  await untilInboxCount(reader, 2);

  const { context, page } = await openPhoneContext(browser);
  try {
    await openSignedIn(page, reader.api, "/inbox");
    const list = page.getByRole("list", { name: "Notifications" });
    await list.getByRole("link", { name: /Approve Thursday slot/ }).tap();
    await page.getByRole("button", { name: "Give back to Watch…" }).tap();
    const dialog = page.getByRole("dialog", { name: "Give back to Watch…" });
    await dialog.getByLabel("Hand-off note").fill("Thursday 10:00 works.");
    await dialog.getByRole("button", { name: "Give back", exact: true }).tap();

    await expect(page).toHaveURL(
      `/tasks/${nextTask.identifier}#comment-${mention.id}`,
    );
    const comment = page.locator(`#comment-${mention.id}`);
    const bar = page.locator("[data-notification-bar]");
    const topBar = page.locator("header").first();
    const back = bar.getByRole("link", { name: "Back to Inbox" });
    const previousButton = bar.getByRole("button", {
      name: "Previous notification",
    });
    const nextButton = bar.getByRole("button", { name: "Next notification" });
    await expect(comment.locator("strong")).toHaveText("renewal completed");
    await expect(comment.locator("pre")).toContainText("cert-expiry");
    await expect(comment).toBeFocused();
    await expect(comment).toBeInViewport();
    await expect(bar).toBeInViewport();
    await expect(back).toBeInViewport();
    await expect(previousButton).toBeInViewport();
    await expect(nextButton).toBeInViewport();
    await expect(
      bar.getByRole("button", { name: "Archive notification" }),
    ).toBeInViewport();
    await expect(bar.getByRole("button", { name: "Snooze…" })).toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    const [topBox, barBox, backBox, prevBox, nextBox, commentBox] =
      await boxesOf(topBar, bar, back, previousButton, nextButton, comment);
    expect(barBox.y).toBeGreaterThanOrEqual(topBox.y + topBox.height - 1);
    expect(Math.abs(backBox.y - prevBox.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(prevBox.y - nextBox.y)).toBeLessThanOrEqual(2);
    expect(barBox.height).toBeLessThanOrEqual(60);
    expect(commentBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);
    expect(commentBox.y - (barBox.y + barBox.height)).toBeLessThanOrEqual(24);

    await back.tap();
    await expect(page).toHaveURL("/inbox");

    await page.setViewportSize({ width: 1280, height: 844 });
    await list.getByRole("link", { name: /TLS certificate renewal/ }).click();
    await expect(page).toHaveURL(`/tasks/${nextTask.identifier}`);
    await expect(page.locator("[data-notification-bar]")).toHaveCount(0);
    await expect(
      page.getByRole("group", { name: "Notification actions" }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("Create more keeps Status and Priority, clears title, description and due date, and resets Status when switching teams", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const first = await api.request(createProjectRoute, {
    body: { key: `A${suffix}`, name: `Alpha ${suffix}` },
  });
  const second = await api.request(createProjectRoute, {
    body: { key: `B${suffix}`, name: `Beta ${suffix}` },
  });
  const reader = await newReader(api, first);
  await api.request(setProjectMemberRoute, {
    params: { key: second.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Release ${suffix}`,
      leadTeamId: first.id,
      teamIds: [second.id],
    },
  });

  await openSignedIn(page, reader.api, `/project/${outcome.id}`);
  await expect(
    page.getByRole("heading", { name: outcome.name, level: 1 }),
  ).toBeVisible();
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  const title = dialog.getByLabel("Title");
  const description = dialog.getByRole("textbox", { name: "Description" });
  const status = propertyChip(dialog, "Status");
  const priority = propertyChip(dialog, "Priority");
  const due = dialog.getByLabel("Due date");
  const teamSelect = dialog.getByRole("combobox", { name: "Team" });
  const projectSelect = dialog.getByRole("combobox", { name: "Project" });

  await chooseFromChip(status, "Todo");
  await chooseFromChip(priority, "High");
  await title.fill("First release task");
  await description.fill("Verify migration script.");
  await due.fill("2027-03-15");
  await dialog.getByRole("button", { name: "Create more" }).click();

  await expect(
    dialog.getByRole("status").filter({ hasText: "Created " }),
  ).toBeVisible();
  await expect(title).toHaveValue("");
  await expect(description).toBeEmpty();
  await expect(due).toHaveValue("");
  await expect(status).toHaveAccessibleName("Status: Todo");
  await expect(priority).toHaveAccessibleName("Priority: High");
  await expect(teamSelect).toHaveValue(first.id);
  await expect(projectSelect).toHaveValue(outcome.id);

  await teamSelect.selectOption(second.id);
  await expect(status).toHaveAccessibleName(/^Status: Default/);
  await expect(priority).toHaveAccessibleName("Priority: High");
});

test("Projects list reads the latest update on demand via click or Enter and returns focus on Escape", async ({
  page,
}) => {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: { key: `P${suffix}`, name: `Platform ${suffix}` },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Audit ${suffix}`, leadTeamId: team.id, teamIds: [] },
  });
  const firstUpdate = await api.request(createOutcomeUpdateRoute, {
    params: { id: outcome.id },
    body: {
      health: "atRisk",
      body: "Waiting on **hardware** sign-off before rollout.",
    },
  });

  const updateRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes(`/outcomes/${outcome.id}/updates`))
      updateRequests.push(req.url());
  });

  await openSignedIn(page, api, "/projects");
  const healthButton = page.getByRole("button", {
    name: new RegExp(`^At risk · .+, latest update for ${outcome.name},`),
  });
  await expect(healthButton).toBeVisible();
  expect(updateRequests).toHaveLength(0);

  await healthButton.click();
  const popover = page.getByRole("dialog", {
    name: `Latest update for ${outcome.name}`,
  });
  await expect(popover).toBeVisible();
  await expect(popover).toContainText(
    "Waiting on hardware sign-off before rollout.",
  );
  await expect(popover.locator("time")).toBeVisible();
  expect(updateRequests).toHaveLength(1);
  expect(page.url()).toMatch(/\/projects$/);

  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(healthButton).toBeFocused();

  await api.request(deleteOutcomeUpdateRoute, {
    params: { id: outcome.id, updateId: firstUpdate.id },
    headers: { "if-match": `"${firstUpdate.version}"` },
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/outcomes/${outcome.id}/updates*`,
    async (route) => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    },
  );

  await page.keyboard.press("Enter");
  await held.promise;
  await expect(popover).toBeVisible();
  await expect(popover).toContainText("Loading update…");
  await expect(popover).not.toContainText(
    "Waiting on hardware sign-off before rollout.",
  );
  release.resolve();
  await expect(popover).toContainText("No updates yet.");
  await page.unroute(`**/api/v1/outcomes/${outcome.id}/updates*`);

  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(healthButton).toBeFocused();

  await api.request(createOutcomeUpdateRoute, {
    params: { id: outcome.id },
    body: { health: "onTrack", body: "Hardware arrived today." },
  });
  await page.keyboard.press("Enter");
  await expect(popover).toContainText("Hardware arrived today.");
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(healthButton).toBeFocused();

  await setWorkerOffline(page.context(), true);
  await page.keyboard.press("Enter");
  await expect(popover).toContainText(
    "Connect to the internet to see this update.",
  );
  await expect(popover).not.toContainText("Hardware arrived today.");
  await page.keyboard.press("Escape");
  await setWorkerOffline(page.context(), false);
});
