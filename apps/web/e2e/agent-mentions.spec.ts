import type { Page, Request } from "@playwright/test";
import {
  type CommentId,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  listNotificationsRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  type Task,
  updateCommentRoute,
  updateNotificationRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  agentApi,
  answered,
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

const mentionsRequest = /\/api\/v1\/notifications\?.*holderMentionOnly=true/;

async function setUp() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const project = await api.request(createProjectRoute, {
    body: { key: `M${tag.toUpperCase()}`, name: `Market ${tag}` },
  });
  const reader = await newReader(api, project);
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Juniper", handle: `juniper-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const juniper = await agentApi(agent);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusId = statuses.find(({ type }) => type === "started")?.id;
  const give = async (title: string, body: object) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, statusId, ...body } as never,
      })
    ).task;
  const shared = (title: string) =>
    give(title, { assigneeId: reader.user.id, delegateId: agent.id });
  const say = (
    task: Task,
    body: string,
    parentId: CommentId | null = null,
    by = juniper,
    type: "comment" | "agent_progress" = "comment",
  ) =>
    by.request(createCommentRoute, {
      params: { ref: task.identifier },
      body: {
        body: body.replace("@me", `@${reader.user.handle}`),
        parentId,
        type,
      },
    });
  return { api, reader, agent, juniper, give, shared, say };
}

const group = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const mentionGroup = (page: Page) => group(page, "Mentions from agents");
const moreLink = (page: Page, name: string) =>
  page.getByRole("main").getByRole("link", { name, exact: true });
const inboxRow = (page: Page, name: string) =>
  page.getByRole("list", { name: "Notifications" }).getByRole("link", { name });
const untilRead = { timeout: 15_000 };
const box = (page: Page) =>
  page.getByRole("region", { name: "Mention from an agent" });
const markAsRead = async (page: Page, { identifier }: Task) => {
  await page
    .getByRole("button", { name: `Actions for the mention on ${identifier}` })
    .click();
  await page.getByRole("menuitem", { name: "Mark as read" }).click();
};

test("the Agents waiting link shows waiting tasks and agent mentions in My tasks", async ({
  page,
}) => {
  const { reader, give, shared, say } = await setUp();
  const waiting = await give("Sign the lease", { assigneeId: reader.user.id });
  const delegated = await shared("Set the prices");
  await say(delegated, "@me Euro or dollar?");
  await openSignedIn(page, reader.api);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Agents" })
    .click();
  await page
    .getByRole("link", { name: /^Waiting for you · 1 · oldest/ })
    .click();
  await expect(group(page, "Waiting for you")).toContainText(waiting.title);
  await expect(mentionGroup(page)).toContainText(delegated.title);
  await expect(
    page.getByRole("switch", { name: "Only what I hold" }),
  ).toHaveAttribute("aria-checked", "false");
});

for (const width of [1280, 390])
  test(`Assigned shows each task with an agent's mention once, under Waiting for you, until it is marked as read at ${width} px`, async ({
    page,
  }) => {
    const { reader, agent, give, shared, say } = await setUp();
    const waiting = await give("Sign the lease", {
      assigneeId: reader.user.id,
    });
    const quiet = await shared("Clean the stalls");
    const mine = await shared("Set the prices");
    const question = await say(mine, "@me **Euro** or dollar?");
    const other = await give("Print the flyers", { assigneeId: agent.id });
    await say(other, "@me which paper?");
    await page.setViewportSize({ width, height: 844 });
    await openSignedIn(page, reader.api);

    const rows = page.locator("main a[data-row]");
    await expect(rows).toContainText([waiting.title, mine.title, quiet.title]);
    await expect(rows).toHaveCount(3);
    await expect(
      group(page, "Waiting for you").locator("a[data-row]"),
    ).toHaveText(waiting.title);
    const mentions = mentionGroup(page);
    await expect(mentions.getByRole("heading")).toHaveText(
      "Mentions from agents1",
    );
    const words = mentions.getByRole("link", { name: "Juniper mentions you" });
    await expect(words).toContainText(["Euro or dollar?"]);
    const more = moreLink(page, "1 more in the Inbox");
    await expect(mentions).toContainText("1 more in the Inbox");
    await expect(more).toBeVisible();
    await expect(page.getByText(other.title)).toHaveCount(0);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);

    await rows.nth(0).focus();
    await page.keyboard.press("j");
    await expect(rows.nth(1)).toBeFocused();
    await expect(rows.nth(1)).toHaveAccessibleDescription(
      /Juniper mentions you/,
    );
    await page.keyboard.press("j");
    await expect(rows.nth(2)).toBeFocused();

    const opened = answered(page, "POST", /\/notifications\/read$/);
    await words.click();
    await opened;
    await expect(page.locator(`#comment-${question.id}`)).toBeFocused();
    await page.goBack();
    await expect(rows.nth(1)).toBeFocused();
    await expect(words).toHaveCount(1);

    await markAsRead(page, mine);
    await expect(mentions).toHaveCount(0);
    await expect(more).toBeVisible();
    await expect(rows).toHaveCount(3);
    await expect(
      page.locator(`main a[data-row][href="/tasks/${mine.identifier}"]`),
    ).toBeFocused();
    await more.click();
    await inboxRow(page, other.title).focus();
    const saved = answered(page, "PATCH", /\/notifications\/[^/]+$/);
    await page.keyboard.press("u");
    await saved;
    await page.goto("/my-tasks/assigned");
    await expect(rows).toHaveCount(3);
    await expect(more).toHaveCount(0);
  });

test("the Inbox and the group agree after a mention is marked as read or unread in the Inbox", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  await say(task, "@me Euro or dollar?");
  await openSignedIn(page, reader.api);
  await expect(mentionGroup(page)).toBeVisible();
  const main = page.getByRole("navigation", { name: "Main" });
  const row = page.locator("main a[data-row]");
  for (const read of [true, false]) {
    await main.getByRole("link", { name: /^Inbox/ }).click();
    await inboxRow(page, task.title).focus();
    const saved = answered(page, "PATCH", /\/notifications\/[^/]+$/);
    await page.keyboard.press("u");
    await saved;
    await main.getByRole("link", { name: "My tasks" }).click();
    await expect(page).toHaveURL(/\/my-tasks\/assigned$/);
    await expect(row).toHaveCount(1);
    await expect(mentionGroup(page)).toHaveCount(read ? 0 : 1);
  }
});

test("Assigned stays as it is when the mentions cannot load or the server neither knows the filter nor names them", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  await say(task, "@me Euro or dollar?");
  await page.route(mentionsRequest, (route) => route.fulfill({ status: 400 }));
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  const problem = page.getByText("Mentions could not load.");
  await expect(problem).toBeVisible();
  const row = page.locator("main a[data-row]");
  await expect(row).toHaveCount(1);
  await expect(mentionGroup(page)).toHaveCount(0);

  await page.unroute(mentionsRequest);
  let mocking = true;
  await page.route(mentionsRequest, async (route) => {
    if (!mocking) return route.fallback();
    const response = await route.fetch();
    const { data } = await response.json();
    for (const each of data) delete each.holderMention;
    await route.fulfill({ json: { data, nextCursor: null } });
  });
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(problem).toHaveCount(0);
  await expect(row).toHaveCount(1);
  await expect(mentionGroup(page)).toHaveCount(0);
  await expect(page.getByText("more in the Inbox")).toHaveCount(0);

  mocking = false;
  await page.reload();
  await expect(mentionGroup(page)).toBeVisible();
  await expect(row).toHaveCount(1);
});

test("at 390 px a mention that was read in another tab leaves Assigned within 30 seconds", async ({
  page,
}) => {
  const { reader, juniper, shared, say } = await setUp();
  const task = await shared("Set the prices");
  const { id } = await say(task, "@me Euro or dollar?");
  await page.setViewportSize({ width: 390, height: 844 });
  await stopFollowingChanges(page);
  await page.clock.install();
  await openSignedIn(page, reader.api);
  await expect(mentionGroup(page)).toBeVisible();
  await juniper.request(updateCommentRoute, {
    params: { id },
    body: { body: `@${reader.user.handle} Choose a currency.` },
  });
  await page.clock.fastForward(30_000);
  await expect(mentionGroup(page)).toContainText("Choose a currency.");
  const { data } = await reader.api.request(listNotificationsRoute, {
    query: { holderMentionOnly: "true" },
  });
  await reader.api.request(updateNotificationRoute, {
    params: { id: data[0]?.id as never },
    body: { read: true },
  });
  await page.clock.fastForward(30_000);
  await expect(mentionGroup(page)).toHaveCount(0);
  await expect(page.locator("main a[data-row]")).toHaveCount(1);
});

test("the first mention appears after a response restores the connection", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  const task = await shared("Check the prices");
  await say(task, "@me Check the list first.");
  await stopFollowingChanges(page);
  await page.clock.install();
  const favorites = (url: URL) => url.pathname === "/api/v1/favorites";
  const answerFavorites = Promise.withResolvers<void>();
  await page.route(
    favorites,
    async (route) => {
      await answerFavorites.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  const pending = new Set<Request>();
  page.on("request", (request) => {
    const url = request.url();
    if (
      new URL(url).pathname.startsWith("/api/v1/") &&
      new URL(url).pathname !== "/api/v1/favorites" &&
      !mentionsRequest.test(url)
    )
      pending.add(request);
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  const held = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(mentionsRequest, async (route) => {
    if (++reads !== 2) return route.fallback();
    held.resolve();
    await fail.promise;
    await route.abort("failed");
  });
  const offline = page
    .getByRole("status")
    .filter({ hasText: "You're offline" });
  try {
    await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
    await held.promise;
    await expect.poll(() => pending.size).toBe(0);
    fail.resolve();
    await expect(offline).toBeVisible();
    answerFavorites.resolve();
    await expect(offline).toHaveCount(0);
    await expect(box(page)).toContainText("Check the list first.");
  } finally {
    fail.resolve();
    answerFavorites.resolve();
  }
});

test("an interrupted mentions refresh resumes on reconnect without showing an alert", async ({
  page,
  context,
}) => {
  const { reader, juniper, shared, say } = await setUp();
  const task = await shared("Check the prices");
  const { id } = await say(task, "@me Check the list first.");
  await stopFollowingChanges(page);
  await page.clock.install();
  const mark = Promise.withResolvers<void>();
  await page.route(
    `**/api/v1/tasks/${task.identifier}/notifications/read`,
    async (route) => {
      await mark.promise;
      await route.fallback();
    },
    { times: 1 },
  );
  try {
    await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
    await expect(box(page)).toContainText("Check the list first.");
    await juniper.request(updateCommentRoute, {
      params: { id },
      body: { body: `@${reader.user.handle} Check the updated list.` },
    });
  } finally {
    mark.resolve();
  }
  await expect(box(page)).toContainText("Check the updated list.");
  let refreshStarted = false;
  const release = Promise.withResolvers<void>();
  await page.route(
    mentionsRequest,
    async (route) => {
      refreshStarted = true;
      await release.promise;
      await route.abort("internetdisconnected");
    },
    { times: 1 },
  );
  const observed = await page.evaluateHandle(() => {
    const alerts: string[] = [];
    const observer = new MutationObserver(() => {
      for (const alert of document.querySelectorAll('[role="alert"]'))
        if (alert.textContent === "Mentions could not load.")
          alerts.push(alert.textContent);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return alerts;
  });
  try {
    await page.clock.fastForward(30_000);
    await expect.poll(() => refreshStarted).toBe(true);
    const failed = page.waitForEvent("requestfailed", (request) =>
      mentionsRequest.test(request.url()),
    );
    await setWorkerOffline(context, true);
    release.resolve();
    await failed;
    const { data } = await reader.api.request(listNotificationsRoute, {
      query: { holderMentionOnly: "true" },
    });
    const firstMention = data.find(
      ({ task: mentioned }) => mentioned.id === task.id,
    );
    if (!firstMention) throw new Error("Expected the first unread mention.");
    await reader.api.request(updateNotificationRoute, {
      params: { id: firstMention.id },
      body: { read: true },
    });
    await say(task, "@me Euro or dollar?");
    let askedAgain = false;
    const answer = Promise.withResolvers<void>();
    await page.route(
      mentionsRequest,
      async (route) => {
        askedAgain = true;
        await answer.promise;
        await route.fallback();
      },
      { times: 1 },
    );
    try {
      await setWorkerOffline(context, false);
      await expect.poll(() => askedAgain).toBe(true);
      await expect(page.getByText("Mentions could not load.")).toHaveCount(0);
    } finally {
      answer.resolve();
    }
    await expect(box(page)).toContainText("Euro or dollar?");
    expect(await observed.jsonValue()).toEqual([]);
  } finally {
    release.resolve();
  }
});

test("from the words of a mention j and k go to the next rows, and Space opens Peek", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  for (const title of ["Set the prices", "Order the lamps", "Clean the stalls"])
    await say(await shared(title), "@me when?");
  await openSignedIn(page, reader.api);
  const rows = page.locator("main a[data-row]");
  await expect(rows).toHaveCount(3);
  const words = mentionGroup(page)
    .getByRole("link", { name: "Juniper mentions you" })
    .nth(1);
  await words.focus();
  await page.keyboard.press("j");
  await expect(rows.nth(2)).toBeFocused();
  await words.focus();
  await page.keyboard.press("k");
  await expect(rows.nth(0)).toBeFocused();
  await words.focus();
  await page.keyboard.press("Space");
  const peek = page.getByRole("dialog", { name: /^Peek at/ });
  await expect(peek).toContainText("Order the lamps");
  await page.keyboard.press("Escape");
  await expect(peek).toHaveCount(0);
  await expect(words).toBeFocused();
});

test("the page Agents shows the mention on the row of its task until it is marked as read", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  await say(task, "@me Euro or dollar?");
  await openSignedIn(page, reader.api, "/agents");
  const row = page.getByRole("listitem").filter({ hasText: task.title });
  const words = row.getByRole("link", { name: "Juniper mentions you" });
  await expect(words).toContainText("Euro or dollar?");
  await markAsRead(page, task);
  await expect(words).toHaveCount(0);
  await expect(row).toBeVisible();
});

test("the task page answers the mention in its thread, and a reply in another thread leaves it", async ({
  page,
}) => {
  const { api, reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  const other = await say(task, "Who prints the list?", null, api);
  const first = await say(task, "Prices are next.");
  await say(task, "@me Euro or dollar?", first.id);
  await say(task, "Noted.", null, api);
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await expect(box(page)).toContainText("Juniper mentions you");
  await expect(box(page)).toContainText("Euro or dollar?");

  const thread = (id: string) =>
    page
      .locator("[data-thread]")
      .filter({ has: page.locator(`#comment-${id}`) });
  const editor = page.locator("[data-thread] form").getByRole("textbox");
  const post = async () => {
    const posted = answered(page, "POST", /\/comments$/);
    await page.keyboard.press("ControlOrMeta+Enter");
    await posted;
    await expect(editor).toHaveCount(0);
  };
  await thread(other.id)
    .getByRole("button", { name: /^Reply to/ })
    .click();
  await expect(editor).toBeFocused();
  await page.keyboard.type("I do.");
  await post();
  await expect(box(page)).toBeVisible();

  await box(page).getByRole("button", { name: "Reply" }).click();
  await expect(thread(first.id).getByRole("textbox")).toBeFocused();
  await expect(thread(first.id).getByRole("textbox")).toBeInViewport();
  await page.keyboard.type("Euro.");
  await box(page).getByRole("button", { name: "Reply" }).click();
  await expect(thread(first.id).getByRole("textbox")).toBeFocused();
  await expect(thread(first.id).getByRole("textbox")).toHaveText("Euro.");
  await post();
  await expect(box(page)).toHaveCount(0);
  await expect(thread(first.id)).toContainText("Euro.");
});

test("a progress update that mentions the reader has a thread of its own, which keeps its draft", async ({
  page,
}) => {
  const { reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  const update = (body: string) =>
    say(task, body, null, undefined, "agent_progress");
  await update("Reading the old list.");
  const first = await update("@me two lists are ready");
  const second = await update("@me Euro or dollar?");
  await page.clock.install();
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const activity = page.getByRole("region", { name: "Activity" });
  await expect(
    activity.getByText("Juniper posted a progress update"),
  ).toBeVisible();
  const thread = (id: string) =>
    page
      .locator("[data-thread]")
      .filter({ has: page.locator(`#comment-${id}`) });
  const editor = (id: string) => thread(id).getByRole("textbox");
  const reply = box(page).getByRole("button", { name: "Reply" });
  await expect(box(page)).toContainText("two lists are ready");
  await reply.click();
  await expect(editor(first.id)).toBeFocused();
  await page.keyboard.type("Only for the first");
  await box(page).getByRole("button", { name: "Mark as read" }).click();
  await expect(box(page)).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: task.title, level: 1 }),
  ).toBeFocused();
  await expect(editor(first.id)).toHaveText("Only for the first");

  const following = changeCheckAnswered(page);
  await page.reload();
  await expect(editor(first.id)).toHaveText("Only for the first");
  await following;
  const third = await update("@me which tax?");
  await nextChangeCheck(page);
  await expect(box(page)).toContainText("which tax?", untilRead);
  await reply.click();
  await expect(editor(third.id)).toBeFocused();
  await expect(editor(third.id)).toHaveText("");
  await page.keyboard.type("The low one.");
  const posted = answered(page, "POST", /\/comments$/);
  await page.keyboard.press("ControlOrMeta+Enter");
  expect((await posted).request().postDataJSON()).toMatchObject({
    parentId: third.id,
  });
  await expect(thread(third.id)).toContainText("The low one.");
  await expect(box(page)).toHaveCount(0);
  await expect(editor(first.id)).toHaveText("Only for the first");
  await expect(thread(second.id).getByRole("textbox")).toHaveCount(0);
});

test("Reply opens the field for a new comment when the mention was edited out of a progress update", async ({
  page,
}) => {
  const { reader, juniper, shared, say } = await setUp();
  const task = await shared("Set the prices");
  const { id } = await say(
    task,
    "@me Euro or dollar?",
    null,
    undefined,
    "agent_progress",
  );
  await juniper.request(updateCommentRoute, {
    params: { id },
    body: { body: "Euro or dollar?" },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await box(page).getByRole("button", { name: "Reply" }).click();
  const editor = page.locator("[data-new-comment]").getByRole("textbox");
  await expect(editor).toBeFocused();
  await page.keyboard.type("Euro.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(box(page)).toHaveCount(0);
});

test("the task page loses the line when somebody else gets the task", async ({
  page,
}) => {
  const { api, reader, shared, say } = await setUp();
  const task = await shared("Set the prices");
  await say(task, "@me which tax?");
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await expect(box(page)).toContainText("which tax?");
  await following;
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { delegateId: null },
  });
  await nextChangeCheck(page);
  await expect(box(page)).toHaveCount(0, untilRead);
});
