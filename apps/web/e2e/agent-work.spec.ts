import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { test } from "./empty-workspace.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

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
  await signIn(page, reader.credentials);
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
  await signIn(page, reader.credentials);
  let idleReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("holder") === idle.id
    )
      idleReads++;
  });
  const navigation = page.getByRole("navigation", { name: "Main" });
  const agents = navigation.getByRole("link", { name: "Agents" });
  await agents.click();
  const heading = page.getByRole("heading", {
    name: `${former.displayName} (deactivated), 1 visible open task`,
  });
  await expect(heading).toBeVisible();
  expect(idleReads).toBe(1);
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
  expect(idleReads).toBe(1);
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await agents.click();
  await expect(heading).toBeVisible();
  await expect.poll(() => idleReads).toBe(2);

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
  page,
}) => {
  test.setTimeout(60_000);
  const { api, project } = await workspace();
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
  await signIn(page, (await newReader(api, project)).credentials);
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
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { title: "Seal the final sample" },
  });
  await page.clock.fastForward(5_000);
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
  await signIn(page, (await newReader(api, project)).credentials);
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
