import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import {
  agentApi,
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { test } from "./empty-workspace.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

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

test("agent groups appear in order when the single request finishes", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
  const { reader, first, middle, last } = await listedAgents(listenUrl);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/v1/agent-tasks",
    async (route) => {
      held.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  const rows = page.locator("main a[data-row]");
  const loading = page.getByRole("status").filter({ hasText: "Loading…" });
  try {
    await openSignedIn(page, reader.api, new URL("/agents", listenUrl).href);
    await held.promise;
    await expect(page.getByText("Nothing is waiting for you")).toBeVisible();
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

test("agent rows appear when mentions fail and show the mention after retry", async ({
  page,
  emptyInstance: { listenUrl },
}) => {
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
  let tries = 0;
  await page.route(
    (url) =>
      url.pathname === "/api/v1/notifications" &&
      url.searchParams.get("holderMentionOnly") === "true",
    async (route) => {
      tries += 1;
      if (tries === 1) {
        await route.fulfill({
          status: 503,
          contentType: "application/problem+json",
          body: JSON.stringify({
            type: "about:blank",
            title: "Service Unavailable",
            status: 503,
          }),
        });
        return;
      }
      held.resolve();
      await release.promise;
      await route.fallback();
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
    await expect(rows).toHaveText([
      first.task.title,
      middle.task.title,
      last.task.title,
    ]);
    await expect(mention).toHaveCount(0);
    release.resolve();
    await expect(mention).toBeVisible();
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
  const agentTasks = (url: URL) => url.pathname === "/api/v1/agent-tasks";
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
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Agents" })
    .click();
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
  for (const agent of [former, idle]) {
    await api.request(updateAgentRoute, {
      params: { id: agent.id },
      body: { deactivated: true },
    });
  }
  await page.clock.install();
  const reader = await newReader(api, project, undefined, url);
  await openSignedIn(page, reader.api);
  let idleReads = 0;
  let agentTaskReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("holder") === idle.id
    )
      idleReads++;
    if (url.pathname === "/api/v1/agent-tasks") agentTaskReads++;
  });
  const navigation = page.getByRole("navigation", { name: "Main" });
  const agents = navigation.getByRole("link", { name: "Agents" });
  await agents.click();
  const heading = page.getByRole("heading", {
    name: `${former.displayName} (deactivated), 1 visible open task`,
  });
  await expect(heading).toBeVisible();
  expect(idleReads).toBe(0);
  expect(agentTaskReads).toBe(1);
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { title: `Count parts ${tag}` },
  });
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
  expect(idleReads).toBe(0);
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await agents.click();
  await expect(heading).toBeVisible();
  expect(idleReads).toBe(0);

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
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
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
  await page.clock.fastForward("24:01:00");
  await expect(row).toHaveAccessibleDescription(
    /no update in 24 h, last 1 day ago/,
  );
});

test("Agents sends the same number of requests for 1 and 12 agents", async ({
  emptyWorkspace: { page, url },
}) => {
  const { api, project } = await workspace(url);
  const reader = await newReader(api, project, undefined, url);
  const addAgentWithTask = async (n: number) => {
    const padded = String(n).padStart(2, "0");
    const agent = await api.request(createAgentRoute, {
      body: { displayName: `Worker ${padded}`, handle: `worker-${padded}` },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Job ${padded}`,
        assigneeId: reader.user.id,
        delegateId: agent.id,
      },
    });
  };
  await addAgentWithTask(1);
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);

  const countRequests = async (expectedRows: number) => {
    let taskReads = 0;
    const listener = (request: { url: () => string }) => {
      const path = new URL(request.url()).pathname;
      if (path === "/api/v1/agent-tasks" || path === "/api/v1/tasks")
        taskReads++;
    };
    page.on("request", listener);
    try {
      await page.goto(new URL("/agents", url).href);
      await expect(page.locator("main a[data-row]")).toHaveCount(expectedRows);
      return taskReads;
    } finally {
      page.off("request", listener);
    }
  };

  const withOne = await countRequests(1);
  for (let i = 2; i <= 12; i++) await addAgentWithTask(i);
  const withTwelve = await countRequests(12);
  expect(withOne).toBe(2);
  expect(withTwelve).toBe(withOne);
});
