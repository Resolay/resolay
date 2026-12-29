import {
  type CommentId,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  listNotificationsRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateCommentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  agentApi,
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

async function discussion(title: string) {
  const { api } = await workspace();
  const suffix = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `T${suffix.toUpperCase()}`, name: "Harbor Operations" },
  });
  const reader = await newReader(api, team, "Ferry Planner");
  const writer = await newReader(api, team, "Dock Lead");
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title },
  });
  const params = { ref: task.identifier };
  const say = (body: string, parentId: CommentId | null = null) =>
    writer.api.request(createCommentRoute, {
      params,
      body: { body, parentId },
    });
  return { api, suffix, team, reader, writer, params, say };
}

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
const opener = (page: Page) =>
  activity(page).getByRole("button", { name: "Find in comments" });
const field = (page: Page) =>
  activity(page).getByRole("textbox", { name: "Search comments" });
const card = (page: Page, id: CommentId) => page.locator(`#comment-${id}`);

test.use({ viewport: { width: 390, height: 844 }, colorScheme: "light" });

test("search jumps locally to folded entries and keeps the reply draft in place", async ({
  page,
  context,
}) => {
  const { api, suffix, team, reader, writer, params, say } = await discussion(
    "Approve the ferry schedule",
  );
  const draftRoot = await say("Which departure needs a second check?");
  const closed = await say("Confirm the morning timetable.");
  const reply = await say(
    "Use **Channel [C]** for the morning crossing.",
    closed.id,
  );
  await writer.api.request(resolveCommentRoute, { params: { id: closed.id } });
  const resolved = await say("Archive Channel [C] radio logs after departure.");
  await writer.api.request(resolveCommentRoute, {
    params: { id: resolved.id },
  });
  const agent = await api.request(createAgentRoute, {
    body: { handle: `signal-${suffix}`, displayName: "Signal Desk" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const bot = await agentApi(agent);
  const progress = await bot.request(createCommentRoute, {
    params,
    body: {
      body: "Verified Channel [C] on both radios.",
      type: "agent_progress",
    },
  });
  await api.request(updateTaskRoute, {
    params,
    body: {
      assigneeId: reader.user.id,
      handoffNote: "Keep Channel [C] on the departure checklist.",
    },
  });

  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);
  await page.goto(`/tasks/${params.ref}`);
  const url = page.url();
  const draftThread = page.locator("li[data-thread]").filter({
    has: card(page, draftRoot.id),
  });
  await draftThread.getByRole("button", { name: "Reply to Dock Lead" }).click();
  const draft = draftThread.getByRole("textbox", { name: /^Reply to / });
  await draft.fill("Channel [C] could also");
  const originalDraft = await draft.elementHandle();
  await expect(card(page, reply.id)).toBeHidden();
  await expect(card(page, resolved.id)).toBeHidden();
  await expect(card(page, progress.id)).toBeHidden();

  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    const isBadgeRead =
      request.method() === "GET" &&
      url.pathname === listNotificationsRoute.path &&
      url.searchParams.get("unreadOnly") === "true";
    if (
      /\/(api|oauth)\//.test(url.pathname) &&
      !isBadgeRead &&
      url.pathname !== `/api/v1/tasks/${params.ref}/notifications/read` &&
      url.searchParams.get("changesOnly") !== "true"
    )
      requests.push(request.url());
  });
  const search = field(page);
  await opener(page).click();
  await expect(search).toBeFocused();
  await search.fill("channel [c]");
  await expect(
    activity(page)
      .locator('[aria-live="polite"]')
      .filter({ hasText: "4 found" }),
  ).toBeVisible();
  const matches = activity(page).getByRole("button", { name: /Channel \[C\]/ });
  await expect(matches).toHaveText([
    /Keep Channel \[C\]/,
    /Verified Channel \[C\]/,
    /Archive Channel \[C\]/,
    /Use \*\*Channel \[C\]/,
  ]);
  await expect(matches.nth(1)).toContainText("Signal Desk");
  await expect(matches.nth(1).locator("time")).toHaveAttribute(
    "datetime",
    progress.createdAt,
  );
  await expectNoHorizontalScroll(page);

  const handoff = activity(page)
    .locator('[id^="comment-"]')
    .filter({ hasText: "Keep Channel [C]" });
  await search.press("Enter");
  await expect(handoff).toBeFocused();
  await matches.nth(1).click();
  await expect(card(page, progress.id)).toBeFocused();
  await matches.nth(2).press("Enter");
  await expect(card(page, resolved.id)).toBeFocused();
  await matches.nth(3).click();
  await expect(card(page, reply.id)).toBeFocused();
  await expect(card(page, reply.id)).toBeInViewport({ ratio: 1 });
  expect(
    await card(page, reply.id).evaluate(
      (entry) => entry.getBoundingClientRect().top,
    ),
  ).toBeGreaterThan(56);
  await page
    .locator("details")
    .filter({ has: card(page, reply.id) })
    .locator("> summary")
    .click();
  await expect(card(page, reply.id)).toBeHidden();
  await matches.nth(3).click();
  await expect(card(page, reply.id)).toBeFocused();
  expect(page.url()).toBe(url);
  expect(requests).toEqual([]);

  await setWorkerOffline(context, true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await search.fill("verified channel [c]");
  await search.press("Enter");
  await expect(card(page, progress.id)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(opener(page)).toBeFocused();
  await expect(draft).toHaveText("Channel [C] could also");
  expect(await originalDraft.evaluate((node) => node.isConnected)).toBe(true);
  expect(page.url()).toBe(url);
  expect(requests).toEqual([]);

  await expect(opener(page)).toHaveAttribute("aria-expanded", "false");
  await opener(page).click();
  await expect(opener(page)).toHaveAttribute("aria-expanded", "true");
  await search.fill("channel");
  await expect(matches.first()).toBeVisible();
  await opener(page).click();
  await expect(search).toHaveCount(0);
  await expect(matches).toHaveCount(0);
  await expect(opener(page)).toHaveAttribute("aria-expanded", "false");
});

test("open results follow additions, edits, and deletions without typing again", async ({
  page,
}) => {
  const { reader, writer, params, say } = await discussion(
    "Review dock lighting",
  );
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, `/tasks/${params.ref}`);
  const heading = activity(page).getByRole("heading", { name: "Activity" });
  await expect(heading).toBeVisible();
  await expect(opener(page)).toHaveCount(0);
  await following;
  const comment = await say("Order an amber lens.");
  await nextChangeCheck(page);
  await opener(page).click();
  const search = field(page);
  await search.fill("amber");
  const result = (text: RegExp) =>
    activity(page).getByRole("button", { name: text });
  await expect(result(/Order an amber lens/)).toBeVisible();
  const added = await say("Confirm amber is visible from the ramp.");
  await nextChangeCheck(page);
  await expect(result(/Confirm amber/)).toBeVisible();
  await writer.api.request(updateCommentRoute, {
    params: { id: comment.id },
    body: { body: "Order a blue lens." },
  });
  await nextChangeCheck(page);
  await expect(result(/Order an amber lens/)).toHaveCount(0);
  await writer.api.request(updateCommentRoute, {
    params: { id: comment.id },
    body: { body: "Order two amber lenses." },
  });
  await nextChangeCheck(page);
  await expect(result(/Order two amber lenses/)).toBeVisible();
  await writer.api.request(deleteCommentRoute, { params: { id: comment.id } });
  await nextChangeCheck(page);
  await expect(result(/Order two amber lenses/)).toHaveCount(0);
  await expect(search).toHaveValue("amber");
  await search.fill("");
  await expect(result(/Confirm amber/)).toHaveCount(0);
  await search.fill("amber");
  await writer.api.request(deleteCommentRoute, { params: { id: added.id } });
  await nextChangeCheck(page);
  await expect(
    activity(page).getByText("0 found", { exact: true }),
  ).toBeVisible();
  await expect(opener(page)).toHaveCount(0);
  await expect(search).toHaveValue("amber");
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(heading).toBeFocused();
});

test("each keystroke scans 300 bodies once", async ({ page }) => {
  test.setTimeout(90_000);
  const { reader, params, say } = await discussion(
    "Inventory the ferry supplies",
  );
  for (let index = 0; index < 300; index += 1) {
    await say(`Inventory line ${index}: quayside supplies.`);
  }
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);
  await page.goto(`/tasks/${params.ref}`);
  await expect(
    activity(page).getByRole("button", { name: "Show 268 earlier entries" }),
  ).toBeVisible();
  await opener(page).click();
  await page.evaluate(() => {
    let scans = 0;
    const indexOf = String.prototype.indexOf;
    String.prototype.indexOf = function (text: string, position?: number) {
      if (this.startsWith("inventory line ")) scans += 1;
      return indexOf.call(this, text, position);
    };
    Object.defineProperty(window, "commentScans", { get: () => scans });
  });
  for (const [index, letter] of [..."quay"].entries()) {
    await field(page).press(letter);
    expect(await page.evaluate(() => Reflect.get(window, "commentScans"))).toBe(
      (index + 1) * 300,
    );
  }
  await expect(
    activity(page).getByText("300 found", { exact: true }),
  ).toBeVisible();
});
