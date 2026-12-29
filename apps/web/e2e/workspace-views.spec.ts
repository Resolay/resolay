import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import {
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  listStatusesRoute,
  listTasksRoute,
  removeProjectMemberRoute,
  type Status,
  type StatusType,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { liveOnlyHeader, savedAnswerHeader } from "../src/offline.ts";
import { moveFocusTo } from "./acceptance/keyboard.ts";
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
    await page.keyboard.press("Enter");
    await expect(taskLink(oldest)).toBeFocused();
    await expect(done.getByRole("heading")).toHaveText(
      `Done${alreadyDone.length + 51}`,
    );
    expect(continuations).toContain("completed");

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
