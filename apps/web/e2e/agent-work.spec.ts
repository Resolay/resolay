import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  setProjectMemberRoute,
  updateAgentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use(unrecorded);

test("people can inspect an agent's visible work and retry its list", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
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
  await rows.first().focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("dialog")).toContainText("Prepare print samples");
  await page.keyboard.press("Escape");
  await rows.first().focus();
  await page.keyboard.press("x");
  await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(1);
});

test("only active agents refresh when tasks change", async ({ page }) => {
  const { api, project } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const active = await api.request(createAgentRoute, {
    body: { displayName: `Pine ${tag}`, handle: `pine-${tag}` },
  });
  const former = await api.request(createAgentRoute, {
    body: { displayName: `Alder ${tag}`, handle: `alder-${tag}` },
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
      title: `Sort parts ${tag}`,
      assigneeId: active.id,
    },
  });
  await api.request(createTaskRoute, {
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
  await page.clock.install();
  await signIn(page, (await newReader(api, project)).credentials);
  let formerReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("holder") === former.id
    )
      formerReads++;
  });
  const navigation = page.getByRole("navigation", { name: "Main" });
  const agents = navigation.getByRole("link", { name: "Agents" });
  await agents.click();
  const heading = page.getByRole("heading", {
    name: `${former.displayName} (deactivated), 1 visible open task`,
  });
  await expect(heading).toBeVisible();
  expect(formerReads).toBe(1);
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { title: `Count parts ${tag}` },
  });
  await page.clock.fastForward(5_000);
  await expect(
    page.getByRole("link", { name: new RegExp(`Count parts ${tag}`) }),
  ).toBeVisible();
  expect(formerReads).toBe(1);
  await navigation.getByRole("link", { name: "My tasks" }).click();
  await agents.click();
  await expect(heading).toBeVisible();
  expect(formerReads).toBe(2);
});
