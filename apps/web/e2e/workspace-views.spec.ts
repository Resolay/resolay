import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  createFavoriteRoute,
  createLabelRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createWorkspaceViewRoute,
  getWorkspaceViewRoute,
  listFavoritesRoute,
  listLabelsRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listWorkspaceViewsRoute,
  previewWorkspaceViewRoute,
  removeProjectMemberRoute,
  type Status,
  type StatusType,
  setProjectMemberRoute,
  updateTaskRoute,
  updateUserRoute,
  updateWorkspaceViewRoute,
  ViewId,
  type WorkspaceViewFilter,
} from "@resolay/schema";
import type { AnyRouter } from "@tanstack/react-router";
import { liveOnlyHeader, savedAnswerHeader } from "../src/offline.ts";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

for (const width of [1280, 390]) {
  test(`workspace views show readable tasks and follow changes at ${width}px`, async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    const { api } = await workspace();
    const makeTeam = (name: string) =>
      api.request(createProjectRoute, {
        body: {
          name,
          key: `V${uniqueSuffix().toUpperCase()}`,
          visibility: "private",
        },
      });
    const [first, second, gaining, hidden] = await Promise.all([
      makeTeam("Design"),
      makeTeam("Operations"),
      makeTeam("Support"),
      makeTeam("Internal"),
    ]);
    const reader = await newReader(api, first);
    const joinTeam = ({ key }: typeof first) =>
      api.request(setProjectMemberRoute, {
        params: { key, actorId: reader.user.id },
        body: { role: "member" },
      });
    await joinTeam(second);
    const existing = (type: StatusType) =>
      reader.api.requestAll(listTasksRoute, { query: { statusType: type } });
    const [alreadyDone, alreadyTodo] = await Promise.all([
      existing("completed"),
      existing("unstarted"),
    ]);
    const status = async (team: typeof first, type: StatusType) => {
      const { data } = await api.request(listStatusesRoute, {
        params: { key: team.key },
      });
      const result = data.find((each) => each.type === type);
      if (!result) throw new Error(`Missing ${type} in ${team.name}`);
      return result;
    };
    const makeTask = async (title: string, status: Status) =>
      (
        await api.request(createTaskRoute, {
          body: {
            title,
            projectId: status.projectId,
            statusId: status.id,
            priority: 2,
          },
        })
      ).task;
    const customStatus = (name: string, type: "started" | "triage") =>
      api.request(createStatusRoute, {
        params: { key: first.key },
        body: { name, type, color: "#8050b0", position: 0 },
      });
    await customStatus("Review", "started");
    const triage = await customStatus("Incoming", "triage");
    const [a, b, gained, secret] = await Promise.all([
      makeTask("Proofread the draft", await status(first, "unstarted")),
      makeTask("Inventory the parts", await status(second, "unstarted")),
      makeTask("Update the welcome note", await status(gaining, "unstarted")),
      makeTask("Private delivery", await status(hidden, "completed")),
      makeTask("Sort the submissions", triage),
    ]);
    const doneStatus = await status(first, "completed");
    const oldest = await makeTask("First completed task", doneStatus);
    for (let start = 0; start < 50; start += 5) {
      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          makeTask(`Completed draft ${start + i + 1}`, doneStatus),
        ),
      );
    }

    const continuations: string[] = [];
    const writes: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname === "/api/v1/tasks" && url.searchParams.has("cursor"))
        continuations.push(url.searchParams.get("statusType") ?? "");
      if (
        request.method() === "PATCH" &&
        url.pathname.startsWith("/api/v1/tasks/")
      )
        writes.push(url.pathname);
    });
    await openSignedIn(page, reader.api, "/views");
    const board = page.getByRole("region", { name: "Board", exact: true });
    const column = (name: string) =>
      board.getByRole("region", { name, exact: true });
    const taskLink = (task: typeof a) =>
      page.getByRole("link", {
        name: `${task.identifier} ${task.title}`,
        exact: true,
      });
    const card = (task: typeof a) =>
      board.getByRole("listitem").filter({ has: taskLink(task) });
    const done = column("Done");
    await expect(
      page.getByRole("heading", { name: "All teams" }),
    ).toBeVisible();
    await expect(done.getByRole("heading")).toHaveText("Done50+");
    await expect(column("Todo").getByRole("heading")).toHaveText(
      `Todo${alreadyTodo.length + 2}`,
    );
    await expect(taskLink(secret)).toHaveCount(0);
    await expect(taskLink(oldest)).toHaveCount(0);
    expect(continuations).toEqual([]);

    const layout = page.getByRole("group", { name: "Layout" });
    const grouping = page.getByRole("group", { name: "Group by" });
    await expect(layout.getByRole("link", { name: "Board" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(
      grouping.getByRole("link", { name: "Status type" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Group by", { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    const captures = process.env.RESOLAY_CAPTURES_DIR;
    if (width === 390)
      await column("Todo").evaluate((element) =>
        element.scrollIntoView({ block: "nearest", inline: "start" }),
      );
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      expect(
        (
          await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
      if (captures && !process.env.E2E_DELAY_SEED) {
        await mkdir(captures, { recursive: true });
        await page.screenshot({
          path: join(captures, `workspace-board-${width}-${colorScheme}.png`),
        });
      }
    }

    const load = done.getByRole("button", {
      name: "Load more in Done",
      exact: true,
    });
    await expect(load).toBeEnabled();
    await done.getByRole("link").last().focus();
    await moveFocusTo(page, "Tab", load);
    const doneRead = (url: URL) =>
      url.pathname === listTasksRoute.path &&
      url.searchParams.get("statusType") === "completed";
    const nextDonePage = (url: URL) =>
      doneRead(url) && url.searchParams.has("cursor");
    const releaseRefresh = Promise.withResolvers<void>();
    let refreshing = false;
    await page.route(
      (url) => doneRead(url) && !nextDonePage(url),
      async (route) => {
        refreshing = true;
        await releaseRefresh.promise;
        await route.fallback();
      },
      { times: 1 },
    );
    try {
      await api.request(updateTaskRoute, {
        params: { ref: oldest.identifier },
        body: { priority: 1 },
      });
      await expect.poll(() => refreshing, { timeout: 20_000 }).toBe(true);
      await expect(load).toBeEnabled();
      await expect(load).toBeFocused();
      const next = page.waitForRequest((request) =>
        nextDonePage(new URL(request.url())),
      );
      await page.keyboard.press("Enter");
      await next;
    } finally {
      releaseRefresh.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(taskLink(oldest)).toBeFocused();
    await expect(done.getByRole("heading")).toHaveText(
      `Done${alreadyDone.length + 51}`,
    );
    expect(continuations).toContain("completed");

    await page.reload();
    await expect(load).toBeVisible();
    await page.route(nextDonePage, (route) => route.fulfill({ status: 400 }), {
      times: 1,
    });
    await load.focus();
    await page.keyboard.press("Enter");
    await expect(done.getByRole("alert")).toHaveText(
      "Could not load more tasks.",
    );
    await expect(load).toBeFocused();
    await expect(load).toBeEnabled();
    await page.keyboard.press("Enter");
    await expect(taskLink(oldest)).toBeFocused();

    const drop = async (task: typeof a, destination: string) => {
      const source = card(task);
      const target = column(destination);
      if (width === 1280 && destination === "In Progress")
        return source.dragTo(target);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      await source.dispatchEvent("dragstart", { dataTransfer });
      await target.dispatchEvent("dragenter", {
        dataTransfer,
        cancelable: true,
      });
      await target.dispatchEvent("dragover", {
        dataTransfer,
        cancelable: true,
      });
      await target.dispatchEvent("drop", { dataTransfer, cancelable: true });
      await source.dispatchEvent("dragend", { dataTransfer });
      await dataTransfer.dispose();
    };
    await drop(a, "In Progress");
    await expect(
      column("In Progress").getByRole("link", {
        name: new RegExp(a.identifier),
      }),
    ).toBeVisible();
    await expect(card(a).getByText("Review", { exact: true })).toBeVisible();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: `${a.identifier} moved to Review.` }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(
      column("Todo").getByRole("link", { name: new RegExp(a.identifier) }),
    ).toBeVisible();

    const beforeRefusal = writes.length;
    await drop(b, "Triage");
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "This team has no status of that type." }),
    ).toBeVisible();
    expect(writes).toHaveLength(beforeRefusal);

    await taskLink(a).focus();
    await page.keyboard.press("x");
    await taskLink(b).focus();
    await page.keyboard.press("x");
    await page.keyboard.press("s");
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Select tasks from one team." }),
    ).toBeVisible();
    expect(writes).toHaveLength(beforeRefusal);
    await page.keyboard.press("p");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Home");
    await expect(page.getByRole("menuitem", { name: "Urgent" })).toBeFocused();
    await page.keyboard.press("Enter");
    for (const task of [a, b])
      await expect(
        card(task).getByRole("button", { name: "Priority: Urgent" }),
      ).toBeVisible();
    await page.keyboard.press("Escape");
    const picker = card(b).getByRole("button", {
      name: "Status: Todo",
      exact: true,
    });
    await picker.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");

    const oldAnswer = Promise.withResolvers<void>();
    const releaseAnswer = Promise.withResolvers<void>();
    let held = false;
    await page.route(
      (url) =>
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("statusType") === "unstarted",
      async (route) => {
        if (held) return route.fallback();
        held = true;
        const answer = await fetchFromItsOwnAddress(route, context);
        expect((await answer.json()).data).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: b.id })]),
        );
        oldAnswer.resolve();
        await releaseAnswer.promise;
        await route.fulfill({ response: answer });
      },
    );
    try {
      await api.request(updateTaskRoute, {
        params: { ref: b.identifier },
        body: { title: "Inventory the supplies" },
      });
      await oldAnswer.promise;
      await joinTeam(gaining);
      await api.request(removeProjectMemberRoute, {
        params: { key: second.key, actorId: reader.user.id },
      });
      await expect(taskLink(gained)).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByRole("link", { name: new RegExp(b.identifier) }),
      ).toHaveCount(0);
    } finally {
      releaseAnswer.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(column("Todo").getByRole("heading")).toHaveText(
      `Todo${alreadyTodo.length + 2}`,
    );
    await expect(
      page.getByRole("link", { name: new RegExp(b.identifier) }),
    ).toHaveCount(0);
    await expect(taskLink(secret)).toHaveCount(0);

    await layout.getByRole("link", { name: "List", exact: true }).click();
    await grouping.getByRole("link", { name: "Team", exact: true }).click();
    await expect(page).toHaveURL(
      /layout=list&group=team|group=team&layout=list/,
    );
    await expect(
      page.getByRole("heading", { name: new RegExp(gaining.name) }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Team" })).toHaveValue("");
    await page.keyboard.press("Escape");
    await setWorkerOffline(context, true);
    await expect(
      page.getByText("Connect to use workspace views."),
    ).toBeVisible();
    await expect(taskLink(gained)).toHaveCount(0);

    await setWorkerOffline(context, false);
    await layout.getByRole("link", { name: "Board", exact: true }).click();
    await grouping
      .getByRole("link", { name: "Status type", exact: true })
      .click();
    await expect(taskLink(gained)).toBeVisible();
    await taskLink(gained).focus();
    await page.keyboard.press("x");
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
    const focusedCard = await taskLink(gained).elementHandle();
    const projectPath = "/api/v1/projects";
    const statusPath = `/api/v1/projects/${gaining.key}/statuses`;
    const taskPath = "/api/v1/tasks";
    const faults = new Map([
      [projectPath, 1],
      [statusPath, 3],
      [taskPath, 3],
    ]);
    let refuseTeams = false;
    const fresh = new Set<string>();
    await page.route(
      (url) => faults.has(url.pathname),
      async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        if (
          route.request().headers()[liveOnlyHeader] !== "true" ||
          (pathname === taskPath &&
            searchParams.get("statusType") !== "unstarted")
        )
          return route.fallback();
        if (refuseTeams && pathname === projectPath)
          return route.fulfill({ status: 403, json: {} });
        const left = faults.get(pathname) ?? 0;
        if (left > 0) {
          faults.set(pathname, left - 1);
          return route.fulfill({ status: 503, json: {} });
        }
        const response = await fetchFromItsOwnAddress(route, context);
        await route.fulfill({ response });
        if (response.ok()) fresh.add(pathname);
      },
    );
    const changePriority = (priority: 1 | 2) =>
      api.request(updateTaskRoute, {
        params: { ref: a.identifier },
        body: { priority },
      });
    await changePriority(2);
    await expect.poll(() => fresh.size, { timeout: 30_000 }).toBe(faults.size);
    await expect(
      card(a).getByRole("button", { name: "Priority: High" }),
    ).toBeVisible();
    await expect(taskLink(gained)).toBeFocused();
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
    expect(
      await focusedCard?.evaluate((node) => node === document.activeElement),
    ).toBe(true);
    refuseTeams = true;
    await changePriority(1);
    await expect(
      page.getByRole("alert").filter({ hasText: "Something went wrong" }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(board).toHaveCount(0);
  });
}

for (const width of [1280, 390]) {
  test(`workspace filters stay in the link and page matching tasks at ${width}px`, async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 900 });
    const { api } = await workspace();
    const team = (name: string) =>
      api.request(createProjectRoute, {
        body: {
          name,
          key: `V${uniqueSuffix().toUpperCase()}`,
          visibility: "private",
        },
      });
    const harbor = await team("Harbor");
    const studio = await team("Studio");
    const writer = await newReader(api, harbor, "Mina Park");
    const reader = await newReader(api, harbor, "Owen Vale");
    await api.request(setProjectMemberRoute, {
      params: { key: studio.key, actorId: writer.user.id },
      body: { role: "member" },
    });
    const statuses = (key: typeof harbor.key) =>
      api.request(listStatusesRoute, { params: { key } });
    const [harborStatuses, studioStatuses] = await Promise.all([
      statuses(harbor.key),
      statuses(studio.key),
    ]);
    const done = harborStatuses.data.find(({ type }) => type === "completed");
    const todo = harborStatuses.data.find(({ type }) => type === "unstarted");
    const studioDone = studioStatuses.data.find(
      ({ type }) => type === "completed",
    );
    if (!done || !todo || !studioDone)
      throw new Error("Each team has Todo and Done");
    const add = async (title: string, status: Status, priority: 2 | 3 = 2) =>
      (
        await api.request(createTaskRoute, {
          body: {
            title,
            projectId: status.projectId,
            statusId: status.id,
            priority,
          },
        })
      ).task;
    const oldest = await add("File the first harbor report", done);
    for (let start = 0; start < 47; start += 6)
      await Promise.all(
        Array.from({ length: Math.min(6, 47 - start) }, (_, i) =>
          add(`Harbor report ${start + i + 1}`, done),
        ),
      );
    const [launch, supplies, entering, hidden, open] = await Promise.all([
      add("Launch review", done),
      add("Supplies review", done),
      add("Supplies checklist", done, 3),
      add("Review studio plans", studioDone),
      add("Write the harbor notes", todo),
    ]);
    const reported = `Reported ${uniqueSuffix()}`;
    const [, , studioBug] = await Promise.all([
      api.request(createLabelRoute, {
        body: { name: reported, color: "#8050b0", projectId: null },
      }),
      api.request(createLabelRoute, {
        body: { name: "Bug", color: "#8050b0", projectId: harbor.id },
      }),
      api.request(createLabelRoute, {
        body: { name: "Bug", color: "#8050b0", projectId: studio.id },
      }),
    ]);

    const readPreviews = (url: URL) =>
      url.pathname === previewWorkspaceViewRoute.path;
    const labelReads = new Set<string>();
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        url.pathname === "/api/v1/labels" &&
        request.headers()[liveOnlyHeader] === "true"
      )
        labelReads.add(url.searchParams.get("project") ?? "workspace");
    });
    await openSignedIn(page, writer.api, "/views");
    const filterButton = page.getByRole("button", {
      name: "Filter",
      exact: true,
    });
    const filters = page.getByRole("region", { name: "Active filters" });
    const board = page.getByRole("region", { name: "Board", exact: true });
    const doneColumn = board.getByRole("region", { name: "Done", exact: true });
    const task = (item: typeof oldest, at = page) =>
      at.getByRole("link", { name: new RegExp(`^${item.identifier} `) });
    const openField = async (name: string) => {
      await filterButton.click();
      await page.getByRole("menuitem", { name, exact: true }).hover();
    };
    const choice = (name: string) =>
      page.getByRole("menuitemcheckbox", { name, exact: true });
    const closeMenu = () => page.keyboard.press("Escape");
    const capture = async (name: string, color: string) => {
      const path = process.env.RESOLAY_CAPTURES_DIR;
      if (!path || process.env.E2E_DELAY_SEED) return;
      await mkdir(path, { recursive: true });
      await page.screenshot({
        path: join(path, `workspace-filter-${name}-${width}-${color}.png`),
      });
    };
    const colors = ["light", "dark"] as const;
    await expect(task(launch)).toBeVisible();
    await filterButton.click();
    await expect(
      page.getByRole("menuitem", { name: "Team", exact: true }),
    ).toBeVisible();
    for (const color of colors) {
      await page.emulateMedia({ colorScheme: color });
      await capture("menu", color);
    }
    await page.getByRole("menuitem", { name: "Team", exact: true }).hover();
    await choice("Harbor").click();
    await choice("Studio").click();
    await closeMenu();
    await openField("Status type");
    await choice("Done").click();
    await closeMenu();
    await openField("Priority");
    await choice("High").click();
    await closeMenu();
    await expect(filters).toContainText("Team is Harbor, Studio");
    await expect(filters).toContainText("Status type is Done");
    await expect(filters).toContainText("Priority is High");
    await expect(task(supplies)).toBeVisible();
    await expect(task(entering)).toHaveCount(0);
    await expect(task(open)).toHaveCount(0);
    await expect(task(oldest)).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await doneColumn.evaluate((column) => {
      const board = column.closest('[aria-label="Board"]');
      board?.scrollBy({
        left:
          column.getBoundingClientRect().left -
          board.getBoundingClientRect().left,
      });
    });
    for (const color of colors) {
      await page.emulateMedia({ colorScheme: color });
      await capture("board", color);
      expect(
        (
          await new AxeBuilder({ page })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
            .analyze()
        ).violations,
      ).toEqual([]);
    }

    const more = doneColumn.getByRole("button", { name: "Load more in Done" });
    const nextPage = page.waitForRequest(
      (request) =>
        readPreviews(new URL(request.url())) &&
        request.postDataJSON()?.statusType === "completed" &&
        !!request.postDataJSON()?.cursor,
    );
    await more.click();
    expect((await nextPage).postDataJSON().filter).toEqual(
      JSON.parse(new URL(page.url()).searchParams.get("filter") ?? "null"),
    );
    await expect(task(oldest)).toBeFocused();
    await expect(task(entering)).toHaveCount(0);
    const copiedLink = page.url();

    expect([...labelReads]).toEqual([]);
    await openField("Labels");
    await expect(choice(reported)).toBeVisible();
    await expect(choice(`${harbor.key} / Bug`)).toBeVisible();
    await expect(choice(`${studio.key} / Bug`)).toBeVisible();
    expect([...labelReads].sort()).toEqual(
      [harbor.key, studio.key, "workspace"].sort(),
    );
    await closeMenu();

    const harborBugName = `${harbor.key} / Bug`;
    const studioBugName = `${studio.key} / Bug`;
    await openField("Team");
    await choice("Studio").click();
    await closeMenu();
    await expect(filters).toContainText("Team is Harbor");
    await openField("Labels");
    await choice(harborBugName).click();
    await closeMenu();
    await page.reload();
    await expect(filters).toContainText(`Labels is ${harborBugName}`);

    const removeTeam = filters.getByRole("button", {
      name: "Remove Team filter",
    });
    await removeTeam.click();
    await expect(removeTeam).toHaveCount(0);
    const releaseLabel = Promise.withResolvers<void>();
    let labelHeld = false;
    await page.route(
      (url) =>
        url.pathname === listLabelsRoute.path &&
        url.searchParams.get("project") === harbor.key,
      async (route) => {
        if (route.request().headers()[liveOnlyHeader] !== "true")
          return route.fallback();
        labelHeld = true;
        await releaseLabel.promise;
        await route.fallback();
      },
    );
    try {
      await page.reload();
      await expect.poll(() => labelHeld).toBe(true);
      await expect(filters).toContainText("Labels is …");
    } finally {
      releaseLabel.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(filters).toContainText(`Labels is ${harborBugName}`);
    await openField("Labels");
    await expect(choice(reported)).toBeVisible();
    await expect(choice(harborBugName)).toHaveCount(0);
    await closeMenu();

    await openField("Team");
    await choice("Studio").click();
    await closeMenu();
    await filters
      .getByRole("button", { name: "Team is, switch to is not" })
      .click();
    await expect(filters).toContainText("Team is not Studio");
    await openField("Labels");
    await expect(choice(harborBugName)).toBeVisible();
    await expect(choice(studioBugName)).toHaveCount(0);
    await closeMenu();
    await page.goto(copiedLink);

    await filters
      .getByRole("button", { name: "Priority is, switch to is not" })
      .click();
    await expect(task(entering)).toBeVisible();
    await expect(task(supplies)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(copiedLink);
    await page.reload();
    await expect(task(supplies)).toBeVisible();
    await expect(task(entering)).toHaveCount(0);

    const other = await browser.newPage({
      viewport: { width, height: 900 },
      serviceWorkers: "block",
    });
    try {
      await openSignedIn(other, reader.api, copiedLink);
      await expect(task(supplies, other)).toBeVisible();
      await expect(task(hidden, other)).toHaveCount(0);
      const otherFilters = other.getByRole("region", {
        name: "Active filters",
      });
      await expect(otherFilters).toContainText("Team is Harbor, Unavailable");
      await expect(otherFilters).not.toContainText("Studio");
      await expect(otherFilters.locator(`[title*="${studio.id}"]`)).toHaveCount(
        0,
      );
      await expect(other.locator("main")).not.toContainText(studio.id);

      const studioLabelLink = new URL(copiedLink);
      const linkFilter = JSON.parse(
        studioLabelLink.searchParams.get("filter") ?? "[]",
      );
      studioLabelLink.searchParams.set(
        "filter",
        JSON.stringify([
          ...linkFilter,
          { field: "label", operator: "is", values: [studioBug.id] },
        ]),
      );
      await other.goto(studioLabelLink.href);
      await expect(otherFilters).toContainText("Labels is Unavailable");
      await expect(otherFilters).not.toContainText(studioBugName);
      await expect(otherFilters).not.toContainText(studioBug.id);
      await expect(
        otherFilters.locator(`[title*="${studioBug.id}"]`),
      ).toHaveCount(0);
    } finally {
      await other.close();
    }

    const applyTextByKeyboard = async (value: string) => {
      await page.keyboard.press("f");
      await expect(
        page.getByRole("menuitem", { name: "Text", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("End");
      await expect(
        page.getByRole("menuitem", { name: "Text", exact: true }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      const text = page.getByRole("textbox", { name: "Text" });
      await expect(text).toBeFocused();
      await page.keyboard.press("Control+a");
      await page.keyboard.type(value);
      await page.keyboard.press("Enter");
      await expect(filters).toContainText(`Text is ${value}`);
    };
    await applyTextByKeyboard("Launch");
    await expect(task(launch)).toBeVisible();
    await expect(task(supplies)).toHaveCount(0);
    const oldLink = page.url();
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    let blocked = false;
    await stopFollowingChanges(page);
    await page.route(readPreviews, async (route) => {
      const body = route.request().postDataJSON();
      if (
        blocked ||
        body.statusType !== "completed" ||
        !body.filter.some(
          ({ field, values }: { field: string; values: string[] }) =>
            field === "text" && values[0] === "Launch",
        )
      )
        return route.fallback();
      blocked = true;
      const answer = await fetchFromItsOwnAddress(route, context);
      expect((await answer.json()).data).toEqual([
        expect.objectContaining({ id: launch.id }),
      ]);
      requested.resolve();
      await release.promise;
      try {
        await route.fulfill({ response: answer });
      } finally {
        returned.resolve();
      }
    });
    try {
      await page.goto(oldLink);
      await requested.promise;
      await applyTextByKeyboard("Supplies");
      release.resolve();
      await returned.promise;
      await expect(task(launch).or(task(supplies))).toBeVisible();
      expect(await task(launch).count()).toBe(0);
      await expect(task(supplies)).toBeVisible();
    } finally {
      release.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }

    await page.reload();
    await expect(task(supplies)).toBeVisible();
    await Promise.all([
      api.request(updateTaskRoute, {
        params: { ref: entering.identifier },
        body: { priority: 2 },
      }),
      api.request(updateTaskRoute, {
        params: { ref: supplies.identifier },
        body: { priority: 3 },
      }),
    ]);
    await expect(task(entering)).toBeVisible({ timeout: 20_000 });
    await expect(task(supplies)).toHaveCount(0);
    await page
      .getByRole("group", { name: "Layout" })
      .getByRole("link", { name: "List" })
      .click();
    await expect(task(entering)).toBeVisible();
    await expect(task(launch)).toHaveCount(0);
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Team" })).toHaveValue("");
    await page.keyboard.press("Escape");
    await setWorkerOffline(context, true);
    await expect(
      page.getByText("Connect to use workspace views."),
    ).toBeVisible();
    await expect(task(entering)).toHaveCount(0);
    await setWorkerOffline(context, false);
    await expect(task(entering)).toBeVisible();

    const bad = new URL(copiedLink);
    bad.searchParams.set("filter", "invalid");
    await page.goto(bad.href);
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "This link has a filter that does not work here." }),
    ).toBeVisible();
    await expect(task(open)).toBeVisible();

    for (const [status, title, body, wanted] of [
      [
        400,
        "This filter value is unavailable.",
        {},
        "This filter value is unavailable.",
      ],
      [422, "This filter is unsupported.", {}, "Reload to use this view."],
      [
        200,
        "",
        { data: "unknown", nextCursor: null },
        "Reload to use this view.",
      ],
    ] as const) {
      await page.route(readPreviews, (route) =>
        route.fulfill({
          status,
          contentType:
            status === 200 ? "application/json" : "application/problem+json",
          json: status === 200 ? body : { type: "about:blank", title, status },
        }),
      );
      await page.goto(copiedLink);
      await expect(
        page.getByRole("alert").filter({ hasText: wanted }),
      ).toBeVisible();
      await expect(board).toHaveCount(0);
      await filters.getByRole("button", { name: "Clear filters" }).click();
      await expect(task(open)).toBeVisible();
      await page.unroute(readPreviews);
    }
  });
}

test.describe("with a service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("workspace views keep live answers out of offline storage and refuse saved answers", async ({
    page,
    context,
  }) => {
    const { api } = await workspace();
    const team = await api.request(createProjectRoute, {
      body: { name: "Field work", key: `V${uniqueSuffix().toUpperCase()}` },
    });
    const reader = await newReader(api, team);
    const { data } = await api.request(listStatusesRoute, {
      params: { key: team.key },
    });
    const todo = data.find(({ type }) => type === "unstarted");
    if (!todo) throw new Error("The team needs a Todo status");
    const { task } = await api.request(createTaskRoute, {
      body: {
        title: "Check the equipment",
        projectId: team.id,
        statusId: todo.id,
      },
    });
    await openSignedIn(page, reader.api);
    await expect
      .poll(() =>
        page.evaluate(() => navigator.serviceWorker.controller !== null),
      )
      .toBe(true);

    const paths = [
      "/api/v1/projects",
      "/api/v1/tasks",
      `/api/v1/projects/${team.key}/statuses`,
    ];
    const liveTeamName = `Live field work ${uniqueSuffix()}`;
    let savedPath: string | undefined;
    const livePaths = new Set<string>();
    await page.route(
      (url) => paths.includes(url.pathname),
      async (route) => {
        const { pathname, searchParams } = new URL(route.request().url());
        if (
          pathname === "/api/v1/tasks" &&
          searchParams.get("statusType") !== "unstarted"
        )
          return route.fallback();
        if (route.request().headers()[liveOnlyHeader] !== "true")
          return route.fallback();
        livePaths.add(pathname);
        const response = await fetchFromItsOwnAddress(route, context);
        const answer = await response.json();
        if (pathname === "/api/v1/projects")
          for (const item of answer.data)
            if (item.id === team.id) item.name = liveTeamName;
        const headers = response.headers();
        if (pathname === savedPath) headers[savedAnswerHeader] = "server";
        await route.fulfill({ response, headers, json: answer });
      },
    );
    await page.goto("/views");
    await expect(page.getByText(liveTeamName, { exact: true })).toBeVisible();
    expect([...livePaths].sort()).toEqual([...paths].sort());

    const cache = await page.evaluate(
      async ({ key, liveTeamName }) => {
        const saved = await caches.open("resolay-api-2");
        const used = await saved.keys();
        const statuses = used.some(
          ({ url }) =>
            new URL(url).pathname === `/api/v1/projects/${key}/statuses`,
        );
        const tasks = used.some(({ url }) =>
          new URL(url).searchParams.has("statusType"),
        );
        const liveTeam = (
          await Promise.all(
            used.map(async (request) =>
              (
                await (await saved.match(request))?.text()
              )?.includes(liveTeamName),
            ),
          )
        ).some(Boolean);
        return { statuses, tasks, liveTeam };
      },
      { key: team.key, liveTeamName },
    );
    expect(cache).toEqual({ statuses: false, tasks: false, liveTeam: false });

    for (const path of paths) {
      savedPath = path;
      await page.reload();
      await expect(
        page.getByRole("alert").filter({ hasText: "Reload to use this view." }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: new RegExp(task.identifier) }),
      ).toHaveCount(0);
    }
  });
});

for (const width of [1280, 390]) {
  test(`people save and open workspace views at ${width}px`, async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width, height: 900 });
    const { api } = await workspace();
    const makeTeam = (name: string) =>
      api.request(createProjectRoute, {
        body: {
          name,
          key: `V${uniqueSuffix().toUpperCase()}`,
          visibility: "private",
        },
      });
    const [harbor, studio] = await Promise.all([
      makeTeam("Harbor"),
      makeTeam("Studio"),
    ]);
    const writer = await newReader(api, harbor, "Sasha Reed");
    const reader = await newReader(api, harbor, "Avery Clark");
    await api.request(setProjectMemberRoute, {
      params: { key: studio.key, actorId: writer.user.id },
      body: { role: "member" },
    });
    await api.request(updateUserRoute, {
      params: { id: reader.user.id },
      body: { role: "admin" },
    });
    const todo = async (team: typeof harbor) => {
      const { data } = await api.request(listStatusesRoute, {
        params: { key: team.key },
      });
      const status = data.find(({ type }) => type === "unstarted");
      if (!status) throw new Error(`Missing Todo in ${team.name}`);
      return status;
    };
    const [atHarbor, atStudio] = await Promise.all([
      todo(harbor),
      todo(studio),
    ]);
    const makeTask = async (status: Status, title: string, priority: 2 | 3) =>
      (
        await api.request(createTaskRoute, {
          body: {
            projectId: status.projectId,
            statusId: status.id,
            title,
            priority,
          },
        })
      ).task;
    const [lantern, inventory, shipment] = await Promise.all([
      makeTask(atHarbor, "Harbor lantern", 2),
      makeTask(atHarbor, "Harbor inventory", 3),
      makeTask(atStudio, "Studio shipment", 2),
    ]);
    const teams: WorkspaceViewFilter = [
      { field: "team", operator: "is", values: [harbor.id, studio.id] },
    ];
    const priority: WorkspaceViewFilter = [
      { field: "priority", operator: "is", values: ["2"] },
    ];
    const taskLink = (task: typeof lantern, at = page) =>
      at.getByRole("link", {
        name: `${task.identifier} ${task.title}`,
        exact: true,
      });
    const heading = (name: string, at = page) =>
      at.getByRole("heading", { name, exact: true });
    const titleButton = (name: string) => heading(name).getByRole("button");
    const choose = async (field: string, names: string[], at = page) => {
      const touch = width === 390 && at !== page;
      const trigger = at.getByRole("button", { name: "Filter", exact: true });
      const entry = at.getByRole("menuitem", { name: field, exact: true });
      if (touch) {
        await trigger.tap();
        await entry.tap();
      } else {
        await trigger.click();
        await entry.hover();
      }
      for (const name of names) {
        const value = at.getByRole("menuitemcheckbox", { name, exact: true });
        if (touch) await value.tap();
        else await value.click();
      }
      await at.keyboard.press("Escape");
    };
    const capture = async (state: string) => {
      const path = process.env.RESOLAY_CAPTURES_DIR;
      if (!path || process.env.E2E_DELAY_SEED) return;
      await mkdir(path, { recursive: true });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({
          path: join(
            path,
            `workspace-saving-${state}-${width}-${colorScheme}.png`,
          ),
        });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    const viewAction = async (name: string) => {
      await page.getByRole("button", { name: "View options" }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };
    const dialog = page.getByRole("dialog");
    const name = "Harbor and Studio";
    const longer =
      "The schedule of work across Harbor and Studio for the autumn handoff";
    const save = page.getByRole("button", { name: "Save", exact: true });
    const showSidebar = page.getByRole("button", { name: "Open navigation" });
    const favorites = page.getByRole("list", { name: "Favorites" });
    const list = page
      .getByRole("group", { name: "Layout" })
      .getByRole("link", { name: "List" });

    await openSignedIn(page, writer.api, "/views");
    await choose("Team", ["Harbor", "Studio"]);
    await list.click();
    await page.keyboard.press("Alt+v");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("checkbox", { name: "Show in my sidebar" }),
    ).toBeChecked();
    await dialog.getByRole("textbox", { name: "Name" }).fill(name);
    await capture("dialog");
    const created = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === createWorkspaceViewRoute.path &&
        response.request().method() === "POST" &&
        response.status() === 201,
    );
    await dialog
      .getByRole("button", { name: "Save view", exact: true })
      .click();
    const id = ViewId.parse((await (await created).json()).id);
    const open = `/views/${id}`;
    const read = () =>
      writer.api.request(getWorkspaceViewRoute, { params: { id } });
    await expect(heading(name)).toBeVisible();
    await expect(page).toHaveURL(open);
    await expect(list).toHaveAttribute("aria-current", "page");
    await expect(taskLink(shipment)).toBeVisible();
    if (width === 390) await showSidebar.click();
    const favorite = favorites.getByRole("link", { name, exact: true });
    await expect(favorite).toHaveAttribute("href", open);
    await expect(favorite).toHaveAttribute("aria-current", "page");
    await capture("star");
    await page.getByRole("link", { name: "Views", exact: true }).click();
    await expect(heading("All teams")).toBeVisible();
    if (width === 390) await showSidebar.click();
    await favorite.click();
    await expect(page).toHaveURL(open);
    await expect(heading(name)).toBeVisible();

    await choose("Priority", ["High"]);
    await expect(taskLink(inventory)).toHaveCount(0);
    const draft = page.url();
    await page.reload();
    await expect(save).toBeVisible();
    await expect(taskLink(lantern)).toBeVisible();
    await expect(taskLink(inventory)).toHaveCount(0);
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(taskLink(inventory)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(draft);
    await expect(save).toBeVisible();
    await expect(taskLink(shipment)).toBeVisible();
    await capture("draft");

    const byTeam = page
      .getByRole("group", { name: "Group by" })
      .getByRole("link", { name: "Team", exact: true });
    await byTeam.click();
    await page.getByRole("button", { name: "Save as new view" }).click();
    await dialog.getByRole("textbox", { name: "Name" }).fill(longer);
    await dialog
      .getByRole("checkbox", { name: "Show in my sidebar" })
      .uncheck();
    await dialog.getByRole("button", { name: "Save as new view" }).click();
    await expect(titleButton(longer)).toHaveAttribute("title", longer);
    await expect(byTeam).toHaveAttribute("aria-current", "page");
    const copy = page.url();
    if (width === 390) await showSidebar.click();
    await expect(
      favorites.getByRole("link", { name: longer, exact: true }),
    ).toHaveCount(0);
    if (width === 390) await page.keyboard.press("Escape");
    const catalog = (url: URL) => url.pathname === listWorkspaceViewsRoute.path;
    await page.route(catalog, (route) => route.fulfill({ status: 503 }));
    await page.reload();
    await titleButton(longer).press("Enter");
    const current = page.getByRole("menuitem", { name: longer });
    await expect(current).toHaveAttribute("title", longer);
    await expect(current).toHaveAttribute("aria-current", /^(true|page)$/);
    const firstItem = page.getByRole("menuitem", {
      name: "All teams",
      exact: true,
    });
    await expect(firstItem).toBeVisible();
    await expect(firstItem).not.toHaveAttribute("aria-current");
    await expect(page.getByText("Personal", { exact: true })).toBeVisible();
    await expect(page.getByText("Shared", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.unroute(catalog);
    await page.reload();
    await expect(titleButton(longer)).toBeVisible();
    await moveFocusTo(page, "Tab", titleButton(longer));
    await page.keyboard.press("Enter");
    await page.keyboard.press("Home");
    await expect(firstItem).toBeFocused();
    const originalItem = page.getByRole("menuitem", { name, exact: true });
    await expect(originalItem).toBeVisible();
    await moveFocusTo(page, "ArrowDown", originalItem);
    await page.keyboard.press("Enter");
    await expect(heading(name)).toBeVisible();

    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const previousTasks = (url: URL) =>
      url.pathname === listTasksRoute.path &&
      url.searchParams.get("view") === id &&
      url.searchParams.get("statusType") === "unstarted";
    await page.route(
      previousTasks,
      async (route) => {
        try {
          const response = await fetchFromItsOwnAddress(route, context);
          held.resolve();
          await release.promise;
          await route.fulfill({ response });
        } finally {
          delivered.resolve();
        }
      },
      { times: 1 },
    );
    try {
      await page.reload();
      await held.promise;
      await titleButton(name).press("Enter");
      await expect(current).toBeVisible();
      await page.keyboard.press("Home");
      await moveFocusTo(page, "ArrowDown", current);
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(copy);
      await expect(taskLink(lantern)).toBeVisible();
    } finally {
      release.resolve();
    }
    await delivered.promise;
    await expect(taskLink(inventory)).toHaveCount(0);

    await page.goto(draft);
    await expect(save).toBeVisible();
    await expect(taskLink(shipment)).toBeVisible();
    const updatePath = updateWorkspaceViewRoute.path.replace("{id}", id);
    const latest = [
      { field: "text", operator: "is", values: ["Harbor"] },
      { field: "priority", operator: "is", values: ["3"] },
    ] satisfies WorkspaceViewFilter;
    const old = await read();
    const updateRequest = (url: URL) => url.pathname === updatePath;
    await page.route(updateRequest, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      await writer.api.request(updateWorkspaceViewRoute, {
        params: { id },
        headers: { "if-match": `"${old.version}"` },
        body: { filter: latest },
      });
      await route.fallback();
    });
    await save.click();
    await expect(
      page.getByText(
        "This view changed meanwhile. Your changes are shown on top of the newest version.",
      ),
    ).toBeVisible();
    await expect(page).toHaveURL(draft);
    const chips = page.getByRole("region", { name: "Active filters" });
    await expect(chips).toContainText("Text is Harbor");
    await expect(chips).toContainText("Priority is High");
    await expect(taskLink(lantern)).toBeVisible();
    await expect(taskLink(inventory)).toHaveCount(0);
    await expect(taskLink(shipment)).toHaveCount(0);
    await page.unroute(updateRequest);
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(taskLink(inventory)).toBeVisible();
    await expect(taskLink(lantern)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(draft);
    await expect(taskLink(lantern)).toBeVisible();
    const updated = page.waitForRequest(
      (request) =>
        request.method() === "PATCH" &&
        new URL(request.url()).pathname === updatePath,
    );
    await save.click();
    const patch = await updated;
    expect(patch.postDataJSON()).toEqual({
      filter: priority,
      removeFields: [],
    });
    expect(patch.headers()["if-match"]).toBe(`"${old.version + 1}"`);
    await expect(page).toHaveURL(open);
    await expect(taskLink(lantern)).toBeVisible();

    await chips.getByRole("button", { name: "Remove Priority filter" }).click();
    await expect(save).toBeVisible();
    const beforeRemoval = await read();
    const removed = await writer.api.request(updateWorkspaceViewRoute, {
      params: { id },
      headers: { "if-match": `"${beforeRemoval.version}"` },
      body: { removeFields: ["priority"] },
    });
    await page.reload();
    await expect(save).toBeVisible();
    await expect(taskLink(inventory)).toBeVisible();
    await save.click();
    await expect(page).toHaveURL(open);
    expect((await read()).version).toBe(removed.version);

    await viewAction("Rename…");
    const renamed = "Harbor review";
    await dialog.getByRole("textbox", { name: "Name" }).fill(renamed);
    await dialog.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(heading(renamed)).toBeVisible();
    await viewAction("Share…");
    await expect(
      dialog.getByText(
        "Everyone in this workspace, including agents, can read the name and search text.",
        { exact: false },
      ),
    ).toBeVisible();
    await expect(
      dialog.getByText("Results depend on which teams you can see.", {
        exact: false,
      }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await expect(dialog).toBeHidden();
    await titleButton(renamed).press("Enter");
    await expect(page.getByText("Shared", { exact: true })).toBeVisible();
    await capture("menu");
    await page.keyboard.press("Escape");
    await viewAction("Stop sharing");
    await dialog
      .getByRole("button", { name: "Stop sharing", exact: true })
      .click();
    await expect(dialog).toBeHidden();
    await viewAction("Remove from favorites");
    await viewAction("Add to favorites");

    const shared = await writer.api.request(createWorkspaceViewRoute, {
      body: { name: "Shared delivery", shared: true, filter: teams },
    });
    const restrictedContext = await browser.newContext({
      viewport: { width, height: 900 },
      hasTouch: width === 390,
      isMobile: width === 390,
      serviceWorkers: "block",
    });
    try {
      const restricted = await restrictedContext.newPage();
      await stopFollowingChanges(restricted);
      await openSignedIn(restricted, reader.api, `/views/${shared.id}`);
      await expect(heading(shared.name, restricted)).toBeVisible();
      await expect(taskLink(lantern, restricted)).toBeVisible();
      await expect(taskLink(inventory, restricted)).toBeVisible();
      const board = restricted.getByRole("region", {
        name: "Board",
        exact: true,
      });
      await expect(
        board
          .getByRole("region", { name: "Todo", exact: true })
          .getByRole("heading"),
      ).toHaveText("Todo2");
      await expect(taskLink(shipment, restricted)).toHaveCount(0);
      await expect(restricted.locator("body")).not.toContainText("Studio");
      await expect(restricted.locator("body")).not.toContainText(studio.id);
      await choose("Priority", ["High"], restricted);
      await expect(taskLink(lantern, restricted)).toBeVisible();
      await expect(taskLink(inventory, restricted)).toHaveCount(0);
      const saveTransition = await restricted.evaluateHandle(() => {
        const router = (window as Window & { __TSR_ROUTER__?: AnyRouter })
          .__TSR_ROUTER__;
        if (!router) throw new Error("The app router is not ready");
        const replacing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<boolean>();
        const unblock = router.history.block({
          enableBeforeUnload: false,
          blockerFn: () => {
            replacing.resolve();
            return resume.promise;
          },
        });
        let alerted = false;
        const observer = new MutationObserver((records) => {
          alerted ||= records.some(({ addedNodes }) =>
            Array.from(addedNodes).some((node) =>
              node.textContent?.includes("This view changed meanwhile."),
            ),
          );
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return {
          replacing: replacing.promise,
          release: () => {
            unblock();
            resume.resolve(false);
          },
          sawAlert: () => {
            observer.disconnect();
            return alerted;
          },
        };
      });
      const todoReads: string[] = [];
      const firstRead = Promise.withResolvers<void>();
      restricted.on("request", (request) => {
        const url = new URL(request.url());
        if (
          url.pathname === previewWorkspaceViewRoute.path &&
          request.postDataJSON()?.statusType === "unstarted"
        )
          todoReads.push("preview");
        else if (
          url.pathname === listTasksRoute.path &&
          url.searchParams.get("view") === shared.id &&
          url.searchParams.get("statusType") === "unstarted"
        )
          todoReads.push("saved");
        else return;
        firstRead.resolve();
      });
      try {
        await restricted
          .getByRole("button", { name: "Save", exact: true })
          .click();
        await saveTransition.evaluate(({ replacing }) => replacing);
        await firstRead.promise;
      } finally {
        await saveTransition.evaluate(({ release }) => release());
      }
      await expect(restricted).toHaveURL(`/views/${shared.id}`);
      await expect(taskLink(lantern, restricted)).toBeVisible();
      const alerted = await saveTransition.evaluate(({ sawAlert }) =>
        sawAlert(),
      );
      expect({ alerted, todoReads }).toEqual({
        alerted: false,
        todoReads: ["saved"],
      });
      const answer = await writer.api.request(getWorkspaceViewRoute, {
        params: { id: shared.id },
      });
      expect(
        answer.filter.find(({ field }) => field === "team")?.values,
      ).toEqual(expect.arrayContaining([harbor.id, studio.id]));

      await writer.api.request(updateWorkspaceViewRoute, {
        params: { id: shared.id },
        headers: { "if-match": `"${answer.version}"` },
        body: {
          filter: [
            { field: "team", operator: "is", values: [studio.id] },
            { field: "text", operator: "isNot", values: ["draft"] },
          ],
        },
      });
      await restricted.reload();
      const restrictedChips = restricted.getByRole("region", {
        name: "Active filters",
      });
      await expect(restrictedChips).toContainText("Team is unavailable to you");
      await expect(restrictedChips).toContainText("Text is not draft");
      await expect(restrictedChips).not.toContainText(studio.id);
      await expect(taskLink(lantern, restricted)).toHaveCount(0);
      const removeTeam = restrictedChips.getByRole("button", {
        name: "Remove Team filter",
      });
      if (width === 390) {
        await restricted
          .getByRole("button", { name: "Filter", exact: true })
          .tap();
        const menu = restricted.getByRole("menu", {
          name: "Filter",
          exact: true,
        });
        await expect(
          menu.getByRole("menuitem", { name: /^(Team|Text)$/ }),
        ).toHaveCount(0);
        await menu
          .getByRole("menuitem", { name: "Priority", exact: true })
          .tap();
        await expect(
          restricted.getByRole("menu", { name: "Priority", exact: true }),
        ).toBeVisible();
        await restricted.keyboard.press("Escape");
        const size = await removeTeam.boundingBox();
        expect(size?.width).toBeGreaterThanOrEqual(24);
        expect(size?.height).toBeGreaterThanOrEqual(24);
      }
      await removeTeam.click();
      await expect(taskLink(lantern, restricted)).toBeVisible();

      await restricted.goto(open);
      await expect(heading("Workspace view", restricted)).toBeVisible();
      await expect(
        restricted.getByText(
          "This view does not exist, or you cannot open it.",
        ),
      ).toBeVisible();
      await expect(heading(renamed, restricted)).toHaveCount(0);
      await restricted
        .getByRole("link", { name: "All teams", exact: true })
        .click();
      await expect(heading("All teams", restricted)).toBeVisible();
    } finally {
      await restrictedContext.close();
    }

    const violations = (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze()
    ).violations;
    expect(violations).toEqual([]);
    await expectNoHorizontalScroll(page);

    await viewAction("Delete view…");
    await expect(
      dialog.getByText(`Delete “${renamed}”? Its tasks stay.`),
    ).toBeVisible();
    await dialog
      .getByRole("button", { name: "Delete view", exact: true })
      .click();
    await expect(heading("All teams")).toBeVisible();
    await page.goto(open);
    await expect(heading("Workspace view")).toBeVisible();
    await expect(
      page.getByText("This view does not exist, or you cannot open it."),
    ).toBeVisible();
    await page.getByRole("link", { name: "All teams", exact: true }).click();

    await page.route(
      (url) => url.pathname === createFavoriteRoute.path,
      (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 500 })
          : route.fallback(),
    );
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await dialog
      .getByRole("textbox", { name: "Name" })
      .fill("Workspace overview");
    await dialog
      .getByRole("button", { name: "Save view", exact: true })
      .click();
    await expect(heading("Workspace overview")).toBeVisible();
    await expect(
      page.getByText("The view was saved. It could not be added to Favorites."),
    ).toBeVisible();
    await setWorkerOffline(context, true);
    await expect(
      page.getByText("Connect to use workspace views."),
    ).toBeVisible();
    await expect(taskLink(lantern)).toHaveCount(0);
    await setWorkerOffline(context, false);
  });
}

test("workspace history returns to the opened task and its scroll position", async ({
  page,
  context,
}) => {
  test.setTimeout(100_000);
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: {
      name: "Harbor",
      key: `V${uniqueSuffix().toUpperCase()}`,
      visibility: "private",
    },
  });
  const reader = await newReader(api, team);
  const { data } = await api.request(listStatusesRoute, {
    params: { key: team.key },
  });
  const done = data.find(({ type }) => type === "completed");
  if (!done) throw new Error("The team needs a Done status");
  const makeTask = (title: string) =>
    api.request(createTaskRoute, {
      body: { projectId: team.id, statusId: done.id, title },
    });
  const { task } = await makeTask("Pack the lantern");
  for (let group = 0; group < 4; group++) {
    await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        makeTask(`Collect supplies ${group * 4 + index + 1}`),
      ),
    );
  }
  await stopFollowingChanges(page);
  const taskPath = `/tasks/${task.identifier}`;
  const link = page.getByRole("link", {
    name: `${task.identifier} ${task.title}`,
    exact: true,
  });
  const taskTitle = page.getByRole("textbox", { name: "Task title" });
  const layout = page.getByRole("group", { name: "Layout" });
  const position = () =>
    page.evaluate(() => ({
      top: scrollY,
      left: document.querySelector('[aria-label="Board"]')?.scrollLeft ?? 0,
    }));
  const openTask = async (board: boolean) => {
    await link.evaluate((row) =>
      row.scrollIntoView({ block: "center", inline: "center" }),
    );
    await expect(link).toBeInViewport();
    const before = await position();
    expect(before.top).toBeGreaterThan(0);
    if (board) expect(before.left).toBeGreaterThan(0);
    await link.click();
    await expect(page).toHaveURL(taskPath);
    await expect(taskTitle).toBeVisible();
    return before;
  };
  const atPosition = async (before: Awaited<ReturnType<typeof position>>) => {
    await expect
      .poll(async () => {
        const after = await position();
        return Math.max(
          Math.abs(after.top - before.top),
          Math.abs(after.left - before.left),
        );
      })
      .toBeLessThanOrEqual(2);
  };
  const holdDone = async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) =>
        url.pathname === listTasksRoute.path &&
        url.searchParams.get("statusType") === "completed",
      async (route) => {
        const response = await fetchFromItsOwnAddress(route, context);
        waiting.resolve();
        await release.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    return { waiting: waiting.promise, release: release.resolve };
  };
  const backToTask = async (
    before: Awaited<ReturnType<typeof position>>,
    read = false,
  ) => {
    const held = read ? await holdDone() : undefined;
    try {
      await page.goBack();
      if (held) {
        await held.waiting;
        await expect(link).toHaveCount(0);
      }
    } finally {
      held?.release();
    }
    await expect(link).toBeFocused();
    await atPosition(before);
    await expect(link).toBeInViewport();
  };

  for (const width of [1280, 390]) {
    await test.step(`${width}px`, async () => {
      await page.setViewportSize({ width, height: 650 });
      await openSignedIn(page, reader.api, "/views");
      const onBoard = await openTask(true);
      await backToTask(onBoard, true);
      await page.goForward();
      await expect(page).toHaveURL(taskPath);
      await expect(taskTitle).toBeVisible();
      await backToTask(onBoard);

      await layout.getByRole("link", { name: "List", exact: true }).click();
      await expect(page).toHaveURL("/views?layout=list");
      await backToTask(await openTask(false));

      await layout.getByRole("link", { name: "Board", exact: true }).click();
      await openTask(true);
      await page.setViewportSize({ width, height: 220 });
      const held = await holdDone();
      let duringRead: Awaited<ReturnType<typeof position>>;
      try {
        await page.goBack();
        await held.waiting;
        await expect(
          page.getByRole("status").filter({ hasText: "Loading…" }),
        ).toBeVisible();
        const initial = (await position()).top;
        await page.mouse.move(width - 30, 140);
        await page.mouse.wheel(0, initial > 0 ? -40 : 40);
        await expect.poll(async () => (await position()).top).not.toBe(initial);
        duringRead = await position();
      } finally {
        held.release();
      }
      await expect(link).toBeVisible();
      await atPosition(duringRead);
      await expect(link).not.toBeFocused();

      await page.setViewportSize({ width, height: 650 });
      await openTask(true);
      if (width === 390)
        await page.getByRole("button", { name: "Open navigation" }).click();
      await page.getByRole("link", { name: "Views", exact: true }).click();
      await expect(page).toHaveURL("/views");
      await expect(link).toBeVisible();
      await atPosition({ top: 0, left: 0 });
    });
  }

  const saved = await reader.api.request(createWorkspaceViewRoute, {
    body: {
      name: "Harbor deliveries",
      filter: [{ field: "team", operator: "is", values: [team.id] }],
    },
  });
  await page.route(
    (url) =>
      url.pathname === listTasksRoute.path &&
      url.searchParams.get("view") === saved.id &&
      url.searchParams.get("statusType") === "completed",
    (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("limit", "10");
      return route.fallback({ url: url.href });
    },
  );
  const board = page.getByRole("region", { name: "Board", exact: true });
  const load = board.getByRole("button", { name: "Load more in Done" });
  await page.goto(`/views/${saved.id}`);
  await expect(load).toBeVisible();
  await expect(link).toHaveCount(0);
  await load.click();
  const later = await openTask(true);
  await page.goBack();
  await expect(load).toBeVisible();
  await expect(link).toHaveCount(0);
  const limit = await board.evaluate((element) => ({
    top: document.documentElement.scrollHeight - innerHeight,
    left: element.scrollWidth - element.clientWidth,
  }));
  expect(later.top).toBeGreaterThan(limit.top);
  await atPosition({
    top: Math.min(later.top, limit.top),
    left: Math.min(later.left, limit.left),
  });
});

test("workspace views and their copies show the priority and time in status that the view or the reader chose", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: {
      name: "Harbor",
      key: `V${uniqueSuffix().toUpperCase()}`,
      visibility: "private",
    },
  });
  const reader = await newReader(api, team);
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: team.id, title: "Check the lantern", priority: 2 },
  });
  const fields = (shown: boolean) => ({
    fieldPriority: shown,
    fieldTimeInStatus: shown,
  });
  const main = page.getByRole("main");
  const expectFields = async (shown: boolean) => {
    for (const layout of ["List", "Board"]) {
      await page.getByRole("link", { name: layout, exact: true }).click();
      await expect(
        main.getByRole("region", { name: "Board", exact: true }),
      ).toHaveCount(layout === "Board" ? 1 : 0);
      await expect(main.getByRole("link", { name: task.title })).toBeVisible();
      await expect(
        main.getByRole("button", { name: "Priority: High", exact: true }),
      ).toBeVisible({ visible: shown });
      await expect(main.getByText(/^In this status since /)).toBeVisible({
        visible: shown,
      });
    }
  };

  await openSignedIn(page, reader.api);
  for (const shared of [false, true]) {
    const view = await reader.api.request(createWorkspaceViewRoute, {
      body: {
        name: `Shared ${shared}`,
        shared: true,
        filter: [{ field: "team", operator: "is", values: [team.id] }],
        display: fields(shared),
      },
    });
    const opened = page.getByRole("heading", { name: view.name, exact: true });
    await page.goto(`/views/${view.id}`);
    await expect(opened).toBeVisible();
    await expectFields(shared);

    const chosen = fields(!shared);
    await reader.api.request(updateWorkspaceViewRoute, {
      params: { id: view.id },
      headers: { "if-match": `"${view.version}"` },
      body: { personalDisplay: chosen },
    });
    await page.goto(`/views/${view.id}`);
    await expect(opened).toBeVisible();
    await expectFields(!shared);

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Priority" }).hover();
    await page.getByRole("menuitemcheckbox", { name: "High" }).click();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Save", exact: true }),
    ).toBeVisible();
    await expectFields(!shared);

    const name = `Copy of ${view.name}`;
    await page.getByRole("button", { name: "Save as new view" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Name" }).fill(name);
    await dialog.getByRole("button", { name: "Save as new view" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await expectFields(!shared);
    const id = ViewId.parse(new URL(page.url()).pathname.split("/").at(-1));
    const copy = await reader.api.request(getWorkspaceViewRoute, {
      params: { id },
    });
    expect(copy).toMatchObject({ shared: false, display: chosen });
    expect(copy.personalDisplay).toEqual({});
  }
});

test("choices made before a workspace view opens stay", async ({ page }) => {
  test.setTimeout(90_000);
  const { api } = await workspace();
  const key = `V${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { name: "Harbor", key, visibility: "private" },
  });
  const reader = await newReader(api, team);
  for (const [title, priority] of [
    ["Check the lantern", 2],
    ["Clean the lantern", 3],
    ["Coil the rope", 2],
  ] as const)
    await api.request(createTaskRoute, {
      body: { projectId: team.id, title, priority },
    });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const statusId = statuses.find(({ type }) => type === "completed")?.id;
  await api.request(createTaskRoute, {
    body: {
      projectId: team.id,
      title: "Close the lantern",
      priority: 2,
      statusId,
    },
  });
  const view = await reader.api.request(createWorkspaceViewRoute, {
    body: {
      name: "Lantern work",
      filter: [{ field: "text", operator: "is", values: ["lantern"] }],
      display: { layout: "list", taskGrouping: "team" },
    },
  });
  const draft = JSON.stringify({
    filter: [{ field: "priority", operator: "is", values: ["2"] }],
    removeFields: [],
    version: view.version,
  });
  const main = page.getByRole("main");
  const address = () => {
    const { pathname, searchParams } = new URL(page.url());
    return { pathname, ...Object.fromEntries(searchParams) };
  };
  await openSignedIn(page, reader.api);

  for (const path of [
    listProjectsRoute.path,
    getWorkspaceViewRoute.path.replace("{id}", view.id),
  ])
    for (const [layout, group, layoutName, groupName] of [
      ["list", "team", "List", "Team"],
      ["board", "statusType", "Board", "Status type"],
    ] as const)
      await test.step(`${layoutName} and ${groupName} before ${path}`, async () => {
        const completed = "none";
        const pathname = `/views/${view.id}`;
        const chosen = { pathname, layout, group, draft, completed };
        const options = [layoutName, groupName].map((name) =>
          main.getByRole("link", { name, exact: true }),
        );
        const asked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        await page.route(
          (url) => url.pathname === path,
          async (route) => {
            if (route.request().headers()[liveOnlyHeader] === "true") {
              asked.resolve();
              await release.promise;
            }
            await route.fallback();
          },
        );
        try {
          await page.goto(
            `${pathname}?draft=${encodeURIComponent(draft)}&completed=none`,
          );
          await asked.promise;
          for (const option of options) await option.click();
          await expect.poll(address).toEqual(chosen);
          await expect(
            main.getByRole("heading", { name: "Workspace view", exact: true }),
          ).toBeVisible();
        } finally {
          release.resolve();
        }
        await expect(
          main.getByRole("heading", { name: view.name, exact: true }),
        ).toBeVisible();
        await expect(
          main.getByRole("link", { name: "Check the lantern" }),
        ).toBeVisible();
        await expect(
          main.getByRole("link", {
            name: /Clean the lantern|Coil the rope|Close the lantern/,
          }),
        ).toHaveCount(0);
        await expect(
          main.getByRole("button", { name: "Save", exact: true }),
        ).toBeVisible();
        for (const option of options)
          await expect(option).toHaveAttribute("aria-current", "page");
        await expect(
          main.getByRole("region", { name: "Board", exact: true }),
        ).toHaveCount(layout === "board" ? 1 : 0);
        await expect(
          main.getByRole("region", { name: `${key} · Harbor` }),
        ).toHaveCount(group === "team" ? 1 : 0);
        expect(address()).toEqual(chosen);
        await page.unrouteAll({ behavior: "wait" });
      });
});

test.describe("while a workspace filter is saving", () => {
  const openFilter = async (page: Page) => {
    const { api } = await workspace();
    const key = `V${uniqueSuffix().toUpperCase()}`;
    const team = await api.request(createProjectRoute, {
      body: { name: "Harbor", key, visibility: "private" },
    });
    const reader = await newReader(api, team);
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: team.id, title: "Check the lantern", priority: 2 },
    });
    const { id } = await reader.api.request(createWorkspaceViewRoute, {
      body: { name: "Harbor work" },
    });
    const view = `/views/${id}`;
    const write = updateWorkspaceViewRoute.path.replace("{id}", id);
    const save = page.getByRole("button", { name: "Save", exact: true });
    const link = page.getByRole("link", { name: task.title });
    const choose = async (name: string) => {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.getByRole("menuitem", { name: "Priority" }).hover();
      await page.getByRole("menuitemcheckbox", { name }).click();
      await page.keyboard.press("Escape");
      await expect(save).toBeVisible();
    };
    const hold = async (path: string, method: string) => {
      let status: number | undefined;
      const release = Promise.withResolvers<void>();
      await page.route(`**${path}`, async (route) => {
        if (route.request().method() !== method) return route.fallback();
        const response = await fetchFromItsOwnAddress(route, page.context());
        status = response.status();
        await release.promise;
        await route.fulfill({ response });
      });
      const held = () => expect.poll(() => status).toBe(200);
      return { held, release: release.resolve };
    };
    const saveDuring = async (act: () => Promise<void>, button = save) => {
      const { held, release } = await hold(write, "PATCH");
      try {
        await button.click();
        await held();
        await act();
        const limit = { timeout: 5_000 };
        const handled = Promise.all([
          page.waitForResponse((r) => r.request().method() === "PATCH", limit),
          page.waitForRequest(`**${listFavoritesRoute.path}?*`, limit),
        ]);
        release();
        const [answer] = await handled;
        expect(answer.status()).toBe(200);
        expect(await answer.finished()).toBeNull();
      } finally {
        release();
      }
    };
    await openSignedIn(page, reader.api, view);
    await choose("High");
    const draft = page.url();
    return {
      choose,
      draft,
      hold,
      link,
      save,
      saveDuring,
      task,
      key,
      view,
      write,
    };
  };
  let at: Awaited<ReturnType<typeof openFilter>>;
  test.beforeEach(async ({ page }) => {
    at = await openFilter(page);
  });

  test("newer layout and grouping stay", async ({ page }) => {
    await at.saveDuring(async () => {
      for (const name of ["List", "Team"]) {
        const option = page.getByRole("link", { name, exact: true });
        await option.click();
        await expect(option).toHaveAttribute("aria-current", "page");
      }
    });
    const group = page.getByRole("region", { name: `${at.key} · Harbor` });
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(page).toHaveURL(`${at.view}?layout=list&group=team`);
      await expect(group.filter({ has: at.link })).toBeVisible();
      await expect(page.getByRole("region", { name: "Board" })).toHaveCount(0);
      await expect(at.save).toBeVisible();
    }
  });

  for (const name of ["Save", "Save for me"])
    test(`${name} leaves a grouping that is chosen meanwhile unsaved`, async ({
      page,
    }) => {
      const button = page.getByRole("button", { name, exact: true });
      const grouping = (name: string) =>
        page.getByRole("link", { name, exact: true });
      const team = grouping("Team");
      await team.click();
      await at.save.click();
      await expect(page).toHaveURL(at.view);
      await grouping("Priority").click();
      const saved = `${at.view}?group=priority`;
      await expect(page).toHaveURL(saved);
      await at.saveDuring(async () => {
        await team.click();
        await expect(team).toHaveAttribute("aria-current", "page");
      }, button);

      const chosen = `${at.view}?group=team`;
      const expectUnsaved = async () => {
        await expect(page).toHaveURL(chosen);
        await expect(team).toHaveAttribute("aria-current", "page");
        await expect(
          page.getByRole("region", { name: `${at.key} · Harbor` }),
        ).toBeVisible();
        await expect(button).toBeEnabled();
      };
      await expectUnsaved();
      await page.goBack();
      await expect(page).toHaveURL(saved);
      await expect(button).toHaveCount(0);
      await page.goForward();
      await page.reload();
      await expectUnsaved();

      let writes = 0;
      await page.route(`**${at.write}`, (route) =>
        route.request().method() === "PATCH" && ++writes === 1
          ? route.fulfill({ status: 503 })
          : route.fallback(),
      );
      await button.click();
      await expect(page.getByRole("alert")).toBeVisible();
      await expectUnsaved();
      await button.click();
      await expect(button).toHaveCount(0);
      await expect(page).toHaveURL(at.view);
      await expect(team).toHaveAttribute("aria-current", "page");
    });

  test("Back to the saved entry clears its draft", async ({ page }) => {
    await at.saveDuring(async () => {
      await page.getByRole("link", { name: "List", exact: true }).click();
      await expect(page).not.toHaveURL(at.draft);
      await page.goBack();
      await expect(page).toHaveURL(at.draft);
    });
    await expect(page).toHaveURL(at.view);
  });

  test("another entry with the same address stays", async ({ page }) => {
    const entry = () => page.evaluate(() => history.state.__TSR_key);
    const first = await entry();
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page).toHaveURL(at.view);
    await at.choose("High");
    expect(await entry()).not.toBe(first);
    await at.saveDuring(async () => {
      for (const address of [at.view, at.draft]) {
        await page.goBack();
        await expect(page).toHaveURL(address);
      }
    });
    await page.getByRole("button", { name: "View options" }).click();
    await expect(page.getByRole("menuitem", { name: "Rename…" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(at.draft);
    expect(await entry()).toBe(first);
  });

  test("a newer filter stays", async ({ page }) => {
    await at.choose("Medium");
    await expect(page).not.toHaveURL(at.draft);
    const newer = page.url();
    await page.goBack();
    await expect(page).toHaveURL(at.draft);
    await at.saveDuring(async () => {
      await page.goForward();
      await expect(page).toHaveURL(newer);
    });
    await expect(page).toHaveURL(newer);
    await expect(at.save).toBeEnabled();
  });

  test("a task that is loading still opens", async ({ page }) => {
    const path = `/api/v1/tasks/${at.task.identifier}?*`;
    const { held, release } = await at.hold(path, "GET");
    try {
      await at.saveDuring(async () => {
        await at.link.click();
        await held();
      });
    } finally {
      release();
    }
    await expect(
      page.getByRole("textbox", { name: "Task title" }),
    ).toBeVisible();
  });
});
