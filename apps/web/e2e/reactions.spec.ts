import AxeBuilder from "@axe-core/playwright";
import {
  archiveOutcomeRoute,
  createAgentRoute,
  createCommentRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  ReactionEmoji,
  setCommentReactionRoute,
  setOutcomeUpdateReactionRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, answered, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const wcag = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function setup() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `X${suffix}`,
      name: `Signals ${suffix}`,
      visibility: "private",
    },
  });
  const alice = await newReader(api, team, `Alice ${suffix}`);
  const bob = await newReader(api, team, `Bob ${suffix}`);
  const agent = await api.request(createAgentRoute, {
    body: {
      displayName: `Bot ${suffix}`,
      handle: `bot${suffix.toLowerCase()}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const botApi = await agentApi(agent);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: `Reaction task ${suffix}` },
  });
  const comment = await alice.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "First discussion comment" },
  });
  const reply = await bob.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Reply in thread", parentId: comment.id },
  });
  const progress = await botApi.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Checked all files", type: "agent_progress" },
  });
  const deleted = await bob.api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Soon gone" },
  });
  await bob.api.request(deleteCommentRoute, { params: { id: deleted.id } });
  await alice.api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: {
      assigneeId: bob.user.id,
      handoffNote: "Please take this over",
    },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Outcome ${suffix}`, leadTeamId: team.id },
  });
  const update = await api.request(createOutcomeUpdateRoute, {
    params: { id: outcome.id },
    body: { health: "onTrack", body: "Milestone ready for review" },
  });
  return {
    api,
    team,
    alice,
    bob,
    task,
    comment,
    reply,
    progress,
    deleted,
    outcome,
    update,
  };
}

const card = (page: Page, id: string) => page.locator(`#comment-${id}`);
const addButton = (scope: Locator) =>
  scope.getByRole("button", { name: "Add reaction", exact: true });

async function holdFirstReaction(page: Page, path: RegExp) {
  let release!: () => void;
  let markArrived!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });
  await page.route(
    path,
    async (route) => {
      markArrived();
      await blocked;
      await route.continue();
    },
    { times: 1 },
  );
  return { arrived, release };
}

test("comments of every kind support reactions, keyboard, two people, focus stability, and zero extra reads", async ({
  page,
}) => {
  const { alice, bob, task, comment, reply, progress } = await setup();
  await stopFollowingChanges(page);
  await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);

  const main = card(page, comment.id);
  const replyCard = card(page, reply.id);
  await expect(main).toBeVisible();
  await expect(replyCard).toBeVisible();
  await expect(main.locator("button[aria-pressed]")).toHaveCount(0);

  const deletedArticle = page
    .locator("article")
    .filter({ hasText: "The comment was deleted." });
  await expect(deletedArticle).toBeVisible();
  await expect(addButton(deletedArticle)).toHaveCount(0);
  await expect(deletedArticle.locator("button[aria-pressed]")).toHaveCount(0);

  let timelineGets = 0;
  page.on("request", (req) => {
    if (req.method() === "GET" && req.url().includes("/timeline"))
      timelineGets += 1;
  });

  const trigger = addButton(main);
  await trigger.focus();
  await page.keyboard.press("Enter");
  const popover = page.getByRole("dialog", { name: "Add reaction" });
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("textbox")).toHaveCount(0);
  await expect(popover.getByRole("button")).toHaveCount(6);
  await expect(popover.getByRole("button", { name: "👍" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(popover.getByRole("button", { name: "👀" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(popover.getByRole("button", { name: "🚀" })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(popover.getByRole("button", { name: "👍" })).toBeFocused();
  const setReq = answered(
    page,
    "PUT",
    new RegExp(`/api/v1/comments/${comment.id}/reactions$`),
  );
  await page.keyboard.press("Enter");
  expect((await setReq).status()).toBe(200);
  await expect(popover).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(timelineGets).toBe(0);

  const thumbs = main.getByRole("button", {
    name: `👍 1, ${alice.user.displayName}`,
  });
  await expect(thumbs).toHaveAttribute("aria-pressed", "true");
  await expect(thumbs).toHaveAttribute("title", alice.user.displayName);

  const beforeBox = await thumbs.boundingBox();
  await bob.api.request(setCommentReactionRoute, {
    params: { id: comment.id },
    body: { emoji: "👍", active: true },
  });
  await bob.api.request(setCommentReactionRoute, {
    params: { id: comment.id },
    body: { emoji: "🎉", active: true },
  });

  await main.focus();
  await expect(main).toBeFocused();
  const topBefore = await main.evaluate((el) => el.getBoundingClientRect().top);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const twoThumbs = main.getByRole("button", {
    name: `👍 2, ${alice.user.displayName}, ${bob.user.displayName}`,
  });
  await expect(twoThumbs).toHaveAttribute("aria-pressed", "true");
  await expect(twoThumbs).toHaveAttribute(
    "title",
    `${alice.user.displayName}, ${bob.user.displayName}`,
  );
  const bobParty = main.getByRole("button", {
    name: `🎉 1, ${bob.user.displayName}`,
  });
  await expect(bobParty).toHaveAttribute("aria-pressed", "false");
  await expect(main).toBeFocused();
  const topAfter = await main.evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(topAfter - topBefore)).toBeLessThanOrEqual(1);
  const afterBox = await twoThumbs.boundingBox();
  expect(
    Math.abs((afterBox?.y ?? 0) - (beforeBox?.y ?? 0)),
  ).toBeLessThanOrEqual(1);

  const unsetReq = answered(
    page,
    "PUT",
    new RegExp(`/api/v1/comments/${comment.id}/reactions$`),
  );
  await twoThumbs.click();
  expect((await unsetReq).status()).toBe(200);
  await expect(
    main.getByRole("button", { name: `👍 1, ${bob.user.displayName}` }),
  ).toHaveAttribute("aria-pressed", "false");

  await addButton(replyCard).click();
  await page
    .getByRole("dialog", { name: "Add reaction" })
    .getByRole("button", { name: "✅" })
    .click();
  await expect(
    replyCard.getByRole("button", { name: `✅ 1, ${alice.user.displayName}` }),
  ).toHaveAttribute("aria-pressed", "true");

  const handoff = page
    .locator("[id^=comment-]")
    .filter({ hasText: "Please take this over" });
  await addButton(handoff).click();
  await page
    .getByRole("dialog", { name: "Add reaction" })
    .getByRole("button", { name: "👀" })
    .click();
  await expect(
    handoff.getByRole("button", { name: `👀 1, ${alice.user.displayName}` }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.getByText(/posted a progress update/).click();
  const progressCard = card(page, progress.id);
  await expect(progressCard).toBeVisible();
  await expect(
    progressCard.getByRole("button", { name: "Comment actions" }),
  ).toHaveCount(0);
  await addButton(progressCard).click();
  await page
    .getByRole("dialog", { name: "Add reaction" })
    .getByRole("button", { name: "❤️" })
    .click();
  await expect(
    progressCard.getByRole("button", {
      name: `❤️ 1, ${alice.user.displayName}`,
    }),
  ).toHaveAttribute("aria-pressed", "true");

  const axe = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(axe.violations).toEqual([]);
});

test("a second click removes a reaction while the first write is held", async ({
  page,
}) => {
  const { alice, task, comment } = await setup();
  await stopFollowingChanges(page);
  await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);
  const main = card(page, comment.id);
  const path = new RegExp(`/api/v1/comments/${comment.id}/reactions$`);
  const first = await holdFirstReaction(page, path);
  try {
    await addButton(main).click();
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "👍" })
      .click();
    await first.arrived;
    const pill = main.getByRole("button", {
      name: `👍 1, ${alice.user.displayName}`,
    });
    await expect(pill).toHaveAttribute("aria-pressed", "true");
    const removed = page
      .waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PUT" &&
          path.test(new URL(response.url()).pathname) &&
          (request.postDataJSON() as { active: boolean }).active === false
        );
      })
      .catch(() => null);
    await pill.click();
    await expect(main.locator("button[aria-pressed]")).toHaveCount(0);
    first.release();
    const response = await removed;
    expect(response?.status()).toBe(200);
    expect((await response?.json())?.reactions).toEqual([]);
    await expect(main.locator("button[aria-pressed]")).toHaveCount(0);
  } finally {
    first.release();
  }
});

test("two reaction clicks stay visible while the first write is held", async ({
  page,
}) => {
  const { alice, task, comment } = await setup();
  await stopFollowingChanges(page);
  await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);
  const main = card(page, comment.id);
  const path = new RegExp(`/api/v1/comments/${comment.id}/reactions$`);
  const first = await holdFirstReaction(page, path);
  try {
    await addButton(main).click();
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "👍" })
      .click();
    await first.arrived;
    const thumbs = main.getByRole("button", {
      name: `👍 1, ${alice.user.displayName}`,
    });
    await expect(thumbs).toHaveAttribute("aria-pressed", "true");
    const secondSaved = page
      .waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PUT" &&
          path.test(new URL(response.url()).pathname) &&
          (request.postDataJSON() as { emoji: string }).emoji === "🎉"
        );
      })
      .catch(() => null);
    await addButton(main).click();
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "🎉" })
      .click();
    const party = main.getByRole("button", {
      name: `🎉 1, ${alice.user.displayName}`,
    });
    await expect(thumbs).toHaveAttribute("aria-pressed", "true");
    await expect(party).toHaveAttribute("aria-pressed", "true");
    first.release();
    const response = await secondSaved;
    expect(response?.status()).toBe(200);
    expect(
      ((await response?.json())?.reactions ?? [])
        .map((reaction: { emoji: string }) => reaction.emoji)
        .sort(),
    ).toEqual(["👍", "🎉"].sort());
    await expect(thumbs).toHaveAttribute("aria-pressed", "true");
    await expect(party).toHaveAttribute("aria-pressed", "true");
  } finally {
    first.release();
  }
});

test("a later successful reaction keeps an earlier error visible", async ({
  page,
}) => {
  const { alice, task, comment } = await setup();
  await stopFollowingChanges(page);
  await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);
  const main = card(page, comment.id);
  const path = new RegExp(`/api/v1/comments/${comment.id}/reactions$`);
  let releaseFirst!: () => void;
  let markFirstArrived!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const firstArrived = new Promise<void>((resolve) => {
    markFirstArrived = resolve;
  });
  await page.route(
    path,
    async (route) => {
      markFirstArrived();
      await blocked;
      await route.fulfill({
        status: 500,
        contentType: "application/problem+json",
        body: JSON.stringify({
          type: "about:blank",
          title: "The first reaction failed",
          status: 500,
        }),
      });
    },
    { times: 1 },
  );
  try {
    await addButton(main).click();
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "👍" })
      .click();
    await firstArrived;
    const thumbs = main.getByRole("button", {
      name: `👍 1, ${alice.user.displayName}`,
    });
    const party = main.getByRole("button", {
      name: `🎉 1, ${alice.user.displayName}`,
    });
    const firstFailed = page
      .waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PUT" &&
          path.test(new URL(response.url()).pathname) &&
          (request.postDataJSON() as { emoji: string }).emoji === "👍"
        );
      })
      .catch(() => null);
    const secondSaved = page
      .waitForResponse((response) => {
        const request = response.request();
        return (
          request.method() === "PUT" &&
          path.test(new URL(response.url()).pathname) &&
          (request.postDataJSON() as { emoji: string }).emoji === "🎉"
        );
      })
      .catch(() => null);
    await addButton(main).click();
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "🎉" })
      .click();
    await expect(thumbs).toHaveAttribute("aria-pressed", "true");
    await expect(party).toHaveAttribute("aria-pressed", "true");
    releaseFirst();
    const failure = await firstFailed;
    expect(failure?.status()).toBe(500);
    const success = await secondSaved;
    expect(success?.status()).toBe(200);
    expect((await success?.json())?.reactions).toMatchObject([{ emoji: "🎉" }]);
    await expect(thumbs).toHaveCount(0);
    await expect(party).toHaveAttribute("aria-pressed", "true");
    await expect(main.getByRole("alert")).toContainText(
      "The first reaction failed",
    );
  } finally {
    releaseFirst();
  }
});

test.describe("without service worker", () => {
  test.use({ serviceWorkers: "block" });

  test("a stale timeline read finishing after a click does not erase the reaction", async ({
    page,
  }) => {
    const { alice, bob, task, comment } = await setup();
    await stopFollowingChanges(page);
    let releaseGet!: () => void;
    let markHandled!: () => void;
    const getBlocked = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const getHandled = new Promise<void>((resolve) => {
      markHandled = resolve;
    });
    let gets = 0;
    let sawDelayed = false;
    await page.route(
      new RegExp(`/api/v1/tasks/${task.identifier}/timeline`),
      async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        gets += 1;
        if (gets !== 2) return route.continue();
        sawDelayed = true;
        const response = await route.fetch();
        const body = await response.text();
        await getBlocked;
        try {
          await route.fulfill({ response, body });
        } catch {
        } finally {
          markHandled();
        }
      },
    );
    await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);
    const main = card(page, comment.id);
    await expect(main).toBeVisible();

    await main.click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => sawDelayed).toBe(true);

    await bob.api.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: { body: "Posted while timeline read was held" },
    });

    await addButton(main).click();
    const putDone = answered(
      page,
      "PUT",
      new RegExp(`/api/v1/comments/${comment.id}/reactions$`),
    );
    await page
      .getByRole("dialog", { name: "Add reaction" })
      .getByRole("button", { name: "👍" })
      .click();
    expect((await putDone).status()).toBe(200);
    releaseGet();
    await getHandled;

    const pill = main.getByRole("button", {
      name: `👍 1, ${alice.user.displayName}`,
    });
    await expect(pill).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByText("Posted while timeline read was held"),
    ).toBeVisible();
  });
});

test("refusals on deleted comments and archived project updates revert and explain why", async ({
  page,
}) => {
  const { api, alice, bob, task, reply, outcome, update } = await setup();
  await stopFollowingChanges(page);
  await openSignedIn(page, alice.api, `/tasks/${task.identifier}`);
  const replyCard = card(page, reply.id);
  await expect(replyCard).toBeVisible();

  await bob.api.request(deleteCommentRoute, { params: { id: reply.id } });
  await addButton(replyCard).click();
  const refusal = answered(
    page,
    "PUT",
    new RegExp(`/api/v1/comments/${reply.id}/reactions$`),
  );
  await page
    .getByRole("dialog", { name: "Add reaction" })
    .getByRole("button", { name: "👍" })
    .click();
  expect((await refusal).status()).toBe(409);
  await expect(replyCard.getByRole("alert")).toContainText(
    "The comment was deleted",
  );
  await expect(replyCard.locator("button[aria-pressed]")).toHaveCount(0);

  await page.goto(`/project/${outcome.id}`);
  const updateCard = page.locator(`#project-update-${update.id}`);
  await expect(updateCard).toBeVisible();
  await addButton(updateCard).click();
  await page
    .getByRole("dialog", { name: "Add reaction" })
    .getByRole("button", { name: "🚀" })
    .click();
  await expect(
    updateCard.getByRole("button", { name: `🚀 1, ${alice.user.displayName}` }),
  ).toHaveAttribute("aria-pressed", "true");

  const axe = await new AxeBuilder({ page }).withTags(wcag).analyze();
  expect(axe.violations).toEqual([]);

  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
  const archiveRefusal = answered(
    page,
    "PUT",
    new RegExp(
      `/api/v1/outcomes/${outcome.id}/updates/${update.id}/reactions$`,
    ),
  );
  await updateCard
    .getByRole("button", { name: `🚀 1, ${alice.user.displayName}` })
    .click();
  expect((await archiveRefusal).status()).toBe(422);
  await expect(updateCard.getByRole("alert")).toContainText(
    "The project is archived",
  );
  await expect(
    updateCard.getByRole("button", { name: `🚀 1, ${alice.user.displayName}` }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  const archivedCard = page.locator(`#project-update-${update.id}`);
  const archivedPill = archivedCard.getByRole("button", {
    name: `🚀 1, ${alice.user.displayName}`,
  });
  await expect(archivedPill).toHaveAttribute("aria-disabled", "true");
  await expect(archivedPill).toHaveAccessibleDescription(
    "This project is archived",
  );
  await expect(addButton(archivedCard)).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(addButton(archivedCard)).toHaveAccessibleDescription(
    "This project is archived",
  );
  await addButton(archivedCard).focus();
  await page.keyboard.press("Enter");
  await addButton(archivedCard).click({ force: true });
  await expect(page.getByRole("dialog", { name: "Add reaction" })).toHaveCount(
    0,
  );
});

test("offline shows cached reactions read-only and disables Add reaction", async ({
  page,
  context,
}) => {
  const { alice, task, comment, outcome, update } = await setup();
  await alice.api.request(setCommentReactionRoute, {
    params: { id: comment.id },
    body: { emoji: "👍", active: true },
  });
  await alice.api.request(setOutcomeUpdateReactionRoute, {
    params: { id: outcome.id, updateId: update.id },
    body: { emoji: "🎉", active: true },
  });

  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await signIn(page, alice.credentials);

  await page.goto(`/tasks/${task.identifier}`);
  const main = card(page, comment.id);
  const pill = main.getByRole("button", {
    name: `👍 1, ${alice.user.displayName}`,
  });
  await expect(pill).toBeVisible();

  await setWorkerOffline(context, true);
  await expect(pill).toHaveAttribute("aria-disabled", "true");
  await expect(pill).toHaveAccessibleDescription("You're offline");
  await expect(addButton(main)).toHaveAttribute("aria-disabled", "true");
  await expect(addButton(main)).toHaveAccessibleDescription("You're offline");
  await addButton(main).focus();
  await page.keyboard.press("Enter");
  await addButton(main).click({ force: true });
  await expect(page.getByRole("dialog", { name: "Add reaction" })).toHaveCount(
    0,
  );

  await setWorkerOffline(context, false);
  await page.goto(`/project/${outcome.id}`);
  const updateCard = page.locator(`#project-update-${update.id}`);
  const updatePill = updateCard.getByRole("button", {
    name: `🎉 1, ${alice.user.displayName}`,
  });
  await expect(updatePill).toBeVisible();

  await setWorkerOffline(context, true);
  await expect(updatePill).toHaveAttribute("aria-disabled", "true");
  await expect(updatePill).toHaveAccessibleDescription("You're offline");
  await expect(addButton(updateCard)).toHaveAttribute("aria-disabled", "true");
  await expect(addButton(updateCard)).toHaveAccessibleDescription(
    "You're offline",
  );
  await setWorkerOffline(context, false);
});

test.describe("at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("reaction pills wrap with 44 px targets and no horizontal scroll on task and project pages", async ({
    page,
  }) => {
    const { alice, task, reply, outcome, update } = await setup();
    for (const emoji of ReactionEmoji.options) {
      await alice.api.request(setCommentReactionRoute, {
        params: { id: reply.id },
        body: { emoji, active: true },
      });
      await alice.api.request(setOutcomeUpdateReactionRoute, {
        params: { id: outcome.id, updateId: update.id },
        body: { emoji, active: true },
      });
    }

    await installApiSession(page, alice.api);
    for (const [path, selector, mustWrap] of [
      [`/tasks/${task.identifier}`, `#comment-${reply.id}`, true],
      [`/project/${outcome.id}`, `#project-update-${update.id}`, false],
    ] as const) {
      await page.goto(path);
      const scope = page.locator(selector);
      await expect(scope).toBeVisible();
      await expectNoHorizontalScroll(page);

      const trigger = addButton(scope);
      const firstPill = scope.locator("button[aria-pressed]").first();
      const lastPill = scope.locator("button[aria-pressed]").last();
      const [triggerBox, firstBox, lastBox] = await boxesOf(
        trigger,
        firstPill,
        lastPill,
      );
      expect(triggerBox.width).toBeGreaterThanOrEqual(44);
      expect(triggerBox.height).toBeGreaterThanOrEqual(44);
      expect(firstBox.width).toBeGreaterThanOrEqual(44);
      expect(firstBox.height).toBeGreaterThanOrEqual(44);
      if (mustWrap) expect(lastBox.y).toBeGreaterThan(firstBox.y);

      await trigger.tap();
      const popover = page.getByRole("dialog", { name: "Add reaction" });
      await expect(popover).toBeVisible();
      const emojiBtn = popover.getByRole("button", { name: "👍" });
      const [emojiBox] = await boxesOf(emojiBtn);
      expect(emojiBox.width).toBeGreaterThanOrEqual(44);
      expect(emojiBox.height).toBeGreaterThanOrEqual(44);
      await page.keyboard.press("Escape");

      const axe = await new AxeBuilder({ page })
        .withRules(["target-size"])
        .analyze();
      expect(axe.violations).toEqual([]);
    }
  });
});
