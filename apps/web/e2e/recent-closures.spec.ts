import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

test("closed in the last 24 hours stays closed until pressed, spans visible teams, omits reopened tasks and holders, and refreshes on demand", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex");
  const teamA = await api.request(createProjectRoute, {
    body: { key: `CA${tag.toUpperCase()}`, name: `Alpha ${tag}` },
  });
  const teamB = await api.request(createProjectRoute, {
    body: { key: `CB${tag.toUpperCase()}`, name: `Beta ${tag}` },
  });
  const secretTeam = await api.request(createProjectRoute, {
    body: { key: `CS${tag.toUpperCase()}`, name: `Secret ${tag}` },
  });
  const reader = await newReader(api, teamA);
  await api.request(setProjectMemberRoute, {
    params: { key: teamB.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Cedar ${tag}`, handle: `cedar-${tag}` },
  });
  for (const team of [teamA, teamB, secretTeam]) {
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: agent.id },
      body: { role: "member" },
    });
  }
  const statusesA = (
    await api.request(listStatusesRoute, { params: { key: teamA.key } })
  ).data;
  const statusesB = (
    await api.request(listStatusesRoute, { params: { key: teamB.key } })
  ).data;
  const statusesSecret = (
    await api.request(listStatusesRoute, { params: { key: secretTeam.key } })
  ).data;
  const doneA = statusesA.find((s) => s.type === "completed");
  const todoA = statusesA.find((s) => s.type === "unstarted");
  const canceledB = statusesB.find((s) => s.type === "canceled");
  const doneSecret = statusesSecret.find((s) => s.type === "completed");
  if (!doneA || !todoA || !canceledB || !doneSecret)
    throw new Error("Missing default statuses");

  const { task: openTask } = await api.request(createTaskRoute, {
    body: {
      projectId: teamA.id,
      title: `Open work ${tag}`,
      assigneeId: agent.id,
    },
  });

  await page.clock.install();
  await signIn(page, reader.credentials);

  let closedReads = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("open") === "false"
    ) {
      closedReads++;
    }
  });

  await page.goto(`/agents?agent=${agent.id}`);
  await expect(
    page.getByRole("button", { name: "Closed in the last 24 hours" }),
  ).toHaveCount(0);
  await page.getByRole("link", { name: "Status changes across teams" }).click();
  await expect(page).toHaveURL(new RegExp(`/activity\\?.*actor=${agent.id}`));
  await expect(page.getByRole("button", { name: /^Actor/ })).toContainText(
    `Cedar ${tag}`,
  );

  await page.goto("/agents");
  const toggle = page.getByRole("button", {
    name: "Closed in the last 24 hours",
  });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("link", { name: "Status changes across teams" }),
  ).toHaveCount(0);
  expect(closedReads).toBe(0);

  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/agents\?closed=true$/);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const panel = page.getByRole("region", {
    name: "Closed in the last 24 hours",
  });
  await expect(panel.getByText("All visible teams")).toBeVisible();
  await expect(
    panel.getByRole("link", { name: "All status changes" }),
  ).toBeVisible();
  await expect(
    panel.getByText("Nothing closed in the last 24 hours").first(),
  ).toBeVisible();
  expect(closedReads).toBe(1);

  const { task: completed } = await api.request(createTaskRoute, {
    body: {
      projectId: teamA.id,
      title: `Ship invoice ${tag}`,
      assigneeId: agent.id,
    },
  });
  await api.request(updateTaskRoute, {
    params: { ref: completed.identifier },
    body: { statusId: doneA.id },
  });

  const { task: canceled } = await api.request(createTaskRoute, {
    body: {
      projectId: teamB.id,
      title: `Drop legacy queue ${tag}`,
      assigneeId: agent.id,
    },
  });
  await api.request(updateTaskRoute, {
    params: { ref: canceled.identifier },
    body: { statusId: canceledB.id },
  });

  const { task: reopened } = await api.request(createTaskRoute, {
    body: {
      projectId: teamA.id,
      title: `Reopened item ${tag}`,
      assigneeId: agent.id,
    },
  });
  await api.request(updateTaskRoute, {
    params: { ref: reopened.identifier },
    body: { statusId: doneA.id },
  });
  await api.request(updateTaskRoute, {
    params: { ref: reopened.identifier },
    body: { statusId: todoA.id },
  });

  const { task: hidden } = await api.request(createTaskRoute, {
    body: {
      projectId: secretTeam.id,
      title: `Secret item ${tag}`,
      assigneeId: agent.id,
    },
  });
  await api.request(updateTaskRoute, {
    params: { ref: hidden.identifier },
    body: { statusId: doneSecret.id },
  });

  await api.request(updateTaskRoute, {
    params: { ref: openTask.identifier },
    body: { title: `Edited open work ${tag}` },
  });
  await page.clock.fastForward(5_000);
  await expect(
    page.getByRole("link", { name: new RegExp(`Edited open work ${tag}`) }),
  ).toBeVisible();
  expect(closedReads).toBe(1);
  await expect(panel.getByText(`Ship invoice ${tag}`)).toHaveCount(0);

  const refreshButton = panel.getByRole("button", { name: "Refresh" });
  await refreshButton.focus();
  await page.keyboard.press("Enter");
  const items = panel.locator("li");
  await expect(items).toHaveCount(2);
  await expect(refreshButton).toBeFocused();
  await expect(items.nth(0)).toContainText(`Drop legacy queue ${tag}`);
  await expect(items.nth(0)).toContainText("Canceled");
  await expect(items.nth(0).locator("time")).toHaveAttribute("title", /.+/);
  await expect(items.nth(1)).toContainText(`Ship invoice ${tag}`);
  await expect(items.nth(1)).toContainText("Completed");
  await expect(panel).not.toContainText(`Cedar ${tag}`);
  await expect(panel).not.toContainText(`Reopened item ${tag}`);
  await expect(panel).not.toContainText(`Secret item ${tag}`);

  const closedBox = await panel.locator("ul").boundingBox();
  const agentListBox = await page
    .getByRole("region", { name: `Cedar ${tag}`, exact: true })
    .locator("ul")
    .boundingBox();
  if (!closedBox || !agentListBox) throw new Error("Missing list boxes");
  expect(Math.abs(closedBox.x - agentListBox.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(closedBox.width - agentListBox.width)).toBeLessThanOrEqual(1);

  const readsBeforeOpen = closedReads;
  const openedLink = panel.getByRole("link", {
    name: new RegExp(`Ship invoice ${tag}`),
  });
  await openedLink.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${completed.identifier}$`));
  await page.goBack();
  await expect(page).toHaveURL(/\/agents\?closed=true$/);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("link", { name: new RegExp(`Ship invoice ${tag}`) }),
  ).toBeFocused();
  expect(closedReads).toBe(readsBeforeOpen);

  const { task: late } = await api.request(createTaskRoute, {
    body: { projectId: teamA.id, title: `Closed later ${tag}` },
  });
  await api.request(updateTaskRoute, {
    params: { ref: late.identifier },
    body: { statusId: doneA.id },
  });
  await expect(panel.getByText(`Closed later ${tag}`)).toHaveCount(0);
  await refreshButton.focus();
  await page.keyboard.press("Space");
  await expect(panel.getByText(`Closed later ${tag}`)).toBeVisible();
  await expect(refreshButton).toBeFocused();

  const { task: unseen } = await api.request(createTaskRoute, {
    body: { projectId: teamA.id, title: `Closed while open ${tag}` },
  });
  await api.request(updateTaskRoute, {
    params: { ref: unseen.identifier },
    body: { statusId: doneA.id },
  });
  await toggle.click();
  await expect(panel).toHaveCount(0);
  await toggle.click();
  await expect(panel.getByText(`Closed while open ${tag}`)).toBeVisible();
});

test("handles ties across pages, cutoff equality, second-page retry, focus on added link, and 390 px layout", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const statuses = (
    await api.request(listStatusesRoute, { params: { key: project.key } })
  ).data;
  const done = statuses.find((s) => s.type === "completed");
  if (!done) throw new Error("Missing completed status");

  const now = new Date("2026-12-27T12:00:00.000Z");
  const start = "2026-12-26T12:00:00.000Z";
  const tie = "2026-12-27T11:00:00.000Z";
  const makeTask = (
    n: number,
    title: string,
    closed: { completedAt?: string | null; canceledAt?: string | null },
  ) => ({
    id: `0190f6a0-0000-7000-8000-0000000009${String(n).padStart(2, "0")}`,
    identifier: `${project.key}-${900 + n}`,
    projectId: project.id,
    number: 900 + n,
    title,
    description: "",
    statusId: done.id,
    priority: 0,
    assigneeId: reader.user.id,
    delegateId: null,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: reader.user.id,
    creatorId: reader.user.id,
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    pullRequestCount: 0,
    pullRequestState: null,
    statusSince: start,
    holderSince: start,
    isWaiting: false,
    version: 1,
    createdAt: start,
    updatedAt: start,
    archivedAt: null,
    completedAt: closed.completedAt ?? null,
    canceledAt: closed.canceledAt ?? null,
  });

  const page1 = {
    data: [makeTask(20, "Tie first", { completedAt: tie })],
    nextCursor: "cursor-page-2",
  };
  const page2 = {
    data: [
      makeTask(10, "Tie second", { canceledAt: tie }),
      makeTask(5, "Exact cutoff", { completedAt: start }),
      makeTask(1, "Too old", { completedAt: "2026-12-26T11:59:59.999Z" }),
    ],
    nextCursor: "cursor-page-3",
  };

  await page.clock.install({ time: now });
  await page.clock.setFixedTime(now);
  await stopFollowingChanges(page);
  await signIn(page, reader.credentials);

  let page2Attempts = 0;
  await page.route(
    (url) =>
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("open") === "false",
    async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get("cursor");
      if (!cursor) {
        await route.fulfill({ json: page1 });
        return;
      }
      page2Attempts++;
      if (page2Attempts === 1) {
        await route.fulfill({ status: 500, json: { detail: "Server error" } });
        return;
      }
      await route.fulfill({ json: page2 });
    },
  );

  await page.goto("/agents");
  const toggle = page.getByRole("button", {
    name: "Closed in the last 24 hours",
  });
  await toggle.focus();
  await page.keyboard.press("Space");

  const panel = page.getByRole("region", {
    name: "Closed in the last 24 hours",
  });
  await expect(panel.getByText("Tie first")).toBeVisible();
  await panel.getByRole("button", { name: "Show more" }).click();

  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(panel.getByText("Tie first")).toBeVisible();
  await panel.getByRole("button", { name: "Try again" }).click();

  const items = panel.locator("li");
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("Tie first");
  await expect(items.nth(1)).toContainText("Tie second");
  await expect(items.nth(2)).toContainText("Exact cutoff");
  await expect(panel.getByText("Too old")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Show more" })).toHaveCount(0);
  await expect(panel.getByRole("link", { name: /Tie second/ })).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  const linkBox = await panel
    .getByRole("link", { name: /Tie first/ })
    .boundingBox();
  const timeBox = await items.nth(0).locator("time").boundingBox();
  if (!linkBox || !timeBox) throw new Error("Missing bounding boxes");
  expect(timeBox.y).toBeGreaterThanOrEqual(linkBox.y + linkBox.height - 2);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);
});

test("keeps All status changes usable on older server error and offline", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await stopFollowingChanges(page);
  await signIn(page, reader.credentials);

  await page.route(
    (url) =>
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("sort") === "-finishedAt",
    (route) =>
      route.fulfill({
        status: 400,
        json: {
          type: "urn:resolay:problem:validation",
          title: "Invalid sort",
          status: 400,
        },
      }),
  );

  await page.goto("/agents");
  await page
    .getByRole("button", { name: "Closed in the last 24 hours" })
    .click();
  const panel = page.getByRole("region", {
    name: "Closed in the last 24 hours",
  });
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Try again" })).toBeVisible();
  const statusLink = panel.getByRole("link", { name: "All status changes" });
  await expect(statusLink).toBeVisible();
  await statusLink.click();
  await expect(page).toHaveURL(/\/activity\?.*teams=all.*kind=status/);

  await page.goto("/agents");
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible();
  await context.setOffline(true);
  await page
    .getByRole("button", { name: "Closed in the last 24 hours" })
    .click();
  await expect(panel.getByText("Not available offline")).toBeVisible();
  await expect(
    panel.getByRole("link", { name: "All status changes" }),
  ).toBeVisible();
  await context.setOffline(false);
});
