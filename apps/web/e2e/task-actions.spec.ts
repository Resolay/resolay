import {
  archiveTaskRoute,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ locale: "en-US", hasTouch: true, serviceWorkers: "block" });

const actions = (page: Page) =>
  page.getByRole("button", { name: "Task actions" });
const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
const line = (page: Page) => page.locator("[data-task-context]");
const open = (page: Page, identifier: string) =>
  page.goto(`/tasks/${identifier}`);
const title = "Inspect the north pier before high tide";
const instruction = "Check all the western mooring posts.";
const answer = "The posts have been checked and marked.";

async function fixture(delegate = false) {
  const { api } = await workspace();
  const key = `P${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: {
      key,
      name: "Harbor Maintenance and Inspection",
      visibility: "private",
    },
  });
  const reader = await newReader(api, team, "Observer");
  const teammate = delegate
    ? await newReader(api, team, "Coordinator")
    : reader;
  const agent = await api.request(createAgentRoute, {
    body: { handle: `cove-${key.toLowerCase()}`, displayName: "Cove" },
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: agent.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title,
      assigneeId: teammate.user.id,
      priority: 1,
    },
  });
  const params = { ref: task.identifier };
  const assign = (delegateId = delegate ? reader.user.id : agent.id) =>
    api.request(updateTaskRoute, {
      params,
      body: { delegateId, handoffNote: instruction },
    });
  const stored = () => api.request(getTaskRoute, { params, query: {} });
  return { api, team, task, reader, agent, params, assign, stored };
}

async function visibleBoxes<T extends [Locator, ...Locator[]]>(...targets: T) {
  for (const target of targets) await expect(target).toBeVisible();
  return boxesOf(...targets);
}

async function scrollToEnd(page: Page) {
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await expect(line(page)).toBeInViewport({ ratio: 1 });
  await expect(actions(page)).toBeInViewport({ ratio: 1 });
  return page.evaluate(() => scrollY);
}

for (const width of [390, 1280]) {
  test(`three taps delegate from the end of the discussion at ${width} pixels`, async ({
    page,
  }) => {
    const { api, reader, agent, task, params, stored } = await fixture();
    let last: string | undefined;
    for (let index = 1; index <= 40; index++) {
      const comment = await api.request(createCommentRoute, {
        params,
        body: { body: `Inspection entry ${index}. The deck is dry.` },
      });
      last = comment.id;
    }
    await page.setViewportSize({ width, height: 844 });
    await installApiSession(page, reader.api);
    await open(page, task.identifier);
    await expect(actions(page)).toBeVisible();
    const dialog = page.getByRole("dialog", { name: "Delegate to…" });
    await page.keyboard.press("d");
    await dialog.getByLabel("Delegate", { exact: true }).selectOption(agent.id);
    await dialog
      .getByRole("textbox", { name: "Hand-off note" })
      .fill(instruction);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const reads: URL[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        request.method() === "GET" &&
        url.pathname.endsWith(`/tasks/${task.identifier}`)
      )
        reads.push(url);
    });
    await page.goto(`/tasks/${task.identifier}#comment-${last}`);
    const anchor = page.locator(`#comment-${last}`);
    await expect(anchor).toBeFocused();
    const [entry, context] = await visibleBoxes(anchor, line(page));
    expect(entry.y).toBeGreaterThan(context.y + context.height);
    const comment = page.getByRole("textbox", { name: "Comment", exact: true });
    await expect(comment).toBeVisible();
    const at = await scrollToEnd(page);
    await expect(line(page)).toHaveText(`${task.identifier} · ${title}`);
    const [menu, heading, editor] = await visibleBoxes(
      actions(page),
      line(page),
      comment,
    );
    expect(menu.y).toBe(heading.y);
    expect(editor.y).toBeGreaterThan(heading.y + heading.height);
    await actions(page).tap();
    await page.getByRole("menuitem", { name: "Delegate to…" }).tap();
    await expect(dialog.getByLabel("Delegate", { exact: true })).toHaveValue(
      agent.id,
    );
    expect(await page.evaluate(() => scrollY)).toBe(at);
    await dialog.getByRole("button", { name: "Delegate", exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(actions(page)).toBeFocused();
    expect((await stored()).delegateId).toBe(agent.id);
    expect(reads.length).toBeGreaterThan(0);
    for (const url of reads)
      expect(url.searchParams.get("include")?.split(",") ?? []).not.toContain(
        "relay",
      );

    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(async () => (await stored()).delegateId).toBeNull();
  });
}

test("the keyboard and Properties share the hand-back note and Activity keeps both hand-offs", async ({
  page,
}) => {
  const { api, reader, task, agent, params, assign } = await fixture(true);
  await assign();
  await installApiSession(page, reader.api);
  await open(page, task.identifier);
  await page
    .getByRole("link", { name: "Harbor Maintenance and Inspection" })
    .last()
    .focus();
  await page.keyboard.press("Tab");
  await expect(actions(page)).toBeFocused();
  const openWithKeyboard = async () => {
    await page.keyboard.press("Enter");
    const delegate = page.getByRole("menuitem", { name: "Delegate to…" });
    await expect(delegate).toBeVisible();
    const first = page.getByRole("menuitem").first();
    await expect(first).toBeFocused();
    if ((await first.textContent()) === "Move to team…")
      await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("menuitem", { name: "Find in comments" }),
    ).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(delegate).toBeFocused();
  };
  await openWithKeyboard();
  await page.keyboard.press("Escape");
  await expect(actions(page)).toBeFocused();
  await openWithKeyboard();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Hand back" })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Hand back" });
  await dialog.getByRole("textbox", { name: "Hand-off note" }).fill(answer);
  await page.keyboard.press("Escape");
  await expect(actions(page)).toBeFocused();
  await page
    .getByRole("region", { name: "Properties" })
    .getByRole("button", { name: "Hand back" })
    .click();
  await expect(
    dialog.getByRole("textbox", { name: "Hand-off note" }),
  ).toHaveText(answer);
  await page.keyboard.press("Escape");
  await actions(page).click();
  await page.getByRole("menuitem", { name: "Hand back" }).click();
  await dialog.getByRole("button", { name: "Hand back" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    activity(page).getByText("delegated the task to Observer", {
      exact: false,
    }),
  ).toHaveCount(1);
  await expect(
    activity(page).getByText("handed the task back to the assignee", {
      exact: false,
    }),
  ).toHaveCount(1);
  for (const note of [instruction, answer])
    await expect(activity(page).getByText(note, { exact: true })).toBeVisible();

  const readOnly = await agentApi(agent, "read");
  const { relay } = await readOnly.request(getTaskRoute, {
    params,
    query: { include: "relay" },
  });
  expect(
    relay?.flatMap(({ handoff }) => (handoff ? [handoff.body] : [])),
  ).toEqual([instruction, answer]);
  const { data: timeline } = await readOnly.request(getTaskTimelineRoute, {
    params,
  });
  expect(
    timeline.flatMap((item) =>
      item.kind === "change" && item.handoff ? [item.handoff.body] : [],
    ),
  ).toEqual([instruction, answer]);
  await expect(
    readOnly.request(updateTaskRoute, {
      params,
      body: { delegateId: agent.id },
    }),
  ).rejects.toMatchObject({ slug: "forbidden" });
  const entry = page.getByRole("menuitem", { name: "Delegate to…" });
  await setWorkerOffline(page.context(), true);
  await actions(page).click();
  await expect(entry).toBeDisabled();
  await expect(entry).toHaveAccessibleDescription("You're offline");
  await page.keyboard.press("Escape");
  await setWorkerOffline(page.context(), false);
  await api.request(archiveTaskRoute, { params });
  await open(page, task.identifier);
  await expect(activity(page)).toContainText(instruction);
  await expect(activity(page)).toContainText(answer);
  await expect(page.getByText("Relay trail", { exact: true })).toHaveCount(0);
  await actions(page).click();
  await expect(
    page.getByRole("menuitem", { name: "Delegate to…" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("menuitem", { name: "Delegate to…" }),
  ).toHaveAccessibleDescription("This task is archived");
});

test("the hand-off dialog reports a refusal after access is lost while Task actions is open", async ({
  page,
}) => {
  const { api, team, reader, agent, task, stored } = await fixture();
  await installApiSession(page, reader.api);
  await open(page, task.identifier);
  await actions(page).click();
  const entry = page.getByRole("menuitem", { name: "Delegate to…" });
  await expect(entry).toBeEnabled();
  const refresh = Promise.withResolvers<void>();
  await page.route("**/api/v1/projects?*", async (route) => {
    await refresh.promise;
    await route.fallback();
  });
  try {
    await api.request(removeProjectMemberRoute, {
      params: { key: team.key, actorId: reader.user.id },
    });
    await entry.click();
    const dialog = page.getByRole("dialog", { name: "Delegate to…" });
    await dialog.getByLabel("Delegate", { exact: true }).selectOption(agent.id);
    await dialog
      .getByRole("textbox", { name: "Hand-off note" })
      .fill(instruction);
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(
      "you no longer have access",
    );
    expect((await stored()).delegateId).toBeNull();
  } finally {
    refresh.resolve();
  }
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
});

test("phone row targets are separate and larger text moves titles and timestamps onto available lines", async ({
  page,
}) => {
  const { reader, task, team, agent, assign } = await fixture();
  await assign();
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("link", { name: `${task.identifier} ${title}` }),
  });
  const status = row.getByRole("button", { name: /^Status:/ });
  const priority = row.getByRole("button", { name: /^Priority:/ });
  const select = row.getByRole("checkbox");
  const held = row.locator('[title^="With Cove since"]');
  const since = row.locator('[title^="Backlog since"]');
  await page.goto(`/teams/${team.key}`);
  const areas = await visibleBoxes(select, priority, status, held, since);
  for (const [i, first] of areas.entries()) {
    expect(first.width).toBeGreaterThanOrEqual(24);
    expect(first.height).toBeGreaterThanOrEqual(24);
    for (const second of areas.slice(i + 1)) {
      expect(
        first.x + first.width <= second.x ||
          second.x + second.width <= first.x ||
          first.y + first.height <= second.y ||
          second.y + second.height <= first.y,
      ).toBe(true);
    }
  }

  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      document.documentElement.style.fontSize = "200%";
    });
  });
  await open(page, task.identifier);
  const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
  const [teamLink, write, trail] = await visibleBoxes(
    breadcrumb.getByRole("link", { name: team.name }),
    page.getByRole("button", { name: "Write a comment" }),
    breadcrumb,
  );
  expect(teamLink.width).toBeGreaterThan(100);
  expect(write.y).toBeGreaterThanOrEqual(trail.y + trail.height);

  await page.goto("/inbox");
  const inboxLink = page.getByRole("link", { name: new RegExp(title) });
  const [inboxAction, time] = await visibleBoxes(
    page.getByRole("button", { name: `Actions for ${title}` }),
    inboxLink.locator("time"),
  );
  expect(time.x + time.width).toBeLessThan(inboxAction.x);

  const agentPath = `/agents?agent=${agent.id}`;
  for (const path of [agentPath, `/teams/${team.key}`]) {
    await page.goto(path);
    const [name, button, stamp] = await visibleBoxes(
      row.getByRole("link", { name: `${task.identifier} ${title}` }),
      status,
      ...(path === agentPath ? [] : [since]),
    );
    expect(name.width).toBeGreaterThan(200);
    expect(name.y).toBeGreaterThanOrEqual(button.y + button.height);
    if (path !== agentPath)
      expect(stamp?.y).toBeGreaterThanOrEqual(button.y + button.height);
    await expectNoHorizontalScroll(page);
  }
});
