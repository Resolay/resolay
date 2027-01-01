import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import {
  agentApi,
  changeCheckAnswered,
  nextChangeCheck,
  signedInApi,
  stopFollowingChanges,
} from "./api.ts";
import { test } from "./empty-workspace.ts";
import { ownAddress, uniqueSuffix } from "./instance.ts";
import {
  boxesOf,
  expectNoHorizontalScroll,
  resizeApp,
  showIn,
} from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

async function listedAgents(url: URL) {
  const { api, project } = await workspace(url);
  const reader = await newReader(api, project, undefined, url);
  const add = async (displayName: string) => {
    const agent = await api.request(createAgentRoute, {
      body: { displayName, handle: displayName.toLowerCase() },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Check ${displayName} inventory`,
        assigneeId: reader.user.id,
        delegateId: agent.id,
      },
    });
    return { agent, task };
  };
  const first = await add("Alder");
  const middle = await add("Birch");
  const last = await add("Cedar");
  return { reader, first, middle, last };
}

test("agent groups appear together in name order", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  await stopFollowingChanges(page);
  const { reader, first, middle, last } = await listedAgents(listenUrl);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/agent-tasks", async (route) => {
    held.resolve();
    await release.promise;
    await route.fallback();
  });
  const rows = page.locator("main a[data-row]");
  const loading = page.getByRole("status").filter({ hasText: "Loading…" });
  try {
    await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
    await held.promise;
    await expect(loading).toBeVisible();
    await expect(rows).toHaveCount(0);
    release.resolve();
    await expect(rows).toHaveText([
      first.task.title,
      middle.task.title,
      last.task.title,
    ]);
    await expect(loading).toHaveCount(0);
  } finally {
    release.resolve();
    await page.close();
  }
});

test("agent rows wait until mentions answer or fail", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  await stopFollowingChanges(page);
  const { reader, first, middle, last } = await listedAgents(listenUrl);
  const question = "Which shelves should we count?";
  await (await agentApi(first.agent, undefined, listenUrl)).request(
    createCommentRoute,
    {
      params: { ref: first.task.identifier },
      body: { body: `@${reader.user.handle} ${question}` },
    },
  );
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let fail = false;
  await page.route(
    (url) =>
      url.pathname === "/api/v1/notifications" &&
      url.searchParams.get("holderMentionOnly") === "true",
    async (route) => {
      held.resolve();
      await release.promise;
      if (fail) await route.fulfill({ status: 400 });
      else await route.fallback();
    },
  );
  const rows = page.locator("main a[data-row]");
  const mention = page
    .locator("main li")
    .filter({ hasText: first.task.title })
    .getByText(question);
  try {
    await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
    await held.promise;
    await expect(
      page.getByRole("status").filter({ hasText: "Loading…" }),
    ).toBeVisible();
    await expect(rows).toHaveCount(0);
    await expect(mention).toHaveCount(0);
    release.resolve();
    const titles = [first.task.title, middle.task.title, last.task.title];
    await expect(rows).toHaveText(titles);
    await expect(mention).toBeVisible();
    fail = true;
    await page.reload();
    await expect(
      page.getByRole("alert").filter({ hasText: "Mentions could not load." }),
    ).toBeVisible();
    await expect(rows).toHaveText(titles);
  } finally {
    release.resolve();
    await page.close();
  }
});

test("people can inspect an agent's visible work and retry its list", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const visible = await api.request(createProjectRoute, {
    body: { key: `V${tag.toUpperCase()}`, name: "Design studio" },
  });
  const hidden = await api.request(createProjectRoute, {
    body: { key: `H${tag.toUpperCase()}`, name: "Finance studio" },
  });
  const reader = await newReader(api, visible);
  const displayName = `Maple ${tag}`;
  const agent = await api.request(createAgentRoute, {
    body: { displayName, handle: `maple-${tag}` },
  });
  for (const project of [visible, hidden]) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
  }
  for (const [projectId, title] of [
    [visible.id, "Prepare print samples"],
    [visible.id, "Update sizing chart"],
    [hidden.id, "Review budget forecast"],
  ] as const) {
    await api.request(createTaskRoute, {
      body: { projectId, title, assigneeId: agent.id },
    });
  }
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  const agentTasks = (url: URL) =>
    url.pathname === "/api/v1/tasks" &&
    url.searchParams.get("holder") === agent.id;
  await page.route(agentTasks, (route) => route.fulfill({ status: 400 }), {
    times: 1,
  });
  const teamStatuses = (url: URL) =>
    url.pathname === `/api/v1/projects/${visible.key}/statuses`;
  await page.route(teamStatuses, async (route) =>
    (await page.evaluate(() => document.body.dataset.retryStatuses === "true"))
      ? route.fallback()
      : route.fulfill({ status: 400 }),
  );
  await page.goto(`/agents?agent=${agent.id}`);
  await expect(page.getByText("Could not load tasks")).toBeVisible();
  await page.getByRole("button", { name: "Retry" }).click();
  const rows = page.locator("main a[data-row]").filter({
    hasText: /Prepare print samples|Update sizing chart|Review budget forecast/,
  });
  await expect(rows).toHaveText([
    "Prepare print samples",
    "Update sizing chart",
  ]);
  await expect(page.getByText("Review budget forecast")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: `${displayName}, 2 visible open tasks` }),
  ).toBeVisible();
  await expect(page.getByText("Nothing is waiting for you")).toBeVisible();
  await expect(page.getByRole("link", { name: "Waiting for you" })).toHaveCount(
    0,
  );

  const statusesError = page
    .getByRole("alert")
    .filter({ hasText: "Could not load team statuses" });
  await expect(statusesError).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Status: Unknown" }).first(),
  ).toBeDisabled();
  await page.evaluate(() => {
    document.addEventListener(
      "click",
      () => {
        document.body.dataset.retryStatuses = "true";
      },
      { capture: true, once: true },
    );
  });
  await statusesError.getByRole("button", { name: "Retry" }).click();
  await expect(statusesError).toHaveCount(0);
  await rows.first().focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog")).toContainText("Prepare print samples");
  await page.keyboard.press("Escape");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("x");
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(1);
});

test("a member sees the handle and owner of one agent without tasks, and no owner for a missing agent", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const tag = uniqueSuffix();
  const reader = await newReader(api, project);
  const keeper = `Keeper ${tag} ${"Lighthouse ".repeat(7).trim()}`;
  const owner = await newReader(api, project, keeper);
  await api.request(updateUserRoute, {
    params: { id: owner.user.id },
    body: { role: "admin" },
  });
  const short = await api.request(createAgentRoute, {
    body: { displayName: `Elm ${tag}`, handle: `elm-${tag}` },
  });
  const long = await owner.api.request(createAgentRoute, {
    body: {
      displayName: `Beacon ${tag} ${"Northharbor".repeat(7)}`,
      handle: `beacon-${tag}`,
    },
  });
  const adminReads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/agents")) adminReads.push(pathname);
  });
  const main = page.getByRole("main");
  const profile = main.getByText("Owner: ");
  await openSignedIn(page, reader.api, `/agents?agent=${short.id}`);
  await showIn(page, {
    viewport: { width: 1321, height: 979 },
    colorScheme: "dark",
  });
  await expect(profile).toHaveText(`@${short.handle} · Owner: Ada Admin`);
  await expect(main.getByText("No visible open tasks")).toBeVisible();
  await expectNoHorizontalScroll(page);

  await page.goto(`/agents?agent=${long.id}`);
  await expect(profile).toHaveText(`@${long.handle} · Owner: ${keeper}`);
  await expectNoHorizontalScroll(page);
  const [area, title, line] = await boxesOf(
    main,
    page.getByRole("heading", { level: 1, name: long.displayName }),
    profile,
  );
  for (const box of [title, line]) {
    expect(box?.x).toBeGreaterThanOrEqual(area.x);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(
      area.x + area.width,
    );
  }

  await api.request(updateAgentRoute, {
    params: { id: long.id },
    body: { deactivated: true },
  });
  await api.request(updateUserRoute, {
    params: { id: owner.user.id },
    body: { deactivated: true },
  });
  await page.reload();
  await expect(profile).toHaveText(
    `@${long.handle} · Owner: ${keeper} (suspended)`,
  );

  await page.route("**/api/v1/actors?*", async (route) => {
    const response = await route.fetch();
    const { data, ...rest } = await response.json();
    const known = data.filter(({ id }: { id: string }) => id !== owner.user.id);
    await route.fulfill({ response, json: { ...rest, data: known } });
  });
  await page.reload();
  await expect(profile).toHaveText(`@${long.handle} · Owner: A former member`);

  await page.goto(`/agents?agent=${reader.user.id}`);
  await expect(main.getByText("Agent not found")).toBeVisible();
  await expect(profile).toHaveCount(0);
  expect(adminReads).toEqual([]);
});

test("changes refresh agents with work and bring in new agents", async ({
  emptyWorkspace: { page, url },
}) => {
  const { api, project } = await workspace(url);
  const tag = uniqueSuffix();
  const active = await api.request(createAgentRoute, {
    body: { displayName: `Pine ${tag}`, handle: `pine-${tag}` },
  });
  const former = await api.request(createAgentRoute, {
    body: { displayName: `Alder ${tag}`, handle: `alder-${tag}` },
  });
  const idle = await api.request(createAgentRoute, {
    body: { displayName: `Willow ${tag}`, handle: `willow-${tag}` },
  });
  for (const agent of [active, former]) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
  }
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Label parts ${tag}`,
      assigneeId: former.id,
    },
  });
  await api.request(updateAgentRoute, {
    params: { id: former.id },
    body: { deactivated: true },
  });
  await setAgentMember(idle.id);
  async function setAgentMember(actorId: typeof idle.id) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId },
      body: { role: "member" },
    });
  }
  for (let number = 0; number < 9; number++) {
    await api.request(createAgentRoute, {
      body: {
        displayName: `Reserve ${number}`,
        handle: `reserve-${tag}-${number}`,
      },
    });
  }
  await page.clock.install();
  const reader = await newReader(api, project, undefined, url);
  await openSignedIn(page, reader.api);
  let batchReads = 0;
  let firstPageReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/agent-tasks") batchReads++;
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.has("holderActivity") &&
      !url.searchParams.has("cursor")
    )
      firstPageReads++;
  });
  const navigation = page.getByRole("navigation", { name: "Main" });
  const agents = navigation.getByRole("link", { name: "Agents" });
  await agents.click();
  const heading = page.getByRole("heading", {
    name: `${former.displayName} (deactivated), 1 visible open task`,
  });
  await expect(heading).toBeVisible();
  const idleList = page.getByText(/^No visible open tasks:/);
  await expect(
    idleList.getByRole("link", { name: idle.displayName }),
  ).toBeVisible();
  expect(batchReads).toBe(1);
  expect(firstPageReads).toBe(0);
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { title: `Count parts ${tag}` },
  });
  const { task: assigned } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Inspect parts ${tag}`,
      assigneeId: idle.id,
    },
  });
  await nextChangeCheck(page);
  await expect(
    page.getByRole("heading", {
      name: `${idle.displayName}, 1 visible open task`,
    }),
  ).toBeVisible();
  await expect(
    idleList.getByRole("link", { name: idle.displayName }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: new RegExp(assigned.title) }),
  ).toBeVisible();
  expect(batchReads).toBe(2);
  expect(firstPageReads).toBe(0);
  const newcomer = await api.request(createAgentRoute, {
    body: { displayName: `Birch ${tag}`, handle: `birch-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: newcomer.id },
    body: { role: "member" },
  });
  const { task: dependency } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Check parts ${tag}`,
      assigneeId: newcomer.id,
    },
  });
  await page.clock.fastForward(5_000);
  await expect(
    page.getByRole("link", { name: new RegExp(`Count parts ${tag}`) }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: `${newcomer.displayName}, 1 visible open task`,
    }),
  ).toBeVisible();
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await expect(
    page.getByRole("heading", { name: "My tasks", level: 1 }),
  ).toBeVisible();
  await agents.click();
  await expect(heading).toBeVisible();

  await page.goto("/agents?blocked=true");
  await expect(page.getByText("No blocked tasks")).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { blockedBy: [dependency.id] },
  });
  await page.clock.fastForward(5_000);
  await expect(heading).toBeVisible();
});

test("expanded agent work stays expanded after leaving and returning", async ({
  emptyWorkspace: { page, url },
}) => {
  test.setTimeout(60_000);
  const { api, project } = await workspace(url);
  const tag = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Aspen ${tag}`, handle: `aspen-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const add = (title: string) =>
    api.request(createTaskRoute, {
      body: { projectId: project.id, title, assigneeId: agent.id },
    });
  for (let number = 1; number <= 50; number++)
    await add(`Pack sample ${number}`);
  const { task } = await add("Pack the final sample");

  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, (await newReader(api, project, undefined, url)).api);
  await following;
  const navigation = page.getByRole("navigation", { name: "Main" });
  const agents = navigation.getByRole("link", { name: "Agents" });
  await agents.click();
  const group = page.getByRole("region", {
    name: agent.displayName,
    exact: true,
  });
  await expect(group.getByRole("heading")).toHaveAccessibleName(
    `${agent.displayName}, at least 50 visible open tasks`,
  );
  await group.getByRole("button", { name: "Show more" }).click();
  await expect(
    group.getByRole("link", { name: /Pack the final sample/ }),
  ).toBeVisible();
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await expect(
    page.getByRole("heading", { name: "My tasks", level: 1 }),
  ).toBeVisible();
  await agents.click();
  await expect(group.getByRole("heading")).toHaveAccessibleName(
    `${agent.displayName}, 51 visible open tasks`,
  );
  await page.keyboard.press("End");
  await expect(
    group.getByRole("link", { name: /Pack the final sample/ }),
  ).toBeVisible();
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { title: "Seal the final sample" },
  });
  await nextChangeCheck(page);
  await expect(
    group.getByRole("link", { name: /Seal the final sample/ }),
  ).toBeVisible();
  await expect(group.getByRole("heading")).toHaveAccessibleName(
    `${agent.displayName}, 51 visible open tasks`,
  );
});

test("a change noticed during the first batch leads to another read", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  const { api } = await workspace(listenUrl);
  const { reader, first } = await listedAgents(listenUrl);
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let batches = 0;
  await page.route("**/api/v1/agent-tasks", async (route) => {
    if (++batches !== 1) return route.fallback();
    const response = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  await page.clock.install();
  const following = changeCheckAnswered(page);
  try {
    await openSignedIn(
      page,
      reader.api,
      new URL("/my-tasks/assigned", listenUrl).href,
    );
    await following;
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Agents" })
      .click();
    await captured.promise;
    await expect(
      page.getByRole("status").filter({ hasText: "Loading…" }),
    ).toBeVisible();
    await expect(page.getByText("Nothing is waiting for you")).toBeVisible();
    const readAfterChange = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return (
        url.pathname === "/api/v1/tasks" && url.searchParams.has("waiting")
      );
    });
    await api.request(updateTaskRoute, {
      params: { ref: first.task.identifier },
      body: { title: "Check the corrected inventory" },
    });
    await nextChangeCheck(page);
    await readAfterChange;
    release.resolve();
    await expect(
      page.getByRole("link", { name: new RegExp(first.task.title) }),
    ).toBeVisible();
    await nextChangeCheck(page);
    await expect(
      page.getByRole("link", { name: /Check the corrected inventory/ }),
    ).toBeVisible();
    expect(batches).toBe(2);
  } finally {
    release.resolve();
    await page.close();
  }
});

test("an interrupted first batch is read again on return online", async ({
  page,
  context,
  emptyInstance: { listenUrl },
}) => {
  await stopFollowingChanges(page);
  const { reader, first } = await listedAgents(listenUrl);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    "**/api/v1/agent-tasks",
    async (route) => {
      held.resolve();
      await release.promise;
      await route.abort();
    },
    { times: 1 },
  );
  try {
    await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
    await held.promise;
    await expect(
      page.getByRole("status").filter({ hasText: "Loading…" }),
    ).toBeVisible();
    await setWorkerOffline(context, true);
    await expect(page.getByText("Not available offline")).toBeVisible();
    await setWorkerOffline(context, false);
    await expect(
      page.getByRole("link", { name: new RegExp(first.task.title) }),
    ).toBeVisible();
  } finally {
    release.resolve();
    await setWorkerOffline(context, false);
    await page.close();
  }
});

test("started work appears first ahead of a long backlog", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  const { api, project } = await workspace(listenUrl);
  const { reader, first } = await listedAgents(listenUrl);
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const backlog = data.find(({ type }) => type === "backlog");
  const started = data.find(({ type }) => type === "started");
  if (!backlog || !started) throw new Error("Missing statuses");
  for (let number = 1; number <= 59; number++)
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Queue item ${number}`,
        assigneeId: first.agent.id,
        statusId: backlog.id,
      },
    });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Check the shipment",
      assigneeId: first.agent.id,
      statusId: started.id,
    },
  });
  await page.clock.setFixedTime(Date.now() + 5 * 60 * 60_000);
  await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
  const group = page.getByRole("region", {
    name: first.agent.displayName,
    exact: true,
  });
  const rows = group.locator("a[data-row]");
  await expect(rows).toHaveCount(50);
  await expect(rows.first()).toHaveText(task.title);
  await expect(rows.first()).toHaveAccessibleDescription(
    /no update for 5 hours/,
  );
  await expect(rows.nth(1)).toHaveAccessibleDescription(/no update yet, 5 h/);
});

test("Show more and a failed refresh retain the loaded rows", async ({
  emptyWorkspace: { page, url },
}) => {
  test.setTimeout(90_000);
  const { api, project } = await workspace(url);
  const { reader, first } = await listedAgents(url);
  for (let number = 2; number <= 102; number++)
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Pack item ${number}`,
        assigneeId: first.agent.id,
      },
    });
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api);
  await following;
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Agents" })
    .click();
  const group = page.getByRole("region", {
    name: first.agent.displayName,
    exact: true,
  });
  const heading = group.getByRole("heading");
  const rows = group.locator("a[data-row]");
  const more = group.getByRole("button", { name: "Show more" });
  for (const count of [50, 100]) {
    await expect(heading).toHaveAccessibleName(new RegExp(`at least ${count}`));
    await expect(rows).toHaveCount(count);
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("holder") === first.agent.id &&
        url.searchParams.has("cursor"),
      async (route) => {
        held.resolve();
        await release.promise;
        await route.fallback();
      },
      { times: 1 },
    );
    try {
      await more.focus();
      await page.keyboard.press("Enter");
      await held.promise;
      await expect(rows).toHaveCount(count);
      await expect(more).toBeDisabled();
      await expect(more).toBeFocused();
    } finally {
      release.resolve();
    }
  }
  await expect(rows).toHaveCount(102);
  await group
    .getByRole("link", { name: first.agent.displayName, exact: true })
    .click();
  await expect(page.locator("main a[data-row]")).toHaveCount(102);
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(rows).toHaveCount(102);

  await page.route(
    "**/api/v1/agent-tasks",
    (route) => route.fulfill({ status: 400 }),
    { times: 1 },
  );
  await api.request(updateTaskRoute, {
    params: { ref: first.task.identifier },
    body: { title: "Pack the inventory" },
  });
  await nextChangeCheck(page);
  const retry = group.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  await expect(rows).toHaveCount(102);
  await retry.click();
  await expect(
    group.getByRole("link", { name: /Pack the inventory/ }),
  ).toBeVisible();
  await expect(rows).toHaveCount(102);
  await expect(retry).toHaveCount(0);
});

test("a row says when the agent last wrote on the task", async ({ page }) => {
  const { api, project } = await workspace();
  const tag = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Rowan ${tag}`, handle: `rowan-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const started = statuses.find(({ type }) => type === "started");
  if (!started) throw new Error("Missing started status");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      statusId: started.id,
      title: `Fold leaflets ${tag}`,
      assigneeId: agent.id,
    },
  });
  await page.clock.install();
  await openSignedIn(page, (await newReader(api, project)).api);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Agents" })
    .click();
  const row = page.getByRole("link", {
    name: new RegExp(`Fold leaflets ${tag}`),
  });
  await expect(row).toHaveAccessibleDescription(
    new RegExp(`no update yet, under 1 min with ${agent.displayName}`),
  );
  await (await agentApi(agent)).request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { type: "agent_progress", body: "Half of them are folded." },
  });
  await page.clock.fastForward(5_000);
  await expect(row).toHaveAccessibleDescription(/last update just now/);
  await page.clock.fastForward("02:01:00");
  await expect(row).toHaveAccessibleDescription(/no update for 2 hours/);
  await page.clock.fastForward("22:00:00");
  await expect(row).toHaveAccessibleDescription(/no update for 1 day/);
});

test("My agents and All agents switch defaults by ownership, stays in the address, and supports Back", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  await stopFollowingChanges(page);
  const { api, project } = await workspace(listenUrl);
  const tag = uniqueSuffix();
  const credentials = {
    email: `lead-${tag}@example.test`,
    password: passphrases.reader,
  };
  const address = ownAddress();
  const secondAdmin = await joinByInvite(
    api,
    {
      ...credentials,
      handle: `lead-${tag}`,
      displayName: `Lead ${tag}`,
      role: "admin",
    },
    address,
  );
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: secondAdmin.id },
    body: { role: "member" },
  });
  const secondApi = await signedInApi(credentials, address, listenUrl);
  const reader = await newReader(api, project, undefined, listenUrl);

  const ownAgent = await api.request(createAgentRoute, {
    body: { displayName: `Cedar ${tag}`, handle: `cedar-${tag}` },
  });
  const otherAgent = await secondApi.request(createAgentRoute, {
    body: { displayName: `Linden ${tag}`, handle: `linden-${tag}` },
  });
  for (const agent of [ownAgent, otherAgent]) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
  }
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Audit Cedar ${tag}`,
      assigneeId: ownAgent.id,
    },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Audit Linden ${tag}`,
      assigneeId: otherAgent.id,
    },
  });

  await openSignedIn(page, api, new URL("/agents", listenUrl).href);
  const scopeGroup = page.getByRole("group", { name: "Agents shown" });
  const myButton = scopeGroup.getByRole("button", { name: "My agents" });
  const allButton = scopeGroup.getByRole("button", { name: "All agents" });
  const rows = page.locator("main a[data-row]");

  await expect(myButton).toHaveAttribute("aria-pressed", "true");
  await expect(allButton).toHaveAttribute("aria-pressed", "false");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`]);

  await allButton.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/agents\?scope=all$/);
  await expect(allButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);

  await page.reload();
  await expect(allButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);

  await page.goBack();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(myButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`]);

  await allButton.click();
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);
  await page
    .getByRole("link", { name: otherAgent.displayName, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`agent=${otherAgent.id}`));
  await expect(rows).toHaveText([`Audit Linden ${tag}`]);
  await page.getByRole("link", { name: "All agents" }).click();
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);

  const savedView = await api.request(createViewRoute, {
    body: { teamId: project.id, name: `Open ${tag}`, shared: true, filter: [] },
  });
  await page.goto(new URL(`/agents?view=${savedView.id}`, listenUrl).href);
  await expect(allButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);

  await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
  await expect(allButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);
  await myButton.click();
  await expect(page).toHaveURL(/\/agents\?scope=mine$/);
  await expect(page.getByText("You own no agents")).toBeVisible();
  await page.goBack();
  await expect(allButton).toHaveAttribute("aria-pressed", "true");
  await expect(rows).toHaveText([`Audit Cedar ${tag}`, `Audit Linden ${tag}`]);
});

test("quiet in-progress tasks stand first in warning color, >7d fold, and times stay live", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  await stopFollowingChanges(page);
  const { api, project } = await workspace(listenUrl);
  const reader = await newReader(api, project, undefined, listenUrl);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const started = statuses.find(({ type }) => type === "started");
  if (!started) throw new Error("Missing started status");

  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Haru", handle: "haru" },
  });
  const second = await api.request(createAgentRoute, {
    body: { displayName: "Koda", handle: "koda" },
  });
  for (const each of [agent, second]) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: each.id },
      body: { role: "member" },
    });
  }
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Approve release notes",
      assigneeId: reader.user.id,
      statusId: started.id,
    },
  });
  const specs = [
    { title: "Old migration check", ageMs: 144 * 24 * 60 * 60_000 },
    { title: "Stale cache audit", ageMs: 9 * 24 * 60 * 60_000 },
    { title: "SAML assertion writer", ageMs: 5 * 60 * 60_000 },
    { title: "Session cookie check", ageMs: 2 * 60 * 60_000 },
    { title: "Fresh build step", ageMs: 10 * 60_000 },
    { title: "Near-quiet lint step", ageMs: 115 * 60_000 },
  ];
  const ageByTitle = new Map<string, number>();
  for (const spec of specs) {
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: spec.title,
        assigneeId: reader.user.id,
        delegateId: agent.id,
        statusId: started.id,
      },
    });
    ageByTitle.set(spec.title, spec.ageMs);
  }
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Koda active task",
      assigneeId: reader.user.id,
      delegateId: second.id,
      statusId: started.id,
    },
  });

  const baseTime = Date.parse("2026-12-26T10:00:00Z");
  await page.clock.install({ time: baseTime });
  let batchReads = 0;
  await page.route("**/api/v1/agent-tasks", async (route) => {
    batchReads++;
    const response = await route.fetch();
    const json = (await response.json()) as {
      data: Array<{
        agentId: string;
        data: Array<{
          title: string;
          holderActedAt?: string | null;
          holderSince?: string | null;
        }>;
      }>;
    };
    for (const group of json.data) {
      for (const task of group.data) {
        const ageMs = ageByTitle.get(task.title);
        if (ageMs !== undefined) {
          const at = new Date(baseTime - ageMs).toISOString();
          task.holderActedAt = at;
          task.holderSince = at;
        }
      }
    }
    await route.fulfill({ response, json });
  });

  await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
  await expect(
    page.getByRole("link", { name: /^Waiting for you · 1/ }),
  ).toBeVisible();

  const haru = page.getByRole("region", { name: "Haru", exact: true });
  const rows = haru.locator("a[data-row]");
  await expect(rows).toHaveText([
    "SAML assertion writer",
    "Session cookie check",
    "Fresh build step",
    "Near-quiet lint step",
  ]);
  await expect(rows.first()).toHaveAccessibleDescription(
    /no update for 5 hours/,
  );
  const quietColor = await haru
    .getByText("no update for 5 hours")
    .evaluate((el) => getComputedStyle(el).color);
  const activeColor = await haru
    .getByText("last update 10 min ago")
    .evaluate((el) => getComputedStyle(el).color);
  expect(quietColor).not.toBe(activeColor);

  const fold = haru.getByRole("button", {
    name: "2 tasks silent for more than 7 days",
  });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await fold.focus();
  await page.keyboard.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(rows).toHaveText([
    "SAML assertion writer",
    "Session cookie check",
    "Fresh build step",
    "Near-quiet lint step",
    "Stale cache audit",
    "Old migration check",
  ]);
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(4);

  await page.clock.fastForward(10 * 60_000);
  await expect(rows).toHaveText([
    "SAML assertion writer",
    "Session cookie check",
    "Near-quiet lint step",
    "Fresh build step",
  ]);
  await expect(rows.nth(2)).toHaveAccessibleDescription(
    /no update for 2 hours/,
  );
  expect(batchReads).toBe(1);

  for (const width of [1280, 390]) {
    await resizeApp(page, { width, height: 850 });
    await expectNoHorizontalScroll(page);
  }
});
