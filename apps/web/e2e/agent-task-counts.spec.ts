import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  getAgentTaskCountsRoute,
  problemType,
  setProjectMemberRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  serviceWorkers: "block",
});

test("Assigned reads agent counts independently, only while visible and online", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const project = await api.request(createProjectRoute, {
    body: { key: `S${tag.toUpperCase()}`, name: "Coastal survey" },
  });
  const reader = await newReader(api, project);
  const agent = await api.request(createAgentRoute, {
    body: { handle: `survey-${tag}`, displayName: `Survey agent ${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const give = (title: string, fields: object = {}) =>
    api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        assigneeId: reader.user.id,
        ...fields,
      },
    });
  const base = await reader.api.request(getAgentTaskCountsRoute);
  const { task: first } = await give("Check the tide table");
  await give("Plot the survey route", {
    delegateId: agent.id,
    blockedBy: [first.id],
  });
  await give("Label the sample bags", { delegateId: agent.id });
  await stopFollowingChanges(page);
  await page.clock.install();
  await page.addInitScript(() => {
    const fetch = window.fetch;
    let reads = 0;
    let projects = 0;
    window.fetch = (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/v1/agent-task-counts")
        document.documentElement.dataset.agentTaskReads = String(++reads);
      if (url.pathname === "/api/v1/projects")
        document.documentElement.dataset.agentTaskProjectReads = String(
          ++projects,
        );
      return fetch(input, init);
    };
  });
  const endpoint = "**/api/v1/agent-task-counts";
  const release = Promise.withResolvers<void>();
  let firstRead = true;
  let answer:
    | { status?: number; contentType?: string; json?: object }
    | undefined;
  await page.route(endpoint, async (route) => {
    if (firstRead) {
      firstRead = false;
      await release.promise;
    }
    if (answer) await route.fulfill(answer);
    else await route.fallback();
  });
  const reads = () =>
    page.evaluate(() =>
      Number(document.documentElement.dataset.agentTaskReads ?? 0),
    );
  const projectReads = () =>
    page.evaluate(() =>
      Number(document.documentElement.dataset.agentTaskProjectReads ?? 0),
    );
  const counts = page.getByRole("link", { name: /^All agents, / });
  const firstRow = page
    .getByRole("main")
    .getByText(first.title, { exact: true });
  const open = base.open + 2;
  const blocked = base.blocked + 1;
  const fullLabel = `All agents, ${open} open ${open === 1 ? "task" : "tasks"}`;
  const blockedLink = page.getByRole("link", {
    name: `${blocked} blocked ${blocked === 1 ? "task" : "tasks"}`,
  });
  const readAgain = async (advance: () => Promise<unknown>) => {
    const response = page.waitForResponse((sent) =>
      sent.url().endsWith("/agent-task-counts"),
    );
    await advance();
    await response;
  };
  const visibility = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value,
      });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, state);

  await openSignedIn(page, reader.api);
  const narrow = { width: 390, height: 844 };
  const wide = { width: 1280, height: 844 };
  const rowPosition = async () => {
    await expect(firstRow).toBeInViewport();
    const box = await firstRow.boundingBox();
    if (!box) throw new Error("Missing first task row");
    return box.y;
  };
  let narrowBefore: number;
  let wideBefore: number;
  try {
    await expect.poll(reads).toBe(1);
    narrowBefore = await rowPosition();
    await resizeApp(page, wide);
    wideBefore = await rowPosition();
    await expect(counts).toHaveCount(0);
    await visibility("hidden");
    await visibility("visible");
    expect(await reads()).toBe(1);
  } finally {
    release.resolve();
  }
  await expect(counts).toHaveAccessibleName(fullLabel);
  await expect(counts).toHaveText(`All agents · ${open} open`);
  await expect(blockedLink).toHaveText(`${blocked} blocked`);
  expect(await rowPosition()).toBe(wideBefore);
  await resizeApp(page, narrow);
  expect(await rowPosition()).toBeLessThanOrEqual(narrowBefore + 8);
  await expect(blockedLink).toBeInViewport();
  for (const link of [counts, blockedLink]) {
    const box = await link.boundingBox();
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(
      24,
    );
  }
  await expectNoHorizontalScroll(page);

  const holder = page.getByRole("switch", { name: "Only what I hold" });
  await holder.click();
  await expect(page.getByText("Label the sample bags")).toHaveCount(0);
  await expect(counts).toHaveAccessibleName(fullLabel);

  const beforeHidden = await reads();
  await visibility("hidden");
  await page.clock.fastForward(31_000);
  expect(await reads()).toBe(beforeHidden);
  await readAgain(() => visibility("visible"));
  expect(await reads()).toBe(beforeHidden + 1);

  const beforeOffline = await reads();
  await setWorkerOffline(context, true);
  await expect(counts).toHaveCount(0);
  await page.clock.fastForward(31_000);
  expect(await reads()).toBe(beforeOffline);
  await readAgain(() => setWorkerOffline(context, false));
  await expect(counts).toHaveAccessibleName(fullLabel);
  expect(await reads()).toBe(beforeOffline + 1);

  answer = {
    status: 404,
    contentType: "application/problem+json",
    json: { type: problemType("not-found"), title: "Not found", status: 404 },
  };
  await page.clock.fastForward(28_000);
  expect(await reads()).toBe(beforeOffline + 1);
  const beforeNotFound = await projectReads();
  await readAgain(() => page.clock.fastForward(2_000));
  await expect(counts).toHaveCount(0);
  await expect(firstRow).toBeVisible();
  expect(await projectReads()).toBe(beforeNotFound);
  answer = { json: { open: 1, blocked: 0 } };
  await readAgain(() => page.clock.fastForward(30_000));
  await expect(counts).toHaveAccessibleName("All agents, 1 open task");
  await expect(counts).toHaveText("All agents · 1 open");
  await expect(blockedLink).toHaveCount(0);
  answer = { status: 500 };
  await readAgain(() => page.clock.fastForward(30_000));
  await expect(counts).toHaveCount(0);
  answer = { json: { open: 1, blocked: 0 } };
  await readAgain(() => page.clock.fastForward(30_000));
  await expect(counts).toHaveAccessibleName("All agents, 1 open task");
  answer = { json: { open: 0, blocked: 0 } };
  await readAgain(() => page.clock.fastForward(30_000));
  await expect(counts).toHaveCount(0);

  answer = undefined;
  await readAgain(() => page.clock.fastForward(30_000));
  await expect(counts).toHaveAccessibleName(fullLabel);
  await holder.focus();
  await page.keyboard.press("Tab");
  await expect(counts).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/agents\?scope=all$/);
  await expect(
    page.getByRole("heading", {
      name: `${agent.displayName}, 2 visible open tasks`,
    }),
  ).toBeVisible();
  await expect(page.getByText("Plot the survey route")).toBeVisible();
  await expect(page.getByText("Label the sample bags")).toBeVisible();
  await expect(page.getByText("Only blocked tasks")).toHaveCount(0);

  await page.goBack();
  await blockedLink.tap();
  await expect(page).toHaveURL(
    /\/agents\?(?:blocked=true&scope=all|scope=all&blocked=true)$/,
  );
  const filtered = page.getByText("Only blocked tasks");
  await expect(filtered).toBeVisible();
  await expect(page.getByText("Plot the survey route")).toBeVisible();
  await expect(page.getByText("Label the sample bags")).toHaveCount(0);
  await page.reload();
  await expect(filtered).toBeVisible();
  await expect(page.getByText("Plot the survey route")).toBeVisible();
  await expect(page.getByText("Label the sample bags")).toHaveCount(0);
  await page.getByRole("link", { name: "Show all" }).click();
  await expect(page).toHaveURL(/\/agents\?scope=all$/);
  await expect(filtered).toHaveCount(0);
  await expect(page.getByText("Label the sample bags")).toBeVisible();
});
