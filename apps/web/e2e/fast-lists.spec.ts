import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createCommentRoute,
  createFavoriteRoute,
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  deleteFavoriteRoute,
  listFavoritesRoute,
  listStatusesRoute,
  type StatusType,
  setProjectMemberRoute,
  type Task,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

function tagOf() {
  return randomBytes(3).toString("hex");
}

async function twoFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function trackLayoutShift(page: Page) {
  await page.addInitScript(() => {
    const state = window as unknown as { __layoutShift: number };
    state.__layoutShift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        hadRecentInput: boolean;
      }[]) {
        if (!entry.hadRecentInput) state.__layoutShift += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}

async function readLayoutShift(page: Page): Promise<number> {
  await twoFrames(page);
  return page.evaluate(
    () => (window as unknown as { __layoutShift: number }).__layoutShift,
  );
}

test("the last of 500 tasks is reached by the keys and by select all right after opening, and titles and My tasks statuses use the free room", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { api } = await workspace();
  const tag = tagOf().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `L${tag}`, name: `Depot ${tag}`, visibility: "private" },
  });
  const reader = await newReader(api, project, `Owen ${tag}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusOf = (type: StatusType) => {
    const found = statuses.find((status) => status.type === type);
    if (!found) throw new Error(`Missing ${type} status`);
    return found.id;
  };
  const shortLabel = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "API", color: "#0ea5e9" },
  });
  const secondLabel = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Audit", color: "#f59e0b" },
  });

  const startedId = statusOf("started");
  const unstartedId = statusOf("unstarted");
  const backlogId = statusOf("backlog");
  const completedId = statusOf("completed");
  const canceledId = statusOf("canceled");
  const cycle = [backlogId, unstartedId, startedId, completedId];

  const created: Task[] = [];
  const longTitle =
    "Validate incoming shipment manifests before morning dock cutoff";
  const midTitle = "Verify cold-chain sensor readings across hubs";
  for (let batch = 0; batch < 499; batch += 25) {
    const count = Math.min(25, 499 - batch);
    const slice = Array.from({ length: count }, (_, offset) => batch + offset);
    const results = await Promise.all(
      slice.map((index) =>
        api.request(createTaskRoute, {
          body: {
            projectId: project.id,
            title:
              index === 0
                ? longTitle
                : index === 1
                  ? midTitle
                  : `Crate inspection ${index + 1}`,
            statusId: index < 2 ? startedId : cycle[index % cycle.length],
            priority: index < 2 ? 1 : (((index % 3) + 2) as 2 | 3 | 4),
            assigneeId: index === 0 ? reader.user.id : undefined,
            labelIds:
              index === 0
                ? [shortLabel.id, secondLabel.id]
                : index === 1
                  ? [shortLabel.id]
                  : [],
            ...(index === 0
              ? {
                  dueOn: "2027-02-15",
                  pullRequests: [
                    { url: "https://github.com/example/depot/pull/1" },
                  ],
                }
              : {}),
          } as never,
        }),
      ),
    );
    for (const result of results) created.push(result.task);
  }
  const { task: lastTask } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Final crate at the end of the manifest",
      statusId: canceledId,
      priority: 0,
    },
  });

  await stopFollowingChanges(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, reader.credentials);

  const myTaskItem = page
    .getByRole("main")
    .getByRole("listitem")
    .filter({
      has: page.getByRole("link", { name: created[0]?.identifier ?? "" }),
    });
  const myStatus = myTaskItem.getByText("In Progress", { exact: true });
  await expect(myStatus).toBeVisible();
  expect(
    await myStatus.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);

  const links = page.locator("main a[data-row]");
  const lastLink = page.getByRole("link", { name: lastTask.identifier });
  const selectionCount = page
    .locator("main div")
    .filter({ has: page.getByRole("button", { name: "Clear selection" }) })
    .last()
    .locator("[aria-live=polite]");

  await page.goto(`/teams/${project.key}`);
  await expect(links.first()).toBeVisible();
  await links.first().focus();
  await page.keyboard.press("Control+a");
  await expect(selectionCount).toHaveText("500 selected");
  await expect(page.locator("main li[data-selected]")).toHaveCount(500);
  await expect(lastLink).toHaveAccessibleDescription(/^Selected/);

  const startedRegion = page.getByRole("region", {
    name: "In Progress",
    exact: true,
  });
  await startedRegion.scrollIntoViewIfNeeded();
  const rowMetrics = await startedRegion.evaluate((region) => {
    const items = [...region.querySelectorAll("li")].slice(0, 3);
    return items.map((li) => {
      const idBox = li
        .querySelector("[id$=identifier]")
        ?.getBoundingClientRect();
      const title = li.querySelector("[id$=title]") as HTMLElement | null;
      const labels = li.querySelector("[id$=labels]") as HTMLElement | null;
      const since = li.querySelector("[id$=since]")?.getBoundingClientRect();
      return {
        title: title?.textContent ?? "",
        idLeft: Math.round(idBox?.left ?? 0),
        titleLeft: Math.round(title?.getBoundingClientRect().left ?? 0),
        titleFits: title ? title.scrollWidth <= title.clientWidth : false,
        labelsWidth: labels ? labels.getBoundingClientRect().width : 0,
        sinceRight: Math.round(since?.right ?? 0),
      };
    });
  });
  const midRow = rowMetrics.find((row) => row.title === midTitle);
  expect(midRow?.titleFits).toBe(true);
  expect(midRow?.labelsWidth).toBeGreaterThan(0);
  expect(midRow?.labelsWidth).toBeLessThan(80);
  expect(new Set(rowMetrics.map((row) => row.idLeft)).size).toBe(1);
  expect(new Set(rowMetrics.map((row) => row.titleLeft)).size).toBe(1);
  expect(new Set(rowMetrics.map((row) => row.sinceRight)).size).toBe(1);

  await page.reload();
  await expect(links.first()).toBeVisible();
  for (let step = 0; step < 500; step += 1) {
    await page.keyboard.press("j");
  }
  await expect(lastLink).toBeFocused();
  await page.keyboard.press("k");
  await expect(lastLink).not.toBeFocused();
  await page.keyboard.press("j");
  await expect(lastLink).toBeFocused();

  await page.goto(`/teams/${project.key}?view=board`);
  await expect(links.first()).toBeVisible();
  await links.first().focus();
  await page.keyboard.press("Control+a");
  await expect(selectionCount).toHaveText("500 selected");
  await expect(page.locator("main li[data-selected]")).toHaveCount(500);
  await expect(lastLink).toHaveAccessibleDescription(/^Selected/);

  await page.reload();
  await expect(links.first()).toBeVisible();
  await page.keyboard.press("j");
  for (let column = 0; column < 4; column += 1) {
    await page.keyboard.press("ArrowRight");
  }
  await expect(lastLink).toBeFocused();
});

test("Agents, My tasks when mentions arrive, and the sidebar when favorites arrive do not shift while loading", async ({
  browser,
}) => {
  const { api } = await workspace();
  const tag = tagOf();
  const project = await api.request(createProjectRoute, {
    body: { key: `S${tag.toUpperCase()}`, name: `Harbor ${tag}` },
  });
  const reader = await newReader(api, project, `Clara ${tag}`);
  const alpha = await api.request(createAgentRoute, {
    body: { displayName: `01 Alder ${tag}`, handle: `alder-${tag}` },
  });
  const beta = await api.request(createAgentRoute, {
    body: { displayName: `02 Birch ${tag}`, handle: `birch-${tag}` },
  });
  for (const agent of [alpha, beta]) {
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: agent.id },
      body: { role: "member" },
    });
  }
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const startedId = statuses.find((status) => status.type === "started")?.id;
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Sync", color: "#8b5cf6" },
  });

  const sharedTasks: Task[] = [];
  for (let index = 0; index < 4; index += 1) {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Inspect berth ${index + 1} ${tag}`,
        statusId: startedId,
        assigneeId: reader.user.id,
        ...(index === 0
          ? { delegateId: alpha.id, handoffNote: "Check moorings." }
          : index === 1
            ? { delegateId: beta.id, handoffNote: "Check soundings." }
            : {}),
        labelIds: [label.id],
      } as never,
    });
    sharedTasks.push(task);
    await reader.api.request(createFavoriteRoute, {
      body: { type: "task", id: task.id },
    });
  }
  for (let index = 0; index < 3; index += 1) {
    await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: `Chart sounding ${index + 1} ${tag}`,
        statusId: startedId,
        assigneeId: beta.id,
        labelIds: [label.id],
      } as never,
    });
  }
  const alphaClient = await agentApi(alpha);
  await alphaClient.request(createCommentRoute, {
    params: { ref: sharedTasks[0]?.identifier ?? "" },
    body: { body: `@${reader.user.handle} Which pier should open first?` },
  });

  const authContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: "block",
  });
  const authPage = await authContext.newPage();
  await stopFollowingChanges(authPage);
  await signIn(authPage, reader.credentials);
  await expect(
    authPage
      .getByRole("navigation", { name: "Main" })
      .getByRole("list", { name: "Favorites" })
      .getByRole("link"),
  ).toHaveCount(4);
  const storageState = await authContext.storageState();
  await authContext.close();

  const shiftLimit = 0.005;

  {
    const context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await stopFollowingChanges(page);
    await trackLayoutShift(page);
    const releaseAlpha = Promise.withResolvers<void>();
    const betaAnswered = Promise.withResolvers<void>();
    await page.route("**/api/v1/tasks?*", async (route) => {
      const holder = new URL(route.request().url()).searchParams.get("holder");
      if (holder === alpha.id) {
        await releaseAlpha.promise;
        await route.fallback();
        return;
      }
      if (holder === beta.id) {
        const response = await route.fetch();
        await route.fulfill({ response });
        betaAnswered.resolve();
        return;
      }
      await route.fallback();
    });
    const opening = page.goto("/agents");
    await betaAnswered.promise;
    await twoFrames(page);
    releaseAlpha.resolve();
    await opening;
    await expect(
      page.getByRole("heading", { name: new RegExp(alpha.displayName) }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: new RegExp(beta.displayName) }),
    ).toBeVisible();
    expect(await readLayoutShift(page)).toBeLessThan(shiftLimit);
    await context.close();
  }

  {
    const context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await stopFollowingChanges(page);
    await trackLayoutShift(page);
    const releaseMentions = Promise.withResolvers<void>();
    const statusesAnswered = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === "/api/v1/notifications" &&
        url.searchParams.get("holderMentionOnly") === "true",
      async (route) => {
        await releaseMentions.promise;
        await route.fallback();
      },
    );
    page.on("response", (response) => {
      if (response.url().includes(`/api/v1/projects/${project.key}/statuses`)) {
        statusesAnswered.resolve();
      }
    });
    const opening = page.goto("/my-tasks/assigned");
    await statusesAnswered.promise;
    await twoFrames(page);
    releaseMentions.resolve();
    await opening;
    await expect(
      page.getByRole("region", { name: "Waiting for you", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Mentions from agents", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "In Progress", exact: true }),
    ).toBeVisible();
    expect(await readLayoutShift(page)).toBeLessThan(shiftLimit);
    await context.close();
  }

  {
    const context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await stopFollowingChanges(page);
    await trackLayoutShift(page);
    const releaseFavorites = Promise.withResolvers<void>();
    await page.route("**/api/v1/favorites", async (route) => {
      await releaseFavorites.promise;
      await route.fallback();
    });
    await page.goto("/inbox");
    const sidebar = page.getByRole("navigation", { name: "Main" });
    await expect(
      sidebar.getByRole("link", { name: project.name, exact: true }),
    ).toBeVisible();
    const teamsButton = sidebar.getByRole("button", { name: "Teams" });
    const beforeBox = await teamsButton.boundingBox();
    await twoFrames(page);
    releaseFavorites.resolve();
    await expect(
      sidebar.getByRole("list", { name: "Favorites" }).getByRole("link"),
    ).toHaveCount(4);
    const afterBox = await teamsButton.boundingBox();
    expect(afterBox?.y).toBe(beforeBox?.y);
    expect(await readLayoutShift(page)).toBeLessThan(shiftLimit);

    const { data: listedFavorites } =
      await reader.api.request(listFavoritesRoute);
    for (const favorite of listedFavorites) {
      await reader.api.request(deleteFavoriteRoute, {
        params: { id: favorite.id },
      });
    }
    await page.unroute("**/api/v1/favorites");
    await page.reload();
    await expect(
      sidebar.getByRole("link", { name: project.name, exact: true }),
    ).toBeVisible();
    await expect(
      sidebar.getByRole("heading", { name: "Favorites" }),
    ).toHaveCount(0);
    const projectsBox = await sidebar
      .getByRole("link", { name: "Projects", exact: true })
      .boundingBox();
    const collapsedTeamsBox = await teamsButton.boundingBox();
    expect(
      (collapsedTeamsBox?.y ?? 999) -
        ((projectsBox?.y ?? 0) + (projectsBox?.height ?? 0)),
    ).toBeLessThanOrEqual(24);
    await context.close();
  }
});
