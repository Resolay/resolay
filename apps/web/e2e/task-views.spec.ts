import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  listStatusesRoute,
  listTasksRoute,
  listViewPreferencesRoute,
  type Priority,
  type Project,
  setProjectMemberRoute,
  type Task,
  updateProjectRoute,
  updateTaskRoute,
  type ViewType,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { contrast } from "../src/color-contrast.ts";
import { reflowFaults } from "./acceptance/zoom.ts";
import { goOfflineDuringActorRead } from "./actor-pages.ts";
import {
  changeCheckAnswered,
  returnToWindow,
  stopFollowingChanges,
  watchReads,
} from "./api.ts";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, type Reader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import {
  installApiSession,
  openSignedIn,
  openWithoutChanges,
} from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

function suffix() {
  return uniqueSuffix();
}

async function newProject(api: Client, name: string): Promise<Project> {
  const key = `V${suffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}` },
  });
}

async function join(api: Client, project: Project, reader: Reader) {
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: reader.user.id },
    body: { role: "member" },
  });
}

async function statusesOf(api: Client, project: Project) {
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  return (name: string) => {
    const status = data.find((each) => each.name === name);
    if (status === undefined) throw new Error(`No status ${name}`);
    return status.id;
  };
}

async function newTask(
  api: Client,
  project: Project,
  title: string,
  body: {
    priority?: Priority;
    statusId?: string;
    assigneeId?: string;
    delegateId?: string;
    blockedBy?: string[];
  } = {},
): Promise<Task> {
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, ...body } as never,
  });
  return task;
}

async function personalOptions(
  reader: Reader,
  viewType: ViewType,
  project?: Project,
) {
  const { data } = await reader.api.request(listViewPreferencesRoute, {
    query: { viewType, ...(project ? { project: project.key } : {}) },
  });
  return data.find((record) => record.type === "user")?.preferences ?? null;
}

async function sharedOptions(reader: Reader, project: Project) {
  const { data } = await reader.api.request(listViewPreferencesRoute, {
    query: { viewType: "allTasks", project: project.key },
  });
  return data.find((record) => record.type === "workspace")?.preferences;
}

async function openDisplay(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Display options" }).click();
  const menu = page.getByRole("menu", { name: "Display options" });
  await expect(menu).toBeVisible();
  return menu;
}

function option(menu: Locator, group: string, name: string): Locator {
  return menu
    .getByRole("group", { name: group })
    .getByRole(
      group === "Display properties" ? "menuitemcheckbox" : "menuitemradio",
      {
        name,
        exact: true,
      },
    );
}

function main(page: Page) {
  return page.getByRole("main");
}

function rows(scope: Locator) {
  return scope.locator("[data-row]");
}

function taskItem(page: Page, task: Task): Locator {
  return main(page)
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task.identifier }) });
}

function board(page: Page) {
  return page.getByRole("region", { name: "Board" });
}

test("crowded rows fit their details and ordinary rows keep room for the title", async ({
  page,
}, testInfo) => {
  const { api } = await workspace();
  const project = await newProject(api, "Maintenance");
  const holder = "Alexandra Montgomery of the North Workshop";
  const reader = await newReader(api, project, holder);
  const assignee = await newReader(api, project, "Morgan Vale");
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Workshop", leadTeamId: project.id },
  });
  const blocker = await newTask(api, project, "Approve the parts order");
  const status = await statusesOf(api, project);
  const labels = [];
  for (const name of [
    "W".repeat(50),
    "Workshop",
    "Design",
    "Review",
    "Materials",
  ]) {
    labels.push(
      await api.request(createLabelRoute, {
        body: { projectId: project.id, name, color: "#3445a6" },
      }),
    );
  }
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      outcomeId: outcome.id,
      title: "Maintenance schedule for the north workshop",
      assigneeId: assignee.user.id,
      delegateId: reader.user.id,
      priority: 1,
      statusId: status("In Progress"),
      dueOn: "2030-12-31",
      blockedBy: [blocker.id],
      labelIds: labels.map(({ id }) => id),
      pullRequests: [1, 2, 3].map((number) => ({
        url: `https://github.com/example/workshop/pull/${number}`,
      })),
    },
  });
  const { task: ordinary } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      outcomeId: outcome.id,
      title: "Order the bench fixtures",
      assigneeId: assignee.user.id,
      delegateId: reader.user.id,
      statusId: status("In Progress"),
      dueOn: "2026-12-30",
      labelIds: labels.slice(1, 3).map(({ id }) => id),
    },
  });
  await page.clock.setFixedTime(new Date("2026-12-26T12:00:00Z"));
  await openSignedIn(page, reader.api);
  const results = [];
  const ordinaryWidths = [768, 1024, 1280];
  const holderName = "Delegated to you";
  for (const [view, path] of [
    ["Project", `/project/${outcome.id}`],
    ["My tasks", "/my-tasks/assigned"],
    ["Team", `/teams/${project.key}`],
  ] as const) {
    await page.goto(path);
    for (const [kind, shown, widths, label] of [
      [
        "Crowded",
        task,
        view === "Team" ? [] : [375, 390, 768, 800, 1023, 1024, 1280],
        "W".repeat(50),
      ],
      ["Ordinary", ordinary, ordinaryWidths, "Workshop"],
    ] as const) {
      if (!widths.length) continue;
      const item = taskItem(page, shown);
      await expect(item.getByRole("link")).toHaveAccessibleDescription(
        /Workshop/,
      );
      if (kind === "Crowded")
        await expect(item.getByTitle("Blocked", { exact: true })).toBeVisible();
      const parts = {
        title: item.getByText(shown.title, { exact: true }),
        holder: item.getByText(holderName, { exact: true }),
        labels: item.getByTitle(label, { exact: true }).locator("xpath=../.."),
        date: item.locator("time").locator(".."),
        pulls: item.getByText(/pull requests/).locator(".."),
        blocked: item.getByTitle("Blocked", { exact: true }),
        status: item.getByText("In Progress", { exact: true }),
        priority: item.getByRole("button", { name: /^Priority:/ }),
        identifier: item.getByText(shown.identifier, { exact: true }),
        statusPicker: item.getByRole("button", { name: /^Status:/ }),
      };
      for (const viewport of widths) {
        await resizeApp(page, { width: viewport, height: 844 });
        const entries = Object.entries(parts);
        const handles = await Promise.all(
          entries.map(([, part]) => part.elementHandles()),
        );
        const { list, overflow, widths } = await item
          .locator("..")
          .evaluate((node, groups) => {
            const list = node.getBoundingClientRect();
            const boxes = groups.map((elements) => {
              if (elements.length > 1)
                throw new Error("Expected a single row detail");
              const part = elements[0];
              if (!part) return null;
              if (!(part instanceof Element))
                throw new Error("Expected an element");
              return part.getBoundingClientRect();
            });
            return {
              list: list.width,
              overflow: Math.max(
                0,
                ...boxes.map((box) => (box?.right ?? list.right) - list.right),
              ),
              widths: boxes.map((box) => box?.width ?? 0),
            };
          }, handles);
        await Promise.all(handles.flat().map((handle) => handle.dispose()));
        const partWidths = Object.fromEntries(
          entries.map(([name], index) => [name, widths[index]]),
        ) as Record<keyof typeof parts, number>;
        results.push({
          view,
          kind,
          viewport,
          overflow,
          list,
          ...partWidths,
        });
        await expectNoHorizontalScroll(page);
        if (view === "Team" && viewport === 1280) {
          for (const name of ["Workshop", "Design"])
            await expect
              .soft(item.getByTitle(name, { exact: true }))
              .toHaveCSS("font-size", "12px");
        }
      }
    }
  }
  await testInfo.attach("task row widths", {
    body: JSON.stringify(results),
    contentType: "application/json",
  });
  for (const result of results) {
    const { view, kind, viewport, overflow } = result;
    const at = `${kind} ${view} at ${viewport} px`;
    expect.soft(overflow, `${at} overflow`).toBe(0);
    expect.soft(result.holder, `${at} holder width`).toBeGreaterThan(0);
    if (kind === "Ordinary" && viewport !== 1280)
      expect
        .soft(result.title, `${at} title width`)
        .toBeGreaterThanOrEqual(100);
    else expect.soft(result.title, `${at} title width`).toBeGreaterThan(0);
  }
});

test.describe("labels arriving after tasks", () => {
  test.use({ serviceWorkers: "block" });

  test("a label lookup does not move the task below a labeled card", async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Studio");
    const reader = await newReader(api, project);
    const label = await api.request(createLabelRoute, {
      body: { projectId: project.id, name: "Sound", color: "#3445a6" },
    });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: "Tune the stage piano",
        priority: 1,
        labelIds: [label.id],
      },
    });
    const next = await newTask(api, project, "Inspect the stage steps");
    await openSignedIn(page, reader.api);
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname === "/api/v1/labels",
      async (route) => {
        held.resolve();
        await release.promise;
        await route.fallback();
      },
    );
    await page.goto(`/teams/${project.key}?view=board`);
    const item = taskItem(page, task);
    const following = taskItem(page, next);
    try {
      await held.promise;
      await expect(item).toBeVisible();
      await expect(following).toBeVisible();
      const [first, before] = await boxesOf(item, following);
      expect(first.y).toBeLessThan(before.y);
      release.resolve();
      await expect(item.getByTitle("Sound", { exact: true })).toBeVisible();
      expect(await following.boundingBox()).toEqual(before);
    } finally {
      release.resolve();
    }
  });
});

test("labels fit a narrow task row and board card and can be hidden across reloads", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Studio");
  const reader = await newReader(api, project);
  const long = "W".repeat(50);
  const labels = [];
  for (const name of [
    long,
    ...Array.from({ length: 9 }, (_, index) => `Label ${index + 1}`),
  ]) {
    labels.push(
      await api.request(createLabelRoute, {
        body: { projectId: project.id, name, color: "#3445a6" },
      }),
    );
  }
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Tune the stage piano",
      labelIds: labels.map(({ id }) => id).reverse(),
    },
  });
  const { task: simple } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Inspect the stage steps",
      labelIds: labels.slice(1, 2).map(({ id }) => id),
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  const item = taskItem(page, task);
  const first = item.getByTitle(long, { exact: true });
  await expect(first).toBeVisible();
  await expect(first).toHaveAttribute("title", long);
  await expect(first).toHaveCSS("text-overflow", "ellipsis");
  await expect(item.getByText("+9", { exact: true })).toBeVisible();
  const link = item.getByRole("link", { name: task.identifier });
  await expect(link).toHaveAccessibleDescription(
    new RegExp(`${long}.*Label 9`),
  );
  const title = item.getByText(task.title, { exact: true });
  expect((await title.boundingBox())?.width).toBeGreaterThan(100);
  await expectNoHorizontalScroll(page);
  await expect(
    taskItem(page, simple).getByTitle("Label 1", { exact: true }),
  ).toHaveCSS("font-size", "12px");
  const height = (await item.boundingBox())?.height;

  const field = option(await openDisplay(page), "Display properties", "Labels");
  await expect(field).toHaveAttribute("aria-checked", "true");
  await field.click();
  await expect(first).toHaveCount(0);
  expect((await item.boundingBox())?.height).toBe(height);
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toMatchObject({ fieldLabels: false });
  await page.reload();
  await expect(item).toBeVisible();
  await expect(first).toHaveCount(0);

  await page.goto(`/teams/${project.key}?view=board`);
  await option(await openDisplay(page), "Display properties", "Labels").click();
  await page.keyboard.press("Escape");
  await expect(board(page)).toBeVisible();
  await expect(first).toBeVisible();
  await expect(item.getByText("+8", { exact: true })).toBeVisible();
  await expect(first).toHaveCSS("border-left-color", "rgb(52, 69, 166)");
  await expectNoHorizontalScroll(page);
});

test("label choices survive reload and a new project visit keeps the saved choice", async ({
  page,
}) => {
  const { api } = await workspace();
  const studio = await newProject(api, "Studio");
  const shop = await newProject(api, "Shop");
  const reader = await newReader(api, studio);
  await join(api, shop, reader);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Open the workshop",
      leadTeamId: studio.id,
      teamIds: [shop.id],
    },
  });
  for (const [team, name] of [
    [studio, "Sound"],
    [shop, "Wood"],
  ] as const) {
    const label = await api.request(createLabelRoute, {
      body: { projectId: team.id, name, color: "#3445a6" },
    });
    await api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        outcomeId: outcome.id,
        assigneeId: reader.user.id,
        title: `Order ${name.toLowerCase()} supplies`,
        labelIds: [label.id],
      },
    });
  }
  await installApiSession(page, reader.api);
  for (const path of ["/my-tasks/assigned", `/project/${outcome.id}`]) {
    await page.goto(path);
    for (const name of ["Sound", "Wood"])
      await expect(main(page).getByTitle(name, { exact: true })).toBeVisible();
    const field = option(
      await openDisplay(page),
      "Display properties",
      "Labels",
    );
    await expect(field).toHaveAttribute("aria-checked", "true");
    await field.click();
    const viewType = path.startsWith("/my-tasks") ? "myTasks" : "outcomeTasks";
    await expect(main(page).getByTitle("Wood", { exact: true })).toHaveCount(0);
    await expect
      .poll(() => personalOptions(reader, viewType))
      .toMatchObject({ fieldLabels: false });
    await page.reload();
    await expect(
      main(page).getByText("Order wood supplies", { exact: true }),
    ).toBeVisible();
    await expect(main(page).getByTitle("Wood", { exact: true })).toHaveCount(0);
    await expect(
      option(await openDisplay(page), "Display properties", "Labels"),
    ).toHaveAttribute("aria-checked", "false");
    if (viewType === "outcomeTasks") {
      const fresh = await page.context().newPage();
      await fresh.goto(path);
      await expect(
        main(fresh).getByText("Order wood supplies", { exact: true }),
      ).toBeVisible();
      await expect(main(fresh).getByTitle("Wood", { exact: true })).toHaveCount(
        0,
      );
      await fresh.close();
    }
  }
});

async function identifiersOf(scope: Locator): Promise<string[]> {
  return (
    await rows(scope).evaluateAll((links) =>
      links.map((link) => link.getAttribute("href") ?? ""),
    )
  ).map((href) => href.replace("/tasks/", ""));
}

async function expectHolderBelowTitle(page: Page, task: Task, holder: string) {
  const item = taskItem(page, task);
  const titleText = item.getByText(task.title, { exact: true });
  const holderText = item.getByText(holder, { exact: true });
  await expect(async () => {
    const pieces = await titleText.or(holderText).evaluateAll((elements) =>
      elements.map((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const { left, top, bottom } = text.getBoundingClientRect();
        return { left, top, bottom, label: element.textContent };
      }),
    );
    const title = pieces.find((part) => part.label === task.title);
    const holderBox = pieces.find((part) => part.label === holder);
    expect(pieces).toHaveLength(2);
    if (!title || !holderBox)
      throw new Error("The task has a title and holder");
    expect(holderBox.top).toBeGreaterThanOrEqual(title.bottom);
    expect(Math.abs(holderBox.left - title.left)).toBeLessThanOrEqual(1);
  }).toPass();
}

test("at 390 and 720 pixels holder names and roles start directly below their task titles even on blocked rows", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Orchard");
  const reader = await newReader(api, project);
  const tag = suffix();
  const short = await joinByInvite(api, {
    displayName: "Bo",
    handle: `orchard-${tag}`,
    email: `orchard-${tag}@example.test`,
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: short.id },
    body: { role: "member" },
  });
  const first = await newTask(api, project, "Thin the apple trees", {
    assigneeId: short.id,
  });
  const second = await newTask(api, project, "Check the pears", {
    assigneeId: reader.user.id,
  });
  const third = await newTask(api, project, "Water the seedlings");
  const fourth = await newTask(api, project, "Stake the new trees", {
    assigneeId: short.id,
    delegateId: reader.user.id,
    blockedBy: [third.identifier],
  });
  await openSignedIn(page, reader.api);
  const blocked = taskItem(page, fourth).getByText("Blocked", { exact: true });
  for (const width of [390, 720]) {
    await test.step(`at ${width} pixels`, async () => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/projects/${project.key}`);
      await expect(rows(main(page))).toHaveCount(4);
      await expect(blocked).toBeVisible();
      await expectHolderBelowTitle(page, first, short.displayName);
      await expectHolderBelowTitle(page, second, reader.user.displayName);
      await expectHolderBelowTitle(page, third, "Unassigned");
      await expectHolderBelowTitle(page, fourth, "Delegated to you");

      await page.goto("/my-tasks/assigned");
      await expect(rows(main(page))).toHaveCount(2);
      await expect(blocked).toBeVisible();
      await expect(taskItem(page, second)).not.toContainText("Delegated");
      await expectHolderBelowTitle(page, fourth, "Delegated to you");
    });
  }
});

function boardCue(region: Locator, edge: "start" | "end") {
  return region.locator("..").locator(`[data-board-cue="${edge}"]`);
}

async function expectBoardCues(
  region: Locator,
  overflow: "" | "start" | "end" | "start end",
) {
  await expect(region).toHaveAttribute("data-overflow", overflow);
  for (const edge of ["start", "end"] as const) {
    const cue = boardCue(region, edge);
    if (overflow.includes(edge)) {
      await expect(cue).toBeVisible();
      await expect(cue).toBeInViewport();
      await expect
        .poll(async () => {
          const box = await cue.boundingBox();
          return box !== null && box.width > 0 && box.height > 0;
        })
        .toBe(true);
      await expect(cue).toHaveCSS("pointer-events", "none");
      await expect(cue).toHaveCSS("box-shadow", /inset/);
    } else {
      await expect(cue).toHaveCount(0);
    }
  }
}

test("a tall board shows an overflow cue in the viewport at each edge with hidden lanes and clears the cues when the lanes fit", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Workshop");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  for (let number = 1; number <= 14; number += 1) {
    await newTask(api, project, `Check tool ${number}`, {
      statusId: status("Todo"),
    });
  }
  await openSignedIn(page, reader.api);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${project.key}?view=board`);
  const region = board(page);
  await expect
    .poll(() =>
      region
        .getByRole("region", { name: "Todo", exact: true })
        .evaluate((lane) => lane.clientHeight - window.innerHeight),
    )
    .toBeGreaterThan(0);
  await expectBoardCues(region, "end");
  await region.evaluate((element) => {
    element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2;
  });
  await expectBoardCues(region, "start end");
  await expect
    .poll(async () => {
      const faults = await page.evaluate(reflowFaults);
      return faults["sideways overflow stays inside a region that scrolls"];
    })
    .toEqual([]);
  await region.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  await expectBoardCues(region, "start");

  await resizeApp(page, { width: 1920, height: 844 });
  await expectBoardCues(region, "");
  await resizeApp(page, { width: 390, height: 844 });
  await expectBoardCues(region, "end");

  await region.evaluate((element) => {
    window.scrollBy(0, element.getBoundingClientRect().top + 100);
  });
  await expect
    .poll(() =>
      region.evaluate((element) => element.getBoundingClientRect().top),
    )
    .toBeLessThan(0);
  await expectBoardCues(region, "end");
  await expect
    .poll(() =>
      boardCue(region, "end").evaluate((cue) =>
        Math.abs(cue.getBoundingClientRect().top),
      ),
    )
    .toBeLessThanOrEqual(1);
});

test("board card borders reach 3:1 against their lane in light and dark themes", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Glasshouse");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, "Open the roof vent");
  await openSignedIn(page, reader.api, `/projects/${project.key}?view=board`);
  const card = taskItem(page, task);
  await expect(card).toBeVisible();

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const colors = await card.evaluate((element) => {
      const surface = document.createElement("canvas");
      surface.width = 1;
      surface.height = 1;
      const context = surface.getContext("2d");
      if (context === null) throw new Error("No canvas context");
      const layers = [];
      for (let lane = element.parentElement; lane; lane = lane.parentElement) {
        layers.unshift(getComputedStyle(lane).backgroundColor);
      }
      for (const color of layers) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const hexColor = () =>
        `#${Array.from(
          context.getImageData(0, 0, 1, 1).data.slice(0, 3),
          (channel) => channel.toString(16).padStart(2, "0"),
        ).join("")}`;
      const lane = hexColor();
      const border = getComputedStyle(element);
      if (border.borderTopStyle === "none" || border.borderTopWidth === "0px") {
        throw new Error("The board card has no visible border");
      }
      context.fillStyle = border.borderTopColor;
      context.fillRect(0, 0, 1, 1);
      return [
        ["--lane", lane],
        ["--card-border", hexColor()],
      ] as const;
    });
    expect(
      contrast(new Map(colors), "--card-border", "--lane"),
      colorScheme,
    ).toBeGreaterThanOrEqual(3);
  }
});

test("the Display menu switches layout, grouping, ordering and the priority and assignee properties; the list leaves out empty groups and the board keeps every status; the options come back after a reload and in another browser", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const weed = await newTask(api, project, `Weed the beds ${suffix()}`, {
    priority: 3,
    statusId: status("Todo"),
    assigneeId: reader.user.id,
  });
  const prune = await newTask(api, project, `Prune the roses ${suffix()}`, {
    priority: 1,
    statusId: status("Todo"),
  });
  const seeds = await newTask(api, project, `Order the seeds ${suffix()}`, {
    statusId: status("In Progress"),
  });
  await openSignedIn(page, reader.api, `/projects/${project.key}`);

  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }),
  ).toBeVisible();
  await expect(main(page).locator("h2")).toHaveText([
    /^Todo\s*2$/,
    /^In Progress\s*1$/,
  ]);
  expect(
    await identifiersOf(page.getByRole("region", { name: "Todo" })),
  ).toEqual([prune.identifier, weed.identifier]);
  await expect(taskItem(page, weed)).toContainText(reader.user.displayName);
  await expect(taskItem(page, prune)).toContainText("Unassigned");
  await expect(
    taskItem(page, prune).getByRole("button", { name: "Priority: Urgent" }),
  ).toBeVisible();

  let menu = await openDisplay(page);
  await expect(option(menu, "Layout", "List")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await option(menu, "Grouping", "Priority").click();
  await expect(main(page).locator("h2")).toHaveText([
    /^Urgent\s*1$/,
    /^Medium\s*1$/,
    /^No priority\s*1$/,
  ]);
  await expect(
    taskItem(page, seeds).getByText("In Progress", { exact: true }),
  ).toBeVisible();

  await option(menu, "Grouping", "No grouping").click();
  await expect(main(page).locator("h2")).toHaveCount(0);
  await option(menu, "Ordering", "Newest created").click();
  await expect
    .poll(() => identifiersOf(main(page)))
    .toEqual([seeds.identifier, prune.identifier, weed.identifier]);

  await option(menu, "Display properties", "Priority").click();
  await expect(
    main(page).getByRole("button", { name: /^Priority:/ }),
  ).toHaveCount(0);
  await option(menu, "Display properties", "Assignee").click();
  await expect(main(page).getByText(reader.user.displayName)).toHaveCount(0);

  await option(menu, "Layout", "Board").click();
  await expect(board(page)).toBeVisible();
  for (const name of ["Backlog", "Todo", "In Progress", "Done", "Canceled"]) {
    await expect(
      board(page).getByRole("region", { name, exact: true }),
    ).toBeVisible();
  }
  await expect(option(menu, "Grouping", "Status")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(option(menu, "Grouping", "No grouping")).toHaveCount(0);
  await option(menu, "Layout", "List").click();
  await expect(board(page)).toHaveCount(0);
  await expect(main(page).locator("h2")).toHaveCount(0);
  await page.keyboard.press("Escape");

  const saved = {
    layout: "list",
    showTimeline: false,
    taskGrouping: "none",
    viewOrdering: "dateCreated",
    orderByTimeInStatus: false,
    orderByRecentlyFinished: false,
    orderManually: false,
    fieldPriority: false,
    fieldAssignee: false,
  };
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual(saved);

  await page.reload();
  await expect
    .poll(() => identifiersOf(main(page)))
    .toEqual([seeds.identifier, prune.identifier, weed.identifier]);
  await expect(main(page).locator("h2")).toHaveCount(0);
  await expect(
    main(page).getByRole("button", { name: /^Priority:/ }),
  ).toHaveCount(0);

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  await openSignedIn(other, reader.api, `/projects/${project.key}`);
  await expect
    .poll(() => identifiersOf(main(other)))
    .toEqual([seeds.identifier, prune.identifier, weed.identifier]);
  await expect(main(other).locator("h2")).toHaveCount(0);
  menu = await openDisplay(other);
  await expect(option(menu, "Ordering", "Newest created")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await elsewhere.close();
});

test("Show empty groups is off for the list and on for the board, each layout keeps its own choice after a reload and in another browser, and it works with the keyboard at 320 pixels", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Cellar");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const shelf = await newTask(api, project, `Clean the shelf ${suffix()}`, {
    statusId: status("Todo"),
  });
  const crate = await newTask(api, project, `Move the crate ${suffix()}`, {
    statusId: status("Done"),
  });
  const filled = [/^Todo\s*1$/, /^Done\s*1$/];
  const everyStatus = [
    /^Backlog\s*0$/,
    /^Todo\s*1$/,
    /^In Progress\s*0$/,
    /^Done\s*1$/,
    /^Canceled\s*0$/,
  ];
  await openSignedIn(page, reader.api);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(`/projects/${project.key}`);
  const headings = main(page).locator("h2");
  await expect(headings).toHaveText(filled);

  await page.getByRole("button", { name: "Display options" }).focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Display options" });
  const showEmpty = menu.getByRole("menuitemcheckbox", {
    name: "Show empty groups",
  });
  await expect(showEmpty).toHaveAttribute("aria-checked", "false");
  await page.keyboard.press("End");
  await expect(
    menu.getByRole("menuitem", { name: "Set as default" }),
  ).toBeFocused();
  for (const name of [
    "Last hand-off",
    "Sub-tasks",
    "Parent",
    "Time with holder",
    "Time in status",
    "Labels",
    "Assignee",
    "Priority",
    "Show empty groups",
  ]) {
    await page.keyboard.press("ArrowUp");
    await expect(
      menu.getByRole("menuitemcheckbox", { name, exact: true }),
    ).toBeFocused();
  }
  await expect(showEmpty).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Space");
  await expect(showEmpty).toHaveAttribute("aria-checked", "true");
  await expect(headings).toHaveText(everyStatus);
  await expect(
    main(page)
      .getByRole("region", { name: "Backlog", exact: true })
      .getByRole("list"),
  ).toHaveCount(0);
  const faults = await page.evaluate(reflowFaults);
  expect(
    faults["sideways overflow stays inside a region that scrolls"],
  ).toEqual([]);

  await option(menu, "Grouping", "No grouping").click();
  await expect(showEmpty).toHaveCount(0);
  await option(menu, "Grouping", "Status").click();
  await option(menu, "Layout", "Board").click();
  await expect(showEmpty).toHaveAttribute("aria-checked", "true");
  await expect(headings).toHaveText(everyStatus);
  await showEmpty.click();
  await expect(showEmpty).toHaveAttribute("aria-checked", "false");
  await expect(headings).toHaveText(filled);
  await option(menu, "Layout", "List").click();
  await expect(headings).toHaveText(everyStatus);
  await page.keyboard.press("Escape");
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual({
      taskGrouping: "status",
      showEmptyGroupsList: true,
      showEmptyGroupsBoard: false,
    });

  await page.keyboard.press("j");
  await expect(
    page.getByRole("link", { name: shelf.identifier }),
  ).toBeFocused();
  await page.keyboard.press("j");
  await expect(
    page.getByRole("link", { name: crate.identifier }),
  ).toBeFocused();

  await page.reload();
  await expect(headings).toHaveText(everyStatus);
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  await openSignedIn(other, reader.api, `/projects/${project.key}`);
  await expect(main(other).locator("h2")).toHaveText(everyStatus);
  await other.goto(`/projects/${project.key}?view=board`);
  await expect(board(other).locator("h2")).toHaveText(filled);
  await elsewhere.close();
});

test("a board without empty groups drops a column when its last task leaves, keeps the focus on the task, and shows the empty message without tasks", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Harbor");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  await reader.api.request(createViewPreferencesRoute, {
    body: {
      type: "user",
      viewType: "allTasks",
      project: project.key,
      preferences: { layout: "board", showEmptyGroupsBoard: false },
    },
  });
  await openSignedIn(page, reader.api, `/projects/${project.key}`);
  await expect(page.getByText("No tasks yet")).toBeVisible();
  await expect(board(page)).toHaveCount(0);

  const rope = await newTask(api, project, `Coil the rope ${suffix()}`, {
    statusId: status("Todo"),
  });
  const anchor = await newTask(api, project, `Paint the anchor ${suffix()}`, {
    statusId: status("In Progress"),
  });
  await page.reload();
  const headings = board(page).locator("h2");
  await expect(headings).toHaveText([/^Todo\s*1$/, /^In Progress\s*1$/]);
  await taskItem(page, rope)
    .getByRole("button", { name: /^Status:/ })
    .focus();
  await page.keyboard.press("Enter");
  const statusMenu = page.getByRole("menu", { name: "Status" });
  await expect(statusMenu).toBeVisible();
  await page.keyboard.type("In");
  await expect(
    statusMenu.getByRole("menuitem", { name: "In Progress" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(headings).toHaveText([/^In Progress\s*2$/]);
  await expect(page.getByRole("link", { name: rope.identifier })).toBeFocused();
  const [upper, lower] = await identifiersOf(board(page));
  expect([upper, lower].sort()).toEqual(
    [rope.identifier, anchor.identifier].sort(),
  );
  await page.keyboard.press(upper === rope.identifier ? "j" : "k");
  await expect(
    page.getByRole("link", { name: anchor.identifier }),
  ).toBeFocused();
});

test("Set as default gives another member without options of their own the same view, and Reset to default drops a person's own options for the shared default", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Kitchen");
  const first = await newReader(api, project);
  const second = await newReader(api, project);
  const task = await newTask(api, project, `Descale the kettle ${suffix()}`, {
    priority: 2,
  });
  await openSignedIn(page, first.api, `/projects/${project.key}`);
  const menu = await openDisplay(page);
  await option(menu, "Layout", "Board").click();
  await option(menu, "Grouping", "Priority").click();
  await menu.getByRole("menuitem", { name: "Set as default" }).click();
  await expect
    .poll(() => sharedOptions(second, project))
    .toEqual({
      layout: "board",
      taskGrouping: "priority",
      viewOrdering: "priority",
      fieldPriority: true,
      fieldAssignee: true,
      fieldLabels: true,
      fieldParent: true,
      fieldSubTasks: true,
      fieldLastHandoff: false,
      showEmptyGroupsList: false,
      showEmptyGroupsBoard: true,
      fieldTimeInStatus: true,
      fieldTimeWithHolder: true,
      orderByTimeInStatus: false,
      orderByRecentlyFinished: false,
      orderManually: false,
      showTimeline: false,
    });

  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  await openSignedIn(other, second.api, `/projects/${project.key}`);
  await expect(board(other)).toBeVisible();
  await expect(board(other).getByRole("heading", { level: 2 })).toHaveText([
    /^Urgent\s*0$/,
    /^High\s*1$/,
    /^Medium\s*0$/,
    /^Low\s*0$/,
    /^No priority\s*0$/,
  ]);
  await expect(
    board(other)
      .getByRole("region", { name: "High" })
      .getByRole("link", { name: task.identifier }),
  ).toBeVisible();

  const theirs = await openDisplay(other);
  await option(theirs, "Layout", "List").click();
  await expect(board(other)).toHaveCount(0);
  await expect
    .poll(() => personalOptions(second, "allTasks", project))
    .toEqual({ layout: "list", showTimeline: false });
  await theirs.getByRole("menuitem", { name: "Reset to default" }).click();
  await expect(board(other)).toBeVisible();
  await expect
    .poll(() => personalOptions(second, "allTasks", project))
    .toBeNull();
  await other.reload();
  await expect(board(other)).toBeVisible();
  await elsewhere.close();
});

function teamTab(page: Page, name: string): Locator {
  return page
    .getByRole("group", { name: "Team views" })
    .getByRole("link", { name, exact: true });
}

function layoutButton(page: Page, name: "List" | "Board"): Locator {
  return page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name, exact: true });
}

for (const width of [1280, 390]) {
  test(`at ${width} pixels Active and Backlog show only the tasks and statuses of their view, and each view keeps its own Display options and shared default after a reload and in another browser`, async ({
    page,
    browser,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Foundry");
    const reader = await newReader(api, project);
    const second = await newReader(api, project);
    const status = await statusesOf(api, project);
    const [idea, mold, pour] = [
      await newTask(api, project, `Sketch a bell ${suffix()}`),
      await newTask(api, project, `Build the mold ${suffix()}`, {
        statusId: status("Todo"),
      }),
      await newTask(api, project, `Pour the metal ${suffix()}`, {
        statusId: status("In Progress"),
      }),
    ];
    await newTask(api, project, `Buy sand ${suffix()}`, {
      statusId: status("Done"),
    });
    await page.setViewportSize({ width, height: 844 });
    await openSignedIn(page, reader.api, `/teams/${project.key}`);
    const header = page
      .getByRole("heading", { name: project.name, level: 1 })
      .locator("..");
    await expect(rows(main(page))).toHaveCount(4);
    await expect(teamTab(page, "All")).toHaveAttribute("aria-current", "page");
    const tops = (
      await boxesOf(
        teamTab(page, "All"),
        teamTab(page, "Active"),
        teamTab(page, "Backlog"),
      )
    ).map((box) => box.y);
    expect(new Set(tops).size).toBe(1);

    await teamTab(page, "Active").click();
    await expect(page).toHaveURL(`/teams/${project.key}/active`);
    await expect(teamTab(page, "Active")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(header).toHaveText(`${project.key}${project.name}2`);
    await expect(teamTab(page, "All")).not.toHaveAttribute("aria-current");
    expect(await identifiersOf(main(page))).toEqual([
      mold.identifier,
      pour.identifier,
    ]);
    await layoutButton(page, "Board").click();
    await expect(board(page).locator("h2")).toHaveText([
      /^Todo\s*1$/,
      /^In Progress\s*1$/,
    ]);
    const menu = await openDisplay(page);
    await menu.getByRole("menuitem", { name: "Set as default" }).click();
    await expect(menu).toHaveCount(0);
    await expect
      .poll(() => personalOptions(reader, "activeTasks", project))
      .toEqual(
        width === 1280 ? { layout: "board", showTimeline: false } : null,
      );
    const faults = await page.evaluate(reflowFaults);
    expect(
      faults["sideways overflow stays inside a region that scrolls"],
    ).toEqual([]);

    await teamTab(page, "Backlog").click();
    await expect(page).toHaveURL(`/teams/${project.key}/backlog`);
    await expect
      .poll(() => identifiersOf(main(page)))
      .toEqual([idea.identifier]);
    await expect(board(page)).toHaveCount(0);
    await expect(layoutButton(page, "List")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await teamTab(page, "All").click();
    await expect(rows(main(page))).toHaveCount(4);
    await expect(board(page)).toHaveCount(0);

    await page.goto(`/teams/${project.key}/active`);
    await page.reload();
    await expect(board(page).locator("h2")).toHaveCount(width === 1280 ? 2 : 0);
    for (const person of [reader, second]) {
      const elsewhere = await browser.newContext({
        baseURL: serverUrl.origin,
      });
      const other = await elsewhere.newPage();
      await openSignedIn(other, person.api, `/teams/${project.key}/active`);
      await expect(board(other).locator("h2")).toHaveCount(
        width === 1280 ? 2 : 0,
      );
      await teamTab(other, "All").click();
      await expect(rows(main(other))).toHaveCount(4);
      await expect(board(other)).toHaveCount(0);
      await elsewhere.close();
    }
    expect(await personalOptions(reader, "allTasks", project)).toBeNull();
    expect(await personalOptions(reader, "backlog", project)).toBeNull();
  });
}

test("a tab opened from the keyboard keeps the focus and reads only Active once, J moves to the first row, and a task whose status leaves the view disappears while the focus stays in the list", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Dairy");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const churn = await newTask(api, project, `Churn the butter ${suffix()}`, {
    statusId: status("Todo"),
  });
  const press = await newTask(api, project, `Press the cheese ${suffix()}`, {
    statusId: status("Todo"),
  });
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);
  await page.goto(`/teams/${project.key}`);
  await expect(rows(main(page))).toHaveCount(2);
  const loads: string[][] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === listTasksRoute.path)
      loads.push(url.searchParams.getAll("statusType"));
  });
  await teamTab(page, "All").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${project.key}/active`);
  await expect(teamTab(page, "Active")).toHaveAttribute("aria-current", "page");
  await expect(teamTab(page, "Active")).toBeFocused();
  await expect(rows(main(page))).toHaveCount(2);
  expect(loads).toEqual([["unstarted", "started"]]);

  await page.keyboard.press("j");
  await expect(
    page.getByRole("link", { name: churn.identifier }),
  ).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  const statusMenu = page.getByRole("menu", { name: "Status" });
  await expect(statusMenu.getByRole("menuitem")).toHaveText([
    "Backlog",
    "Todo",
    "In Progress",
    "Done",
    "Canceled",
  ]);
  await page.keyboard.type("Done");
  await expect(
    statusMenu.getByRole("menuitem", { name: "Done" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("link", { name: churn.identifier })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("link", { name: press.identifier }),
  ).toBeFocused();
});

test("J during a switch to Active keeps focus on the first task when the answer arrives", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Dairy");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const task = await newTask(api, project, "Churn the butter", {
    statusId: status("Todo"),
  });
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  const row = page.getByRole("link", { name: task.identifier });
  await expect(row).toBeVisible();
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.context().route(
    (url) =>
      url.pathname === listTasksRoute.path &&
      url.searchParams.has("statusType"),
    async (route) => {
      held.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await teamTab(page, "All").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await held.promise;
  try {
    await page.keyboard.press("j");
    await expect(row).toBeFocused();
  } finally {
    release.resolve();
  }
  await expect(teamTab(page, "Active")).toHaveAttribute("aria-current", "page");
  await expect(row).toBeFocused();
});

test("an empty Active or Backlog view says so, New task in Active starts with the first status to do, and a link with an earlier key keeps the view", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Smithy");
  const reader = await newReader(api, project);
  await openSignedIn(page, reader.api, `/teams/${project.key}/backlog`);
  await expect(page.getByText("No backlog tasks")).toBeVisible();
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  const chosen = propertyChip(dialog, "Status");
  const taskList = page.locator("[data-task-rows]");
  await taskList.getByRole("button", { name: "New task", exact: true }).click();
  await expect(chosen).toHaveAccessibleName("Status: Default (Backlog)");
  await page.keyboard.press("Escape");

  await teamTab(page, "Active").click();
  await expect(page.getByText("No active tasks")).toBeVisible();
  for (const area of [taskList, main(page).locator("header")]) {
    await page.reload();
    await area.getByRole("button", { name: "New task", exact: true }).click();
    await expect(chosen).toHaveAccessibleName("Status: Todo");
  }

  const key = `W${suffix().toUpperCase()}`;
  await api.request(updateProjectRoute, {
    params: { key: project.key },
    body: { key },
  });
  for (const view of ["active", "backlog"]) {
    await page.goto(`/teams/${project.key}/${view}?view=board`);
    await expect(page).toHaveURL(`/teams/${key}/${view}?view=board`);
    await expect(board(page)).toBeVisible();
  }
  await option(await openDisplay(page), "Layout", "List").click();
  await expect(page).toHaveURL(`/teams/${key}/backlog`);
  await expect(page.getByText("No backlog tasks")).toBeVisible();
  await page.goto(`/teams/${key}/other`);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await expect(page.getByText("No backlog tasks")).toHaveCount(0);
  await expect(teamTab(page, "All")).toHaveCount(0);
});

for (const [shape, preferences, message] of [
  ["list", { layout: "list" }, 1],
  ["board", { layout: "board" }, 0],
  [
    "board without empty groups",
    { layout: "board", showEmptyGroupsBoard: false },
    1,
  ],
] as const) {
  test(`when the last task leaves the Active ${shape}, a refused change still says why, and the focus goes to the Active tab`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Quarry");
    const reader = await newReader(api, project);
    const status = await statusesOf(api, project);
    await reader.api.request(createViewPreferencesRoute, {
      body: {
        type: "user",
        viewType: "activeTasks",
        project: project.key,
        preferences,
      },
    });
    const stone = await newTask(api, project, `Cut the stone ${suffix()}`, {
      statusId: status("Todo"),
    });
    await openSignedIn(page, reader.api);
    const followAgain = await stopFollowingChanges(page);
    await page.goto(`/teams/${project.key}/active`);
    const priority = taskItem(page, stone).getByRole("button", {
      name: "Priority: No priority",
    });
    await expect(priority).toBeVisible();
    await api.request(updateTaskRoute, {
      params: { ref: stone.identifier },
      body: { statusId: status("Done"), priority: 2 } as never,
    });
    await priority.press("Enter");
    await page
      .getByRole("menu", { name: "Priority" })
      .getByRole("menuitem", { name: "Urgent" })
      .press("Enter");
    await expect(rows(main(page))).toHaveCount(0);
    await expect(main(page).getByRole("alert")).toContainText(
      `${stone.identifier} changed since the list loaded`,
    );
    await followAgain();
    await expect(page.getByText("No active tasks")).toHaveCount(message);
    await expect(teamTab(page, "Active")).toBeFocused();

    const slab = await newTask(api, project, `Lay the slab ${suffix()}`, {
      statusId: status("Todo"),
    });
    await page.reload();
    await taskItem(page, slab)
      .getByRole("button", { name: "Status: Todo" })
      .press("Enter");
    await page
      .getByRole("menu", { name: "Status" })
      .getByRole("menuitem", { name: "Done" })
      .press("Enter");
    await expect(rows(main(page))).toHaveCount(0);
    await expect(page.getByText("No active tasks")).toHaveCount(message);
    await expect(teamTab(page, "Active")).toBeFocused();
  });
}

test("a closed draft comes back elsewhere with the status that Active, a board column or the person gave it, and a task started after it is created or discarded gets the status of the present page", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Nursery");
  const reader = await newReader(api, project);
  await openSignedIn(page, reader.api);
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  const title = dialog.getByRole("textbox", { name: "Title" });
  const chosen = propertyChip(dialog, "Status");
  const newTask = main(page)
    .locator("header")
    .getByRole("button", { name: "New task", exact: true });
  const inProgress = board(page).getByRole("button", {
    name: "New task in In Progress",
    exact: true,
  });
  async function switchTo(name: string) {
    const tab = teamTab(page, name);
    await tab.click();
    await expect(tab).toHaveAttribute("aria-current", "page");
  }
  const endings = {
    created: () =>
      dialog.getByRole("button", { name: "Create task", exact: true }).click(),
    discarded: () => dialog.getByRole("button", { name: "Discard" }).click(),
  };
  async function leaveAndReturn(status: string, end: keyof typeof endings) {
    await expect(chosen).toHaveAccessibleName(status);
    await title.fill("Pot the fern");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await switchTo("Backlog");
    await page.keyboard.press("c");
    await expect(title).toHaveValue("Pot the fern");
    await expect(chosen).toHaveAccessibleName(status);
    await endings[end]();
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press("c");
    await expect(title).toHaveValue("");
    await expect(chosen).toHaveAccessibleName("Status: Default (Backlog)");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }

  await page.goto(`/teams/${project.key}`);
  await layoutButton(page, "Board").click();
  for (const end of ["created", "discarded"] as const) {
    await switchTo("Active");
    await newTask.click();
    await leaveAndReturn("Status: Todo", end);

    await switchTo("All");
    await inProgress.click();
    await leaveAndReturn("Status: In Progress", end);
  }

  await switchTo("Active");
  await newTask.click();
  await expect(chosen).toHaveAccessibleName("Status: Todo");
  await chooseFromChip(chosen, "Done");
  await leaveAndReturn("Status: Done", "created");
});

test("at 390 pixels the longest team name without a break wraps in an empty view", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: { key: `V${suffix().toUpperCase()}`, name: "W".repeat(80) },
  });
  const reader = await newReader(api, project);
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  for (const view of ["", "/active", "/backlog"]) {
    await page.goto(`/teams/${project.key}${view}`);
    await expect(
      page
        .locator("[data-task-rows]")
        .getByRole("button", { name: "New task", exact: true }),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
});

test("view=board and view=list in the address override the layout for that visit and are never saved", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Workshop");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Sharpen the chisels ${suffix()}`);
  const saves: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      new URL(request.url()).pathname.startsWith("/api/v1/view-preferences")
    ) {
      saves.push(request.url());
    }
  });
  await openSignedIn(page, reader.api, `/projects/${project.key}?view=board`);
  await expect(
    board(page).getByRole("link", { name: task.identifier }),
  ).toBeVisible();
  const menu = await openDisplay(page);
  await expect(option(menu, "Layout", "Board")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.keyboard.press("Escape");
  await page.goto(`/projects/${project.key}`);
  await expect(page.getByRole("link", { name: task.identifier })).toBeVisible();
  await expect(board(page)).toHaveCount(0);
  expect(saves).toEqual([]);
  expect(await personalOptions(reader, "allTasks", project)).toBeNull();

  await option(await openDisplay(page), "Layout", "Board").click();
  await expect(board(page)).toBeVisible();
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual({ layout: "board", showTimeline: false });
  await page.goto(`/projects/${project.key}?view=list`);
  await expect(page.getByRole("link", { name: task.identifier })).toBeVisible();
  await expect(board(page)).toHaveCount(0);
  expect(await personalOptions(reader, "allTasks", project)).toEqual({
    layout: "board",
    showTimeline: false,
  });

  const menuAgain = await openDisplay(page);
  await menuAgain.getByRole("menuitem", { name: "Set as default" }).click();
  await expect
    .poll(() => sharedOptions(reader, project))
    .toMatchObject({ layout: "list" });
});

test("List and Board next to Display show and change the layout of the Display menu, save it the same way, and drop view= from the address", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Attic");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Sort the boxes ${suffix()}`);
  await openSignedIn(page, reader.api);
  const layout = page.getByRole("group", { name: "Layout" });
  const list = layout.getByRole("button", { name: "List", exact: true });
  const onBoard = layout.getByRole("button", { name: "Board", exact: true });
  async function expectLayout(on: Locator, off: Locator) {
    await expect(on).toHaveAttribute("aria-pressed", "true");
    await expect(on).toHaveCSS("text-decoration-line", "underline");
    await expect(off).toHaveAttribute("aria-pressed", "false");
    await expect(off).toHaveCSS("text-decoration-line", "none");
  }

  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("link", { name: task.identifier })).toBeVisible();
  await expectLayout(list, onBoard);

  await onBoard.click();
  await expect(board(page)).toBeVisible();
  await expectLayout(onBoard, list);
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual({ layout: "board", showTimeline: false });
  const menu = await openDisplay(page);
  await expect(option(menu, "Layout", "Board")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await option(menu, "Layout", "List").click();
  await page.keyboard.press("Escape");
  await expectLayout(list, onBoard);
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual({ layout: "list", showTimeline: false });

  await page.goto(`/teams/${project.key}?view=board`);
  await expect(board(page)).toBeVisible();
  await expectLayout(onBoard, list);
  expect(await personalOptions(reader, "allTasks", project)).toEqual({
    layout: "list",
    showTimeline: false,
  });
  await onBoard.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${project.key}`);
  await expect(board(page)).toBeVisible();
  await expect(onBoard).toBeFocused();
  await expect
    .poll(() => personalOptions(reader, "allTasks", project))
    .toEqual({ layout: "board", showTimeline: false });
});

test("a project whose tasks span two pages lists each task once in priority order with ties by ID, a superseded ordering never replaces the current one, Back returns to the opened row and its scroll position, and each project keeps its own options", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { api } = await workspace();
  const project = await newProject(api, "Archive");
  const reader = await newReader(api, project);
  const created: Task[] = [];
  for (let batch = 0; batch < 21; batch++) {
    created.push(
      ...(await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          newTask(api, project, `Box ${batch * 10 + index}`, {
            priority: batch * 10 + index < 3 ? 2 : 3,
          }),
        ),
      )),
    );
  }
  const rank = (task: Task) => (task.priority === 0 ? 5 : task.priority);
  const byPriority = [...created]
    .sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1))
    .map((task) => task.identifier);
  const newest = [...created]
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : -1),
    )
    .map((task) => task.identifier);
  await openWithoutChanges(page, reader.api);
  await page.goto(`/projects/${project.key}`);

  await expect(
    page.getByRole("heading", { name: project.name, level: 1 }).locator(".."),
  ).toContainText("210");
  await expect(rows(main(page))).toHaveCount(210);
  expect(await identifiersOf(main(page))).toEqual(byPriority);

  const recentlyUpdated = "**/api/v1/tasks?*sort=-updatedAt*";
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.context().route(recentlyUpdated, async (route) => {
    held.resolve();
    await release.promise;
    await route.fallback();
  });
  const menu = await openDisplay(page);
  const pending = page.waitForRequest(recentlyUpdated);
  await option(menu, "Ordering", "Recently updated").click();
  await held.promise;
  await expect(main(page).getByText("Updating", { exact: true })).toBeVisible();
  await expect(rows(main(page))).toHaveCount(created.length);
  await option(menu, "Ordering", "Newest created").click();
  await page.keyboard.press("Escape");
  await expect.poll(() => identifiersOf(main(page))).toEqual(newest);
  await expect(main(page).getByText("Updating", { exact: true })).toBeHidden();
  release.resolve();
  const response = await (await pending).response();
  await response?.finished();
  expect(await identifiersOf(main(page))).toEqual(newest);
  await page.context().unroute(recentlyUpdated);

  const opened = rows(main(page)).nth(150);
  await opened.scrollIntoViewIfNeeded();
  const scrollY = () => page.evaluate<number>("window.scrollY");
  const scrolled = await scrollY();
  expect(scrolled).toBeGreaterThan(0);
  const openedIdentifier = newest[150] ?? "";
  await opened.click();
  await expect(page).toHaveURL(`/tasks/${openedIdentifier}`);
  await page.goBack();
  await expect(page.locator(":focus")).toHaveAttribute(
    "href",
    `/tasks/${openedIdentifier}`,
  );
  await expect
    .poll(async () => Math.abs((await scrollY()) - scrolled))
    .toBeLessThan(50);

  const second = await newProject(api, "Attic");
  await join(api, second, reader);
  await newTask(api, second, `Lamp ${suffix()}`);
  await page.goto(`/projects/${second.key}`);
  await option(await openDisplay(page), "Grouping", "Priority").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "No priority" })).toBeVisible();
  await expect
    .poll(() => personalOptions(reader, "allTasks", second))
    .toEqual({ taskGrouping: "priority" });

  await page.goto(`/projects/${project.key}`);
  await expect(page.getByRole("region", { name: "Backlog" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("region", { name: "No priority" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("region", { name: "No priority" })).toBeVisible();
  await page.goto(`/projects/${project.key}`);
  await expect.poll(() => identifiersOf(main(page))).toEqual(newest);
});

test("a status changes from the keyboard through its labeled picker; a change is kept when someone else changed another field, and refused with the latest shown when they changed the same one; offline the pickers are unavailable", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Bakery");
  const reader = await newReader(api, project);
  const loaf = await newTask(api, project, `Knead the dough ${suffix()}`);
  const taskReads = watchReads(page, (request) => {
    const url = new URL(request.url());
    return (
      url.pathname === listTasksRoute.path &&
      url.searchParams.get("project") === project.key
    );
  });
  await openSignedIn(page, reader.api, `/projects/${project.key}`);
  const backlog = page.getByRole("region", { name: "Backlog" });
  await expect(
    backlog.getByRole("link", { name: loaf.identifier }),
  ).toBeVisible();

  await page.keyboard.press("j");
  await expect(page.getByRole("link", { name: loaf.identifier })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const statusPicker = taskItem(page, loaf).getByRole("button", {
    name: "Status: Backlog",
  });
  await expect(statusPicker).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(
    taskItem(page, loaf).getByRole("button", { name: "Priority: No priority" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(statusPicker).toBeFocused();
  await page.keyboard.press("Enter");
  const statusMenu = page.getByRole("menu", { name: "Status" });
  await expect(
    statusMenu.getByRole("menuitem", { name: "Backlog" }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    statusMenu.getByRole("menuitem", { name: "Todo" }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    statusMenu.getByRole("menuitem", { name: "In Progress" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page
      .getByRole("region", { name: "In Progress" })
      .getByRole("link", { name: loaf.identifier }),
  ).toBeVisible();
  await expect(backlog).toHaveCount(0);
  await expect(page.getByRole("link", { name: loaf.identifier })).toBeFocused();

  const followAgain = await stopFollowingChanges(page);
  await api.request(updateTaskRoute, {
    params: { ref: loaf.identifier },
    body: { priority: 2 },
  });
  const afterStatusRead = taskReads.next();
  await taskItem(page, loaf)
    .getByRole("button", { name: "Status: In Progress" })
    .click();
  await statusMenu.getByRole("menuitem", { name: "Todo" }).click();
  await expect(
    page
      .getByRole("region", { name: "Todo" })
      .getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await taskReads.settled(afterStatusRead);

  await api.request(updateTaskRoute, {
    params: { ref: loaf.identifier },
    body: { priority: 3 },
  });
  await taskItem(page, loaf)
    .getByRole("button", { name: "Priority: High" })
    .click();
  await page
    .getByRole("menu", { name: "Priority" })
    .getByRole("menuitem", { name: "Urgent" })
    .click();
  await expect(page.getByRole("alert")).toContainText(
    `${loaf.identifier} changed since the list loaded`,
  );
  await expect(
    taskItem(page, loaf).getByRole("button", { name: "Priority: Medium" }),
  ).toBeVisible();
  await followAgain();

  await setWorkerOffline(context, true);
  await expect(
    page.getByRole("status").filter({ hasText: "You're offline" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: loaf.identifier })).toBeVisible();
  await expect(
    taskItem(page, loaf).getByRole("button", { name: "Status: Todo" }),
  ).toBeDisabled();
  await expect(
    taskItem(page, loaf).getByRole("button", { name: "Priority: Medium" }),
  ).toBeDisabled();
  await setWorkerOffline(context, false);
});

test("a changed status moves its task and the focus before the list is read again", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Smithy");
  const reader = await newReader(api, project);
  const nail = await newTask(api, project, `Forge the nail ${suffix()}`);
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  const statusPicker = taskItem(page, nail).getByRole("button", {
    name: "Status: Backlog",
  });
  await expect(statusPicker).toBeVisible();

  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.context().route(
    (url) => url.pathname === listTasksRoute.path,
    async (route) => {
      await released;
      await route.fallback();
    },
  );
  await statusPicker.press("Enter");
  await page
    .getByRole("menu", { name: "Status" })
    .getByRole("menuitem", { name: "In Progress" })
    .press("Enter");
  const moved = page
    .getByRole("region", { name: "In Progress" })
    .getByRole("link", { name: nail.identifier });
  await expect(moved).toBeFocused();
  const read = page.waitForResponse(
    (response) => new URL(response.url()).pathname === listTasksRoute.path,
  );
  release();
  await (await read).finished();
  await expect(moved).toBeFocused();
});

test("a mouse status change and its undo focus the task link, and a change elsewhere keeps the same control", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Foundry");
  const reader = await newReader(api, project);
  const statusId = await statusesOf(api, project);
  const task = await newTask(api, project, `Cast the hinge ${suffix()}`);
  const reads = watchReads(page, (request) => {
    const url = new URL(request.url());
    return (
      url.pathname === listTasksRoute.path &&
      url.searchParams.get("project") === project.key
    );
  });
  await openWithoutChanges(page, reader.api, `/teams/${project.key}?view=list`);
  const picker = (name: string) =>
    taskItem(page, task).getByRole("button", { name, exact: true });
  await picker("Status: Backlog").click();
  await reads.settled();
  const saved = reads.next();
  await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
  const inTodo = page.getByRole("region", { name: "Todo", exact: true });
  await expect(
    inTodo.getByRole("link", { name: task.identifier }),
  ).toBeFocused();
  await reads.settled(saved);
  await page.keyboard.press("Shift+Tab");
  await expect(picker("Status: Todo")).toBeFocused();
  await reads.settled();
  const undone = reads.next();
  await page.keyboard.press("ControlOrMeta+z");
  const inBacklog = page.getByRole("region", { name: "Backlog", exact: true });
  await expect(
    inBacklog.getByRole("link", { name: task.identifier }),
  ).toBeFocused();
  await reads.settled(undone);
  await page.keyboard.press("Shift+Tab");
  await expect(picker("Status: Backlog")).toBeFocused();

  for (const [status, control, menu] of [
    ["In Progress", "Status: In Progress", "Status"],
    ["Todo", "Priority: No priority", "Priority"],
  ] as const) {
    if (menu === "Priority") await picker(control).focus();
    await reads.settled();
    const before = await page.evaluate(() => ({ now: Date.now(), y: scrollY }));
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { statusId: statusId(status) },
    });
    await page.clock.setFixedTime(before.now + 31_000);
    const updated = reads.next();
    await returnToWindow(page);
    const moved = page.getByRole("region", { name: status });
    await expect(
      moved.getByRole("link", { name: task.identifier }),
    ).toBeVisible();
    await reads.settled(updated);
    await expect(picker(control)).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(before.y);
    await page.keyboard.press("Enter");
    const opened = page.getByRole("menu", { name: menu });
    await expect(opened).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker(control)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      menu === "Status"
        ? moved.getByRole("link", { name: task.identifier })
        : picker("Status: Todo"),
    ).toBeFocused();
  }
});

for (const layout of ["list", "board"] as const) {
  test(`when a change elsewhere moves a task in the ${layout} while its status or priority menu is open, the focus goes to the moved task`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Orchard");
    const reader = await newReader(api, project);
    const statusId = await statusesOf(api, project);
    await newTask(api, project, `Mend the ladder ${suffix()}`);
    const apple = await newTask(api, project, `Pick the apples ${suffix()}`);
    let now = Date.now();
    await page.clock.setFixedTime(now);
    await stopFollowingChanges(page);
    const earlierReads = new Set<Promise<unknown>>();
    await page.context().route(
      (url) =>
        url.pathname === listTasksRoute.path &&
        url.searchParams.get("project") === project.key,
      async (route) => {
        const read = route
          .request()
          .response()
          .then((response) => response?.finished());
        earlierReads.add(read);
        const settled = () => earlierReads.delete(read);
        void read.then(settled, settled);
        await route.fallback();
      },
    );
    await openSignedIn(
      page,
      reader.api,
      `/teams/${project.key}?view=${layout}`,
    );
    for (const [picker, menu, status] of [
      ["Status: Backlog", "Status", "In Progress"],
      ["Priority: No priority", "Priority", "Todo"],
    ] as const) {
      await taskItem(page, apple)
        .getByRole("button", { name: picker })
        .press("Enter");
      await expect(page.getByRole("menu", { name: menu })).toBeVisible();
      await Promise.all(earlierReads);
      await api.request(updateTaskRoute, {
        params: { ref: apple.identifier },
        body: { statusId: statusId(status) } as never,
      });
      now += 31_000;
      await page.clock.setFixedTime(now);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("visibilitychange")),
      );
      await expect(
        page
          .getByRole("region", { name: status })
          .getByRole("link", { name: apple.identifier, includeHidden: true }),
      ).toBeFocused();
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  });
}

test("a Display change made offline applies to the open page only, and the menu says it was not saved", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Boathouse");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Patch the hull ${suffix()}`, {
    assigneeId: reader.user.id,
  });
  await goOfflineDuringActorRead(page, async () => {
    await openSignedIn(page, reader.api, `/projects/${project.key}`);
    await expect(page.getByRole("region", { name: "Backlog" })).toBeVisible();
  });
  await expect(
    taskItem(page, task).getByText("…", { exact: true }),
  ).toBeVisible();
  const menu = await openDisplay(page);
  await option(menu, "Grouping", "Priority").click();
  await expect(page.getByRole("region", { name: "No priority" })).toBeVisible();
  await expect(
    menu.getByText("Not saved. These options apply to this page only."),
  ).toBeVisible({ timeout: 5_000 });
  await page.keyboard.press("Escape");
  await setWorkerOffline(context, false);

  await expect(taskItem(page, task)).toContainText(reader.user.displayName);
  expect(await personalOptions(reader, "allTasks", project)).toBeNull();
  await page.reload();
  await expect(page.getByRole("region", { name: "Backlog" })).toBeVisible();
});

test("at 390 pixels a layout chosen offline stays in the tab without a save message, and long labels wrap inside the buttons", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Lighthouse");
  const reader = await newReader(api, project);
  await newTask(api, project, `Clean the lens ${suffix()}`);
  await page.setViewportSize({ width: 390, height: 844 });
  const notSaved = main(page).getByRole("status").getByText("Not saved");
  await goOfflineDuringActorRead(page, async () => {
    await openSignedIn(page, reader.api, `/teams/${project.key}/backlog`);
    await expect(rows(main(page))).toHaveCount(1);
    await expect(notSaved).toHaveCount(0);
  });
  await layoutButton(page, "Board").click();
  await expect(board(page)).toBeVisible();
  await expect(notSaved).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  await setWorkerOffline(context, false);
  await layoutButton(page, "List").click();
  await expect(notSaved).toHaveCount(0);
  expect(await personalOptions(reader, "backlog", project)).toBeNull();

  const faults = await page
    .getByRole("group", { name: "Layout" })
    .evaluate((group) => {
      const buttons = Array.from(group.querySelectorAll("button"));
      for (const button of buttons) {
        button.textContent = "A label that needs more than one line to show";
      }
      const outer = group.getBoundingClientRect();
      return buttons.flatMap((button) => {
        const words = document.createRange();
        words.selectNodeContents(button);
        const text = words.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return [
          ...(text.height < 30 ? ["the label stays on one line"] : []),
          ...(text.top < box.top || text.bottom > box.bottom
            ? ["the label leaves its button"]
            : []),
          ...(box.top < outer.top || box.bottom > outer.bottom
            ? ["the button leaves the switch"]
            : []),
        ];
      });
    });
  expect(faults).toEqual([]);
  await expectNoHorizontalScroll(page);
});

test("an empty project opens New task with the project selected, an empty board column keeps its heading, and a failed load shows an error with Try again instead of an empty list", async ({
  page,
}) => {
  const { api } = await workspace();
  const empty = await newProject(api, "Shed");
  const reader = await newReader(api, empty);
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api, `/projects/${empty.key}`);
  await expect(page.getByText("No tasks yet")).toBeVisible();
  const header = page.locator("main header");
  await expect(
    header.getByRole("button", { name: "New task", exact: true }),
  ).toBeVisible();
  const create = page
    .locator("[data-task-rows]")
    .getByRole("button", { name: "New task", exact: true });
  await expect(create).toBeVisible();
  await create.click();
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  await expect(dialog.getByLabel("Team", { exact: true })).toHaveValue(
    empty.id,
  );
  await page.keyboard.press("Escape");
  await expect(create).toBeFocused();

  const project = await newProject(api, "Pantry");
  await join(api, project, reader);
  const jar = await newTask(api, project, `Label the jars ${suffix()}`);
  await page.goto(`/projects/${project.key}?view=board`);
  const todo = board(page).getByRole("region", { name: "Todo" });
  await expect(todo.getByRole("heading", { name: /^Todo/ })).toHaveText(
    /^Todo\s*0$/,
  );
  await expect(rows(todo)).toHaveCount(0);
  await resizeApp(page, { width: 390, height: 844 });
  await expect
    .poll(() =>
      board(page).evaluate(
        (element) => element.scrollWidth > element.clientWidth,
      ),
    )
    .toBe(true);
  expect(
    await page.evaluate<boolean>(
      "document.documentElement.scrollWidth <= window.innerWidth",
    ),
  ).toBe(true);
  await page.setViewportSize({ width: 1280, height: 720 });

  const lists = `**/api/v1/tasks?*project=${project.key}*`;
  await page
    .context()
    .route(lists, (route) =>
      route.fulfill({ status: 500, body: "Unavailable" }),
    );
  await page.goto(`/projects/${project.key}`);
  await expect(page.getByText("Something went wrong")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("No tasks yet")).toHaveCount(0);
  await expect(create).toHaveCount(0);
  await page.context().unroute(lists);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: jar.identifier })).toBeVisible();
});

test("each My tasks tab has its own Display options without a layout, saved for the person, and the Activity tab alone groups by activity date", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const urgent = await newTask(api, project, `Call the plumber ${suffix()}`, {
    priority: 1,
    assigneeId: reader.user.id,
    statusId: status("Backlog"),
  });
  const finished = await newTask(api, project, `Pay the bill ${suffix()}`, {
    assigneeId: reader.user.id,
    statusId: status("Done"),
  });
  await openSignedIn(page, reader.api);
  await expect(
    page.getByRole("link", { name: urgent.identifier }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: finished.identifier }),
  ).toHaveCount(0);

  const menu = await openDisplay(page);
  await expect(menu.getByRole("group", { name: "Layout" })).toHaveCount(0);
  await expect(option(menu, "Grouping", "Activity date")).toHaveCount(0);
  await option(menu, "Grouping", "Priority").click();
  await option(menu, "Completed tasks", "All").click();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("region", { name: "Urgent" }).getByRole("link", {
      name: urgent.identifier,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "No priority" }).getByRole("link", {
      name: finished.identifier,
    }),
  ).toBeVisible();
  await expect
    .poll(() => personalOptions(reader, "myTasks"))
    .toEqual({ taskGrouping: "priority", showCompletedTasks: "all" });

  await page.reload();
  await expect(
    page.getByRole("region", { name: "No priority" }).getByRole("link", {
      name: finished.identifier,
    }),
  ).toBeVisible();

  const tabs = page.getByRole("navigation", { name: "My tasks" });
  await tabs.getByRole("link", { name: "Created" }).click();
  await expect(page).toHaveURL("/my-tasks/created");
  await expect(page.getByText("No tasks you created")).toBeVisible();
  const created = await openDisplay(page);
  await expect(option(created, "Grouping", "No grouping")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.keyboard.press("Escape");
  await tabs.getByRole("link", { name: "Activity" }).click();
  await expect(page).toHaveURL("/my-tasks/activity");
  await expect(page.getByText("No activity of yours yet")).toBeVisible();
  const activity = await openDisplay(page);
  await expect(option(activity, "Grouping", "Activity date")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(option(activity, "Ordering", "Recent activity")).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

for (const handoff of [false, true])
  test(`Active and a filtered Backlog board each read only their two status types, with Last hand-off ${handoff ? "on" : "off"} in All`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Foundry");
    const reader = await newReader(api, project);
    if (handoff)
      await reader.api.request(createViewPreferencesRoute, {
        body: {
          type: "user",
          project: project.key,
          viewType: "allTasks",
          preferences: { fieldLastHandoff: true },
        },
      });
    const status = await statusesOf(api, project);
    const task = await newTask(api, project, "Cast the bell", {
      statusId: status("Todo"),
    });
    const idea = await newTask(api, project, "Sketch the bell");
    const reads: string[][] = [];
    page.on("request", (request) => {
      const { pathname, searchParams } = new URL(request.url());
      if (
        pathname === "/api/v1/tasks" &&
        searchParams.get("project") === project.key
      )
        reads.push(searchParams.getAll("statusType"));
    });
    const path = `/teams/${project.key}`;
    await stopFollowingChanges(page);
    await openSignedIn(page, reader.api, `${path}/active`);
    await expect(taskItem(page, task)).toBeVisible();
    expect(reads).toEqual([["unstarted", "started"]]);
    const header = main(page)
      .getByRole("heading", { name: project.name, level: 1 })
      .locator("..");
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.context().route(
      (url) =>
        url.pathname === "/api/v1/tasks" &&
        url.searchParams.get("project") === project.key &&
        !url.searchParams.has("statusType"),
      async (route) => {
        held.resolve();
        await release.promise;
        await route.fallback();
      },
      { times: 1 },
    );
    await teamTab(page, "All").click();
    await held.promise;
    try {
      if (handoff) {
        await expect(teamTab(page, "All")).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(header).toHaveText(`${project.key}${project.name}`);
        await expect(main(page).getByText("No tasks yet")).toHaveCount(0);
      } else {
        await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
        await expect(page.getByText("No tasks yet")).toHaveCount(0);
      }
    } finally {
      release.resolve();
    }
    await expect(taskItem(page, idea)).toBeVisible();
    await expect(taskItem(page, task)).toBeVisible();
    await expect(header).toHaveText(`${project.key}${project.name}2`);
    expect(reads).toEqual([["unstarted", "started"], []]);
    reads.length = 0;
    await page.goto(`${path}/backlog?view=board&q=bell`);
    await expect(board(page).getByText(idea.title)).toBeVisible();
    expect(reads).toEqual([["triage", "backlog"]]);
  });

test("Active follows status changes, undo and the remaining rows in Peek", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Foundry");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const make = (title: string, priority: Priority) =>
    newTask(api, project, title, { priority, statusId: status("Todo") });
  const first = await make("Gather sand", 1);
  const middle = await make("Make the mold", 2);
  const last = await make("Pour the metal", 3);
  const ready = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, `/teams/${project.key}/active`);
  await ready;
  const item = taskItem(page, middle);
  await item.locator("[data-row]").press("s");
  await page
    .getByRole("menuitem", { name: "Backlog", exact: true })
    .press("Enter");
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: `Changed status of ${middle.identifier}` }),
  ).toBeVisible();
  await expect(item).toBeHidden();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(item).toBeVisible();
  await item.locator("[data-row]").press("Space");
  const peek = (task: Task) =>
    page.getByRole("dialog", { name: `Peek at ${task.identifier}` });
  await expect(peek(middle)).toBeVisible();
  const move = async (name: string) => {
    await api.request(updateTaskRoute, {
      params: { ref: middle.identifier },
      body: { statusId: status(name) },
    });
    const checked = changeCheckAnswered(page);
    await returnToWindow(page);
    await checked;
  };
  await move("Backlog");
  await expect(peek(middle)).toContainText("Left this list");
  await page.keyboard.press("j");
  await expect(peek(last)).toBeVisible();
  await page.keyboard.press("k");
  await expect(peek(first)).toBeVisible();
  await page.keyboard.press("Escape");
  await move("Todo");
  await expect(item).toBeVisible();
  await chooseFromChip(propertyChip(item, "Status"), "Backlog");
  await expect(item).toBeHidden();
  await teamTab(page, "Backlog").click();
  await chooseFromChip(propertyChip(item, "Status"), "Todo");
  await expect(item).toBeHidden();
  await teamTab(page, "Active").click();
  await expect(item).toBeVisible();
});

test("Active shows its kept rows during a refresh after editing in All", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Mill");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const task = await newTask(api, project, "Mill the grain", {
    statusId: status("Todo"),
  });
  await openWithoutChanges(page, reader.api, `/teams/${project.key}/active`);
  const item = taskItem(page, task);
  await expect(item).toBeVisible();
  await teamTab(page, "All").click();
  await expect(teamTab(page, "All")).toHaveAttribute("aria-current", "page");
  await chooseFromChip(propertyChip(item, "Priority"), "Urgent");
  await expect(propertyChip(item, "Priority")).toHaveAccessibleName(
    "Priority: Urgent",
  );
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.context().route(
    (url) =>
      url.pathname === "/api/v1/tasks" && url.searchParams.has("statusType"),
    async (route) => {
      held.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await teamTab(page, "Active").click();
  await held.promise;
  try {
    await expect(teamTab(page, "Active")).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(item).toBeVisible();
  } finally {
    release.resolve();
  }
});

test("creating tasks and opening a task from Active leave the full team unread until All", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Mill");
  const reader = await newReader(api, project);
  const status = await statusesOf(api, project);
  const task = await newTask(api, project, "Prepare the grain", {
    statusId: status("Todo"),
  });
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("project") === project.key
    )
      reads.push(url.searchParams.getAll("statusType").join(",") || "all");
  });
  await openWithoutChanges(page, reader.api, `/teams/${project.key}/active`);
  const item = taskItem(page, task);
  await expect(item).toBeVisible();
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  for (const text of ["Sift the flour", "Pack the flour"]) {
    await title.fill(text);
    await dialog.getByRole("button", { name: "Create more" }).click();
    await expect(title).toHaveValue("");
    await expect(
      main(page).locator("[data-row]").filter({ hasText: text }),
    ).toBeAttached();
  }
  await page.keyboard.press("Escape");
  await item.locator("[data-row]").press("Enter");
  await expect(
    page.getByRole("textbox", { name: "Comment", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(item).toBeVisible();
  expect(reads.every((types) => types === "unstarted,started")).toBe(true);
  await teamTab(page, "All").click();
  await expect(teamTab(page, "All")).toHaveAttribute("aria-current", "page");
  expect(reads.filter((types) => types === "all")).toHaveLength(1);
  await teamTab(page, "Active").click();
  await expect(teamTab(page, "Active")).toHaveAttribute("aria-current", "page");
  await expect(item).toBeVisible();
  expect(reads.filter((types) => types === "all")).toHaveLength(1);
});
