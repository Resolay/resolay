import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  createLabelRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  listLabelsRoute,
  listStatusesRoute,
  listTasksRoute,
  previewWorkspaceViewRoute,
  removeProjectMemberRoute,
  type Status,
  type StatusType,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { liveOnlyHeader, savedAnswerHeader } from "../src/offline.ts";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, test } from "./test.ts";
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
