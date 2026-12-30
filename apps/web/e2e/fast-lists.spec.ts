import {
  createAgentRoute,
  createCommentRoute,
  createFavoriteRoute,
  createLabelRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createViewRoute,
  deleteFavoriteRoute,
  listFavoritesRoute,
  listStatusesRoute,
  type StatusType,
  setProjectMemberRoute,
  type Task,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fromItsOwnAddress, type Page, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

function tagOf() {
  return uniqueSuffix();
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
    const state = window as unknown as {
      __layoutShift: number;
      __layoutSources: unknown[];
    };
    state.__layoutShift = 0;
    state.__layoutSources = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        hadRecentInput: boolean;
        sources: {
          node: Node | null;
          previousRect: DOMRect;
          currentRect: DOMRect;
        }[];
      }[]) {
        if (!entry.hadRecentInput) {
          state.__layoutShift += entry.value;
          state.__layoutSources.push([
            entry.value,
            entry.sources.map(({ node, previousRect, currentRect }) => [
              node?.nodeName,
              node?.textContent?.slice(0, 50),
              previousRect.y,
              currentRect.y,
            ]),
          ]);
        }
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

type CommitTrace = {
  __rowCommits: number[];
  __firstSet: { pos: string | null; size: string | null } | null;
  __flushed?: { before: number; after: number };
};

async function trackRowCommits(page: Page, selector = "main a[data-row]") {
  await page.addInitScript((rowSelector) => {
    const w = window as unknown as CommitTrace;
    w.__rowCommits = [];
    w.__firstSet = null;
    let last = 0;
    new MutationObserver(() => {
      const links = document.querySelectorAll(rowSelector);
      const count = links.length;
      if (count === last) return;
      last = count;
      if (count === 0) {
        w.__rowCommits = [];
        w.__firstSet = null;
        return;
      }
      w.__rowCommits.push(count);
      if (w.__rowCommits.length === 1) {
        const li = links[0]?.closest("li") ?? null;
        w.__firstSet = {
          pos: li?.getAttribute("aria-posinset") ?? null,
          size: li?.getAttribute("aria-setsize") ?? null,
        };
        const mode = sessionStorage.getItem("__onFirst25");
        if (mode) {
          sessionStorage.removeItem("__onFirst25");
          requestAnimationFrame(() => {
            if (mode === "flushKey") {
              const before =
                document.querySelectorAll("main a[data-row]").length;
              document.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "f",
                  ctrlKey: true,
                  bubbles: true,
                }),
              );
              const after =
                document.querySelectorAll("main a[data-row]").length;
              w.__flushed = { before, after };
            } else {
              const box = document.querySelector<HTMLElement>(
                "main [role=checkbox]",
              );
              box?.click();
              requestAnimationFrame(() => box?.click());
            }
          });
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }, selector);
}

test("500 tasks mount 25 rows first, flush on a key, keep all rows once shown, and give titles and statuses bounded room", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { api } = await workspace();
  const tag = tagOf().toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `L${tag}`, name: `Depot ${tag}`, visibility: "private" },
  });
  const reader = await newReader(api, project, `Coordinator Alexandria ${tag}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusOf = (type: StatusType) => {
    const found = statuses.find((status) => status.type === type);
    if (!found) throw new Error(`Missing ${type} status`);
    return found.id;
  };
  const longStatusName = "Waiting for customer acceptance before deployment";
  const longStatus = await api.request(createStatusRoute, {
    params: { key: project.key },
    body: {
      name: longStatusName,
      type: "started",
      color: "#0284c7",
      position: 2,
    },
  });
  const labels = await Promise.all(
    [
      ["API", "#0ea5e9"],
      ["Audit", "#f59e0b"],
      ["Customs", "#10b981"],
      ["Docking", "#8b5cf6"],
      ["Manifest", "#ef4444"],
    ].map(([name, color]) =>
      api.request(createLabelRoute, {
        body: {
          projectId: project.id,
          name: name ?? "Tag",
          color: color ?? "#0ea5e9",
        },
      }),
    ),
  );
  const handoffView = await reader.api.request(createViewRoute, {
    body: {
      teamId: project.id,
      name: "Hand-offs",
      display: { fieldLastHandoff: true },
    },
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
                  : index === 2
                    ? `${longTitle} at pier`
                    : `Crate inspection ${index + 1}`,
            statusId:
              index === 2
                ? longStatus.id
                : index < 2
                  ? startedId
                  : cycle[index % cycle.length],
            priority: index < 3 ? 1 : (((index % 3) + 2) as 2 | 3 | 4),
            assigneeId: index === 0 || index === 2 ? reader.user.id : undefined,
            labelIds:
              index === 0
                ? labels.slice(0, 2).map((l) => l.id)
                : index === 1
                  ? labels.slice(0, 1).map((l) => l.id)
                  : index === 2
                    ? labels.map((l) => l.id)
                    : [],
            ...(index === 0 || index === 2
              ? {
                  dueOn: "2027-02-15",
                  pullRequests: [
                    { url: "https://github.com/example/depot/pull/1" },
                  ],
                  ...(index === 2
                    ? { handoffNote: "Check every seal before departure." }
                    : {}),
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
  await trackRowCommits(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSignedIn(page, reader.api);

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

  await page.setViewportSize({ width: 1024, height: 800 });
  const longStatusItem = page
    .getByRole("main")
    .getByRole("listitem")
    .filter({
      has: page.getByRole("link", { name: created[2]?.identifier ?? "" }),
    });
  const longStatusBadge = longStatusItem.getByText(longStatusName, {
    exact: true,
  });
  await expect(longStatusBadge).toHaveAttribute("title", longStatusName);
  await expectNoHorizontalScroll(page);
  const longMetrics = await longStatusItem.evaluate((li) => {
    const rowBox = li.getBoundingClientRect();
    const sinceBox = li.querySelector("[id$=since]")?.getBoundingClientRect();
    const badgeBox = [...li.querySelectorAll("[title]")].find(
      (el) =>
        el.getAttribute("title") ===
        "Waiting for customer acceptance before deployment",
    );
    return {
      statusWidth: badgeBox?.getBoundingClientRect().width ?? 0,
      insideRow: (sinceBox?.right ?? 9999) <= rowBox.right + 1,
    };
  });
  expect(longMetrics.statusWidth).toBeGreaterThan(0);
  expect(longMetrics.statusWidth).toBeLessThanOrEqual(192);
  expect(longMetrics.insideRow).toBe(true);

  await page.setViewportSize({ width: 768, height: 800 });
  await page.goto(`/teams/${project.key}/views/${handoffView.id}`);
  const handoffLink = page.locator(
    `main a[data-row][href="/tasks/${created[2]?.identifier}"]`,
  );
  await handoffLink.scrollIntoViewIfNeeded();
  await expect(handoffLink).toBeVisible();
  await expectNoHorizontalScroll(page);
  const handoffTitleWidth = await handoffLink
    .locator("[id$=title]")
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(handoffTitleWidth).toBeGreaterThanOrEqual(128);

  await page.setViewportSize({ width: 1280, height: 800 });
  const links = page.locator("main a[data-row]");
  const lastLink = page.getByRole("link", { name: lastTask.identifier });
  const selectionCount = page
    .locator("main div")
    .filter({ has: page.getByRole("button", { name: "Clear selection" }) })
    .last()
    .locator("[aria-live=polite]");

  await page.goto(`/teams/${project.key}`);
  await expect(links.first()).toBeVisible();
  const initialTrace = await page.evaluate(() => {
    const w = window as unknown as CommitTrace;
    return { first: w.__rowCommits[0], set: w.__firstSet };
  });
  expect(initialTrace.first).toBe(25);
  expect(initialTrace.set?.pos).toBe("1");
  expect(Number(initialTrace.set?.size)).toBeGreaterThan(100);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as CommitTrace).__rowCommits.at(-1),
      ),
    )
    .toBe(500);
  await expect(links.first().locator("..")).not.toHaveAttribute("aria-setsize");

  const statusTrigger = page
    .locator('main button[aria-label^="Status:"]')
    .first();
  await expect(statusTrigger).toHaveAttribute("aria-expanded", "false");
  await statusTrigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(statusTrigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(statusTrigger).toHaveAttribute("aria-expanded", "false");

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

  await page.evaluate(() => {
    window.scrollTo(0, 0);
    sessionStorage.setItem("__onFirst25", "flushKey");
  });
  await page.goto(`/teams/${project.key}`);
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as CommitTrace).__flushed),
    )
    .toEqual({ before: 25, after: 500 });

  await page.evaluate(() =>
    sessionStorage.setItem("__onFirst25", "toggleSelection"),
  );
  await page.goto(`/teams/${project.key}`);
  await expect(links).toHaveCount(500);
  const toggledCommits = await page.evaluate(
    () => (window as unknown as CommitTrace).__rowCommits,
  );
  expect(toggledCommits[0]).toBe(25);
  expect(Math.min(...toggledCommits.slice(1))).toBe(500);

  await links.first().click();
  await expect(page).toHaveURL(/\/tasks\//);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: project.name, exact: true })
    .click();
  await expect(links.first()).toBeVisible();
  expect(
    await page.evaluate(
      () => (window as unknown as CommitTrace).__rowCommits[0],
    ),
  ).toBe(25);

  await page.reload();
  await expect(links.first()).toBeVisible();
  await links.first().focus();
  await page.keyboard.press("Control+a");
  await expect(selectionCount).toHaveText("500 selected");
  await expect(page.locator("main li[data-selected]")).toHaveCount(500);
  await expect(lastLink).toHaveAccessibleDescription(/^Selected/);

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
  const boardFirst = await page.evaluate(() => {
    const w = window as unknown as CommitTrace;
    return { first: w.__rowCommits[0], set: w.__firstSet };
  });
  expect(boardFirst.first).toBeLessThan(60);
  expect(boardFirst.set?.pos).toBe("1");
  expect(Number(boardFirst.set?.size)).toBeGreaterThan(100);
  await links.first().focus();
  await page.keyboard.press("Control+a");
  await expect(selectionCount).toHaveText("500 selected");
  await expect(page.locator("main li[data-selected]")).toHaveCount(500);
  await expect(lastLink).toHaveAccessibleDescription(/^Selected/);

  await page.reload();
  await expect(links.first()).toBeVisible();
  await page.keyboard.press("j");
  for (let column = 0; column < 5; column += 1) {
    await page.keyboard.press("ArrowRight");
  }
  await expect(lastLink).toBeFocused();
});

test("Agents, My tasks, and sidebar favorites load without layout shift and show tasks at once when secondary queries fail", async ({
  browser,
}) => {
  test.setTimeout(120_000);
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
  await openSignedIn(authPage, reader.api);
  await expect(
    authPage
      .getByRole("navigation", { name: "Main" })
      .getByRole("list", { name: "Favorites" })
      .getByRole("link"),
  ).toHaveCount(4);
  const storageState = await authContext.storageState();
  await authContext.close();

  const shiftLimit = 0.005;

  const view = await reader.api.request(createViewRoute, {
    body: {
      teamId: project.id,
      name: "Work held by agents across the harbor",
      filter: [],
    },
  });
  for (const last of ["tasks", "statuses", "mentions"] as const) {
    const context = await browser.newContext({
      storageState,
      viewport: { width: last === "mentions" ? 390 : 1280, height: 800 },
      serviceWorkers: "block",
    });
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await stopFollowingChanges(page);
    await trackLayoutShift(page);
    await trackRowCommits(
      page,
      `main a[data-row][href^="/tasks/${project.key}-"]`,
    );
    const main = page.getByRole("main");
    const loading = main.getByRole("status").filter({ hasText: "Loading…" });
    const matches = {
      tasks: (url: URL) => url.pathname === "/api/v1/agent-tasks",
      statuses: (url: URL) =>
        url.pathname === `/api/v1/projects/${project.key}/statuses`,
      mentions: (url: URL) =>
        url.pathname === "/api/v1/notifications" &&
        url.searchParams.get("holderMentionOnly") === "true",
      view: (url: URL) => url.pathname === `/api/v1/views/${view.id}`,
    };
    const gate = () => ({
      held: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
      sent: Promise.withResolvers<void>(),
    });
    const gates = {
      tasks: gate(),
      statuses: gate(),
      mentions: gate(),
      view: gate(),
    };
    const send = async (name: keyof typeof matches) => {
      const gate = gates[name];
      await gate.held.promise;
      gate.release.resolve();
      await gate.sent.promise;
    };
    try {
      if (last === "tasks") {
        await page.goto("/my-tasks/assigned");
        await expect(
          page.getByRole("region", {
            name: "Mentions from agents",
            exact: true,
          }),
        ).toBeVisible();
      }
      const names =
        last === "tasks"
          ? ([last] as const)
          : last === "statuses"
            ? (["tasks", "statuses", "mentions"] as const)
            : (["view", "tasks", "statuses", "mentions"] as const);
      for (const name of names) {
        await page.route(
          matches[name],
          async (route) => {
            const response = await route.fetch();
            const gate = gates[name];
            gate.held.resolve();
            await gate.release.promise;
            await route.fulfill({ response });
            gate.sent.resolve();
          },
          { times: 1 },
        );
      }
      const startShift = last === "tasks" ? await readLayoutShift(page) : 0;
      if (last === "tasks")
        await page
          .getByRole("navigation", { name: "Main" })
          .getByRole("link", { name: "Agents" })
          .click();
      else
        await page.goto(
          last === "mentions" ? `/agents?view=${view.id}` : "/agents",
        );

      if (last === "statuses") {
        await send("mentions");
        await send("tasks");
      } else if (last === "mentions") {
        await gates.view.held.promise;
        await expect(
          main.getByRole("heading", { name: /Open agent tasks/ }),
        ).toHaveCount(0);
        await expect(loading).toHaveCount(0);
        await send("view");
        await expect(
          main.getByRole("heading", { name: /Open agent tasks/ }),
        ).toBeVisible();
        await send("tasks");
        await send("statuses");
      }
      await gates[last].held.promise;
      await expect(loading).toBeVisible();
      const top = (await loading.boundingBox())?.y;
      await twoFrames(page);
      expect((await loading.boundingBox())?.y).toBe(top);
      await expect(main.locator("a[data-row]")).toHaveCount(0);
      await send(last);
      await expect(
        main.getByRole("heading", { name: new RegExp(alpha.displayName) }),
      ).toBeVisible();
      await expect(
        main.getByRole("heading", { name: new RegExp(beta.displayName) }),
      ).toBeVisible();
      await expect(
        main.getByText("Which pier should open first?"),
      ).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(() => (window as unknown as CommitTrace).__rowCommits),
        )
        .toEqual([5]);
      const spread = (await readLayoutShift(page)) - startShift;
      const sources = await page.evaluate(
        () =>
          (window as unknown as { __layoutSources: unknown[] }).__layoutSources,
      );
      expect(spread, `${last} last: ${JSON.stringify(sources)}`).toBeLessThan(
        shiftLimit,
      );
    } finally {
      for (const { release } of Object.values(gates)) release.resolve();
      await context.close();
    }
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
    const projectsAnswered = Promise.withResolvers<void>();
    await page.route(
      (url: URL) => url.pathname === "/api/v1/favorites",
      async (route) => {
        await releaseFavorites.promise;
        await route.fallback();
      },
    );
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/projects") {
        projectsAnswered.resolve();
      }
    });
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 60_000);
    const opening = page.goto("/inbox");
    await projectsAnswered.promise;
    await page.clock.runFor(32);
    releaseFavorites.resolve();
    await opening;
    const sidebar = page.getByRole("navigation", { name: "Main" });
    await expect(
      sidebar.getByRole("link", { name: project.name, exact: true }),
    ).toBeVisible();
    await expect(
      sidebar.getByRole("list", { name: "Favorites" }).getByRole("link"),
    ).toHaveCount(4);
    await page.clock.resume();
    expect(await readLayoutShift(page)).toBeLessThan(shiftLimit);

    const { data: listedFavorites } =
      await reader.api.request(listFavoritesRoute);
    for (const favorite of listedFavorites) {
      await reader.api.request(deleteFavoriteRoute, {
        params: { id: favorite.id },
      });
    }
    await page.reload();
    await expect(
      sidebar.getByRole("link", { name: project.name, exact: true }),
    ).toBeVisible();
    await expect(
      sidebar.getByRole("heading", { name: "Favorites" }),
    ).toHaveCount(0);
    const teamsButton = sidebar.getByRole("button", { name: "Teams" });
    const [activityBox, collapsedTeamsBox] = await boxesOf(
      sidebar.getByRole("link", { name: "Activity", exact: true }),
      teamsButton,
    );
    expect(
      (collapsedTeamsBox?.y ?? 999) -
        ((activityBox?.y ?? 0) + (activityBox?.height ?? 0)),
    ).toBeLessThanOrEqual(24);
    await context.close();
  }

  const other = await api.request(createProjectRoute, {
    body: {
      key: `U${tag.toUpperCase()}`,
      name: `Canal ${tag}`,
      visibility: "private",
    },
  });
  for (const actorId of [reader.user.id, beta.id]) {
    await api.request(setProjectMemberRoute, {
      params: { key: other.key, actorId },
      body: { role: "member" },
    });
  }
  const { task: canal } = await api.request(createTaskRoute, {
    body: {
      projectId: other.id,
      title: "Check the canal",
      assigneeId: reader.user.id,
      delegateId: beta.id,
      handoffNote: "Check the towpath.",
    },
  });
  for (const path of ["/my-tasks/assigned", "/agents"]) {
    const context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    await fromItsOwnAddress(context);
    const page = await context.newPage();
    await stopFollowingChanges(page);
    let labelTries = 0;
    let mentionTries = 0;
    let favTries = 0;
    const otherRequested = Promise.withResolvers<void>();
    const retryHeld = Promise.withResolvers<void>();
    const retryStarted = Promise.withResolvers<void>();
    const unavailable = {
      status: 503,
      contentType: "application/problem+json",
      body: JSON.stringify({
        type: "about:blank",
        title: "Service Unavailable",
        status: 503,
      }),
    };
    await page.route(
      (url: URL) => url.pathname === "/api/v1/favorites",
      async (route) => {
        favTries += 1;
        if (favTries === 1) return route.fulfill(unavailable);
        await retryHeld.promise;
        await route.fallback();
      },
    );
    await page.route("**/api/v1/labels?*", async (route) => {
      const key = new URL(route.request().url()).searchParams.get("project");
      if (key === other.key) {
        otherRequested.resolve();
        await retryHeld.promise;
        return route.fallback();
      }
      if (key !== project.key) return route.fallback();
      labelTries += 1;
      if (labelTries === 1) return route.fulfill(unavailable);
      retryStarted.resolve();
      await retryHeld.promise;
      await route.fallback();
    });
    await page.route(
      (url) =>
        url.pathname === "/api/v1/notifications" &&
        url.searchParams.get("holderMentionOnly") === "true",
      async (route) => {
        mentionTries += 1;
        if (mentionTries === 1) return route.fulfill(unavailable);
        retryStarted.resolve();
        await retryHeld.promise;
        await route.fallback();
      },
    );
    await page.goto(path);
    await otherRequested.promise;
    await expect(
      page
        .getByRole("main")
        .getByRole("link", { name: new RegExp(canal.identifier) }),
    ).toBeVisible();
    await expect(
      page.getByRole("main").getByRole("link", {
        name: new RegExp(sharedTasks[0]?.identifier ?? "NONE"),
      }),
    ).toBeVisible();
    await retryStarted.promise;
    retryHeld.resolve();
    await expect(
      page.getByRole("main").getByText("Sync").first(),
    ).toBeVisible();
    await context.close();
  }
});
