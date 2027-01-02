import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  deleteCommentRoute,
  resolveCommentRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block", colorScheme: "light" });

async function prepare(page: Page, count = 0) {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: {
      key: `F${tag.toUpperCase()}`,
      name: "Studio North",
      visibility: "private",
    },
  });
  const reader = await newReader(api, team, "Mira Vale");
  const add = async (title: string, description?: string) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, description },
      })
    ).task;
  const task = await add(
    "Approve the folding proof",
    "Use **vermilion** in the second proof.",
  );
  const params = { ref: task.identifier };
  for (let index = 0; index < count; index++) {
    await api.request(createCommentRoute, {
      params,
      body: {
        body: `Proof note ${index + 1}. Confirm heliotrope for the margin.`,
      },
    });
  }
  await openSignedIn(page, reader.api);
  return { api, tag, team, task, params, reader, add };
}

const scope = "Search titles, identifiers, and descriptions.";
const commandScope = "Search titles, identifiers, descriptions, and comments.";
const commentHint = "Search comments in the command menu.";
const find = "Find in comments";
const command = (page: Page) =>
  page.getByRole("dialog", { name: "Command menu" });
const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
const searchComments = (page: Page) =>
  activity(page).getByRole("textbox", { name: "Search comments" });

async function openCommand(page: Page, query: string) {
  await page.getByRole("button", { name: "Command menu" }).click();
  await command(page).getByRole("combobox").fill(query);
}

test("task searches explain their scope and point to comment search", async ({
  page,
}) => {
  const { team, task } = await prepare(page, 1);
  await page.goto(`/teams/${team.key}`);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Text", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Text", exact: true });
  await expect(input).toHaveAccessibleDescription(scope);
  await input.fill("heliotrope");
  await input.press("Enter");
  await expect(page.getByText("No tasks match these filters")).toBeVisible();
  await expect(page.getByText(commentHint)).toBeVisible();
  await openCommand(page, "heliotrope");
  const combobox = command(page).getByRole("combobox");
  await expect(combobox).toHaveAttribute(
    "placeholder",
    "Commands or tasks by title, ID, description, or comment",
  );
  await expect(combobox).toHaveAccessibleDescription(commandScope);
  await expect(
    command(page)
      .getByRole("option")
      .filter({ hasText: task.identifier })
      .getByText("Proof note 1. Confirm heliotrope for the margin."),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Add blocker", exact: true }).click();
  const taskPicker = page
    .getByRole("dialog", { name: "Add blocker" })
    .getByRole("combobox");
  await expect(taskPicker).toHaveAttribute("placeholder", "Add blocker…");
  await expect(taskPicker).toHaveAccessibleDescription(commandScope);
  await page.keyboard.press("Escape");
  await openCommand(page, "chrysoprase");
  await command(page).getByRole("button", { name: find }).click();
  await expect(searchComments(page)).toBeFocused();
  await searchComments(page).fill("heliotrope");
  await expect(activity(page).getByText("1 found")).toBeVisible();
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: find }).click();
  await expect(searchComments(page)).toBeFocused();
  await expect(searchComments(page)).toHaveValue("heliotrope");
  await openCommand(page, find);
  await command(page).getByRole("option", { name: find }).click();
  await expect(searchComments(page)).toBeFocused();
  await expect(searchComments(page)).toHaveValue("heliotrope");
  const toggle = activity(page).getByRole("button", { name: find });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(searchComments(page)).toHaveCount(0);
});

test("the command menu ranks title and description before comments, shows the comment piece, unfolds resolved threads, and lands at the comment by pointer and keyboard", async ({
  page,
}) => {
  const { api, tag, team, reader, add } = await prepare(page);
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Scribe", handle: `scribe-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });

  const titleHit = await add("Calibrate quinacridone plate");
  const descHit = await add(
    "Inspect roller tension",
    "Balance **quinacridone** saturation on sheet two.",
  );
  const commentHit = await add("Confirm signing window");
  const root = await api.request(createCommentRoute, {
    params: { ref: commentHit.identifier },
    body: { body: "Should we keep 24h or 72h for key rotation?" },
  });
  const reply = await api.request(createCommentRoute, {
    params: { ref: commentHit.identifier },
    body: {
      parentId: root.id,
      body: "Decided `grace72hours` with **quinacridone** check.",
    },
  });
  await api.request(resolveCommentRoute, { params: { id: root.id } });
  const doomed = await api.request(createCommentRoute, {
    params: { ref: commentHit.identifier },
    body: { body: "Temporary deletedonlymarker draft." },
  });
  await api.request(deleteCommentRoute, { params: { id: doomed.id } });
  await (await agentApi(agent)).request(createCommentRoute, {
    params: { ref: commentHit.identifier },
    body: {
      type: "agent_progress",
      body: "Running progressonlymarker check.",
    },
  });

  const handoffHit = await add("Cut over archive replica");
  for (let index = 0; index < 12; index++) {
    await api.request(createCommentRoute, {
      params: { ref: handoffHit.identifier },
      body: { body: `Earlier discussion line ${index + 1} before hand-off.` },
    });
  }
  const handed = await api.request(updateTaskRoute, {
    params: { ref: handoffHit.identifier },
    body: {
      delegateId: reader.user.id,
      handoffNote: "Use `handoff72note` during the replica cutover.",
    },
  });
  const handoffId = handed.change?.handoff?.id;
  expect(handoffId).toBeTruthy();

  await page.goto(`/teams/${team.key}`);
  await openCommand(page, "quinacridone");
  const options = command(page).getByRole("option");
  await expect(options).toHaveCount(3);
  await expect(options.nth(0)).toContainText(titleHit.identifier);
  await expect(options.nth(1)).toContainText(descHit.identifier);
  await expect(options.nth(2)).toContainText(commentHit.identifier);

  for (const hiddenWord of ["deletedonlymarker", "progressonlymarker"]) {
    await command(page).getByRole("combobox").fill(hiddenWord);
    await expect(command(page).getByRole("status")).toHaveText("No results");
  }

  await command(page).getByRole("combobox").fill("grace72hours");
  const commentOption = command(page)
    .getByRole("option")
    .filter({ hasText: commentHit.identifier });
  await expect(
    commentOption.getByText("Decided grace72hours with quinacridone check."),
  ).toBeVisible();
  await expect(commentOption.locator("mark")).toHaveText("grace72hours");
  await commentOption.click();

  await expect(page).toHaveURL(
    new RegExp(`/tasks/${commentHit.identifier}#comment-${reply.id}$`),
  );
  const replyCard = page.locator(`#comment-${reply.id}`);
  await expect(replyCard).toBeInViewport();
  await expect(replyCard).toBeFocused();
  await expect(replyCard.locator("xpath=ancestor::details[1]")).toHaveAttribute(
    "open",
    "",
  );

  await page.goto(`/teams/${team.key}`);
  await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
  await page.keyboard.press("Control+k");
  const combobox = command(page).getByRole("combobox");
  await expect(combobox).toBeFocused();
  await page.keyboard.type("handoff72note");
  const selected = command(page).getByRole("option", { selected: true });
  await expect(selected).toContainText(handoffHit.identifier);
  await expect(
    selected.getByText("Use handoff72note during the replica cutover."),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(
    new RegExp(`/tasks/${handoffHit.identifier}#comment-${handoffId}$`),
  );
  const handoffCard = page.locator(`#comment-${handoffId}`);
  await expect(handoffCard).toBeInViewport();
  await expect(handoffCard).toBeFocused();
});

test("command menu checks the timeline on repeated selection and marks positive terms and phrases", async ({
  page,
}) => {
  const { api, add } = await prepare(page);
  const task = await add("Validate cached timeline");
  const root = await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Thread about rollout timing." },
  });
  const reply = await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: {
      parentId: root.id,
      body: `For this release, ${"some details. ".repeat(10)}Use cobalt72 and open the **release72** window.`,
    },
  });
  await api.request(resolveCommentRoute, { params: { id: root.id } });
  await page.goto(`/tasks/${task.identifier}`);
  const heading = page.getByRole("heading", { name: task.title, level: 1 });
  await expect(heading).toBeVisible();

  await openCommand(page, "violet72 OR cobalt72");
  const orOption = command(page)
    .getByRole("option")
    .filter({ hasText: task.identifier });
  await expect(orOption).toContainText("Use cobalt72");
  await expect(orOption).not.toContainText("For this release");
  await expect(orOption.locator("mark")).toHaveText(["cobalt72"]);

  await command(page).getByRole("combobox").fill('"release72 window"');
  await expect(orOption.locator("mark")).toHaveText(["release72 window"]);
  await orOption.click();

  const replyCard = page.locator(`#comment-${reply.id}`);
  const details = replyCard.locator("xpath=ancestor::details[1]");
  await expect(replyCard).toBeFocused();
  await expect(details).toHaveAttribute("open", "");

  await details.locator("summary").click();
  await expect(details).not.toHaveAttribute("open", "");
  await openCommand(page, "cobalt72");
  await command(page)
    .getByRole("option")
    .filter({ hasText: task.identifier })
    .click();
  await expect(details).toHaveAttribute("open", "");
  await expect(replyCard).toBeFocused();
});

test("command menu waits for a fresh timeline and skips a deleted comment", async ({
  page,
}) => {
  await stopFollowingChanges(page);
  const { api, task } = await prepare(page);
  const doomed = await api.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: "Ephemeral deletehold72 note." },
  });

  await page.goto(`/tasks/${task.identifier}`);
  const doomedAnchor = `comment-${doomed.id}`;
  const doomedCard = page.locator(`#${doomedAnchor}`);
  await expect(doomedCard).toBeVisible();
  await openCommand(page, "deletehold72");
  const doomedOption = command(page)
    .getByRole("option")
    .filter({ hasText: task.identifier });
  await expect(doomedOption).toContainText("Ephemeral deletehold72 note.");
  await api.request(deleteCommentRoute, { params: { id: doomed.id } });

  await page.evaluate((id) => {
    document.addEventListener("focusin", (event) => {
      if (event.target instanceof HTMLElement && event.target.id === id) {
        document.body.dataset.deletedCommentFocused = "true";
      }
    });
  }, doomedAnchor);
  const timelinePath = `/api/v1/tasks/${task.identifier}/timeline`;
  const release = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === timelinePath,
    async (route) => {
      pending.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  try {
    await doomedOption.click();
    await expect(command(page)).toHaveCount(0);
    await pending.promise;
    await expect(doomedCard).toBeVisible();
    await expect(doomedCard).not.toBeFocused();
  } finally {
    release.resolve();
  }
  await expect(page.getByText("The comment was deleted.")).toBeVisible();
  await expect(doomedCard).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute(
    "data-deleted-comment-focused",
    "true",
  );
});

test("Show more tasks selects the next match by keyboard and on a phone", async ({
  page,
  browser,
}) => {
  const { api, team, reader, add } = await prepare(page);
  const word = "renewal72page";
  for (let i = 1; i <= 10; i++) {
    await add(`Title ${word} ${i}`);
  }
  const eleventh = await add("Comment match eleven");
  await api.request(createCommentRoute, {
    params: { ref: eleventh.identifier },
    body: { body: `Decided ${word} eleven.` },
  });
  const twelfth = await add("Comment match twelve");
  const twelfthComment = await api.request(createCommentRoute, {
    params: { ref: twelfth.identifier },
    body: { body: `Decided ${word} twelve.` },
  });

  await page.goto(`/teams/${team.key}`);
  await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
  await page.keyboard.press("Control+k");
  await command(page).getByRole("combobox").fill(word);
  const more = command(page).getByRole("option", { name: "Show more tasks" });
  await expect(more).toBeVisible();
  await expect(command(page).getByRole("option")).toHaveCount(11);
  await page.keyboard.press("ArrowUp");
  await expect(more).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");

  await expect(more).toHaveCount(0);
  await expect(command(page).getByRole("option")).toHaveCount(12);
  const selectedAfterMore = command(page).getByRole("option", {
    selected: true,
  });
  await expect(selectedAfterMore).toContainText(twelfth.identifier);
  await page.keyboard.press("Enter");
  await expect(page.locator(`#comment-${twelfthComment.id}`)).toBeFocused();

  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const phonePage = await phone.newPage();
    await openSignedIn(phonePage, reader.api);
    await phonePage.goto(`/teams/${team.key}`);
    await phonePage.getByRole("button", { name: "Command menu" }).tap();
    await command(phonePage).getByRole("combobox").fill(word);
    const phoneMore = command(phonePage).getByRole("option", {
      name: "Show more tasks",
    });
    await expect(phoneMore).toBeVisible();
    const box = await phoneMore.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await phoneMore.tap();
    await expect(phoneMore).toHaveCount(0);
    const phoneSelected = command(phonePage).getByRole("option", {
      selected: true,
    });
    await expect(phoneSelected).toContainText(twelfth.identifier);
    await phoneSelected.tap();
    await expect(
      phonePage.locator(`#comment-${twelfthComment.id}`),
    ).toBeFocused();
  } finally {
    await phone.close();
  }
});

test("the text filter shows the command excerpt only for a description match", async ({
  page,
}) => {
  const { team, task, add } = await prepare(page);
  const titled = await add(
    "Check vermilion stock",
    "Use **vermilion** on the shelf label.",
  );
  const first = "Use vermilion in the second proof.";
  await page.goto(`/teams/${team.key}?q=vermilion`);
  await expect(
    page
      .getByRole("link", { name: new RegExp(task.identifier) })
      .getByText(first),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: new RegExp(titled.identifier) }),
  ).not.toContainText("on the shelf label");
  await openCommand(page, "vermilion");
  await expect(
    command(page)
      .getByRole("option")
      .filter({ hasText: task.identifier })
      .getByText(first),
  ).toBeVisible();
});

test("description matches fit above the stay sequence as focus moves through the timeline", async ({
  page,
}) => {
  const { team, add } = await prepare(page);
  await add("Check the label", "Mark the shelf in vermilion.");
  await page.goto(`/teams/${team.key}?q=vermilion`);
  const rows = page.locator("main a[data-row]");
  const excerpts = rows.locator("small");
  await expect(excerpts).toHaveCount(2);
  const fits = () =>
    excerpts.evaluateAll((texts) =>
      texts.every((text) => {
        const row = text.closest("li");
        const bounds = row?.getBoundingClientRect();
        const box = text.getBoundingClientRect();
        const bar = row
          ?.querySelector("a[aria-hidden]")
          ?.getBoundingClientRect();
        const words = row
          ?.querySelector("[id$=spans]")
          ?.getBoundingClientRect();
        return (
          bounds &&
          box.width > 0 &&
          box.height > 0 &&
          box.top >= bounds.top &&
          box.bottom <= bounds.bottom &&
          (!bar?.width || box.right <= bar.left || box.bottom <= bar.top) &&
          (!words?.height || box.bottom <= words.top)
        );
      }),
    );
  expect(await fits()).toBe(true);
  const timeline = page.getByRole("button", { name: "Timeline", exact: true });
  await timeline.click();
  const words = page.locator("main [id$=spans]");
  await expect(words).toHaveCount(2);
  for (const width of [1280, 1024, 390]) {
    await page.setViewportSize({ width, height: 800 });
    if (width === 390) {
      await expect(timeline).toHaveAttribute("aria-pressed", "false");
      await timeline.click();
    }
    await expect(words).toHaveCount(2);
    await expect(excerpts).toHaveCount(2);
    await timeline.focus();
    for (const index of [0, 1]) {
      await page.keyboard.press("j");
      await expect(rows.nth(index)).toBeFocused();
      await expect(words.nth(index)).toBeVisible();
      expect(await fits(), `${width} px`).toBe(true);
    }
  }
});

for (const state of ["waiting", "failed"] as const) {
  test(`a ${state} comment link opens and focuses its exact text`, async ({
    page,
    context,
  }) => {
    const { task } = await prepare(page, 12);
    await page.goto(`/tasks/${task.identifier}`);
    const box = page.getByRole("textbox", { name: "Comment", exact: true });
    await expect(box).toBeVisible();
    if (state === "failed") {
      await page.route(`**/api/v1/tasks/${task.identifier}/comments`, (route) =>
        route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          body: JSON.stringify({ status: 403, title: "Comment refused" }),
        }),
      );
    }
    await setWorkerOffline(context, true);
    const texts = [
      "Please use the print margins we agreed on yesterday.",
      "Please use the print margins we agreed on today.",
    ] as const;
    const unsent = page.getByRole("region", { name: "Unsent comment" });
    for (const [index, text] of texts.entries()) {
      await box.fill(text);
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(unsent).toHaveCount(index + 1);
      await expect(box).toHaveText("");
    }
    if (state === "failed") {
      await setWorkerOffline(context, false);
      await expect(
        unsent.getByRole("button", { name: "Send again" }),
      ).toHaveCount(2);
      await page.goto("/my-tasks/assigned");
      await expect(
        page.getByRole("heading", { name: "My tasks" }),
      ).toBeVisible();
    }
    const summary = page.getByText(
      state === "waiting"
        ? /2 changes are waiting for the connection/
        : /2 changes need your decision/,
    );
    await summary.click();
    const link = page.getByRole("link", { name: /^2\. .* comment/ });
    await expect(link).toBeVisible();
    await link.click();
    const target = unsent.filter({ hasText: texts[1] });
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await expect(unsent.filter({ hasText: texts[0] })).not.toBeFocused();
  });
}

test("closing Find in comments returns to the end of a long discussion", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const { task } = await prepare(page, 60);
  await page.goto(`/tasks/${task.identifier}`);
  await expect(
    activity(page).getByRole("button", { name: "Show 28 earlier entries" }),
  ).toBeVisible();
  await expect(activity(page).getByRole("article")).toHaveCount(32);
  await expect(activity(page).getByRole("article").last()).toContainText(
    "Confirm heliotrope",
  );
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(activity(page).getByRole("article").last()).toBeInViewport();
  const actions = page.getByRole("button", { name: "Task actions" });
  await expect(actions).toBeInViewport();
  await expect(
    activity(page).getByRole("button", { name: find }),
  ).not.toBeInViewport();
  const originalTop = await page.evaluate(() => window.scrollY);
  for (const close of ["Escape", "button"]) {
    await actions.click();
    await page.getByRole("menuitem", { name: find }).click();
    const search = searchComments(page);
    await expect(search).toBeFocused();
    await expect(search).toBeInViewport();
    await search.fill("Proof note 1.");
    await activity(page)
      .getByRole("button", { name: /Proof note 1\./ })
      .click();
    await expect(activity(page).getByRole("article").first()).toBeFocused();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await activity(page).getByRole("button", { name: find }).click();
    await expect(search).toHaveCount(0);
    await expect(actions).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBe(originalTop);
  }
  for (const close of ["Escape", "button"]) {
    await page.reload();
    await expect(
      activity(page).getByRole("button", { name: "Show 28 earlier entries" }),
    ).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const last = activity(page).getByRole("article").last();
    await expect(last).toBeInViewport();
    const foldedTop = await page.evaluate(() => window.scrollY);
    await actions.click();
    await page.getByRole("menuitem", { name: find }).click();
    const search = searchComments(page);
    await expect(search).toBeFocused();
    await search.fill("Proof note 10.");
    await activity(page)
      .getByRole("button", { name: /Proof note 10\./ })
      .click();
    await expect(
      activity(page).getByRole("button", { name: /Show \d+ earlier/ }),
    ).toHaveCount(0);
    await expect(
      activity(page).getByRole("article").filter({ hasText: "Proof note 10." }),
    ).toBeFocused();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await activity(page).getByRole("button", { name: find }).click();
    await expect(search).toHaveCount(0);
    await expect(actions).toBeFocused();
    await expect(last).toBeInViewport();
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(foldedTop);
  }
});

test("the task history names the recipient of an undone hand-off", async ({
  page,
}) => {
  const { api, tag, team, task, params, reader } = await prepare(page);
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Juniper", handle: `juniper-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  await api.request(updateTaskRoute, {
    params,
    body: { delegateId: agent.id },
  });
  await (await agentApi(agent)).request(updateTaskRoute, {
    params,
    body: { delegateId: reader.user.id, handoffNote: "Which format?" },
  });
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Give back to Juniper…" }).click();
  const dialog = page.getByRole("dialog", { name: "Give back to Juniper…" });
  await dialog.getByRole("button", { name: "Give back" }).click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(
    activity(page).getByText(/took back the task from Juniper/),
  ).toBeVisible();
  await page.reload();
  await expect(
    activity(page).getByText(/took back the task from Juniper/),
  ).toBeVisible();
});
