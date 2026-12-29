import {
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
  updateViewRoute,
  ViewFilter,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";
import { unrecorded } from "./unrecorded.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ ...unrecorded, serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const key = `B${tag.toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: "Building" },
  });
  const reader = await newReader(api, team);
  const agent = async (displayName: string) => {
    const made = await api.request(createAgentRoute, {
      body: { displayName, handle: `${displayName.toLowerCase()}-${tag}` },
    });
    await api.request(setProjectMemberRoute, {
      params: { key, actorId: made.id },
      body: { role: "member" },
    });
    return made;
  };
  const first = await agent("Elm");
  const second = await agent("Oak");
  const { data } = await api.request(listStatusesRoute, { params: { key } });
  const status = data.find((s) => s.type === "started");
  if (!status) throw new Error("No started status");
  const create = (title: string, holder = first, started = false) =>
    api.request(createTaskRoute, {
      body: {
        projectId: team.id,
        title,
        assigneeId: reader.user.id,
        delegateId: holder.id,
        statusId: started ? status.id : undefined,
      },
    });
  const view = (name: string, started = false) =>
    api.request(createViewRoute, {
      body: {
        teamId: team.id,
        name,
        shared: true,
        filter: started
          ? [{ field: "status", operator: "is", values: [status.id] }]
          : [],
      },
    });
  return { api, key, reader, first, second, create, view };
}

test("a saved view filters before paging and follows changes to the view", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { api, key, reader, first, second, create, view } = await setup();
  for (let i = 1; i <= 70; i++) await create(`Release check ${i}`);
  await create("Build roof", first, true);
  await create("Build walls", second, true);
  const other = await api.request(createProjectRoute, {
    body: { key: `W${key.slice(1)}`, name: "Workshop" },
  });
  for (const actorId of [reader.user.id, first.id]) {
    await api.request(setProjectMemberRoute, {
      params: { key: other.key, actorId },
      body: { role: "member" },
    });
  }
  const { data } = await api.request(listStatusesRoute, {
    params: { key: other.key },
  });
  for (const assigneeId of [reader.user.id, first.id]) {
    await api.request(createTaskRoute, {
      body: {
        projectId: other.id,
        title: "Visit workshop",
        assigneeId,
        statusId: data.find((s) => s.type === "started")?.id,
      },
    });
  }
  const building = await view("In progress", true);
  const all = await view("Everything");
  await page.clock.install();
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  const path = `/teams/${key}/views/${building.id}`;
  const main = page.getByRole("main");
  const rows = main.locator("a[data-row]");
  const link = main.getByRole("link", { name: "Agents", exact: true });
  const draft = { version: building.version, filter: [] };
  await page.goto(`${path}?draft=${encodeURIComponent(JSON.stringify(draft))}`);
  await expect(main.getByText("Changed, not saved")).toBeVisible();
  await expect(link).toHaveCount(0);
  await main.getByRole("button", { name: "Reset", exact: true }).click();
  await resizeApp(page, { width: 390, height: 844 });
  await expect(link).toHaveAttribute("href", `/agents?view=${building.id}`);
  const week = main.getByRole("link", { name: "This week" });
  await expect
    .poll(async () => {
      const [agents, days] = await boxesOf(link, week);
      return agents.y - days.y;
    })
    .toBe(0);
  await resizeApp(page, { width: 1280, height: 850 });
  await link.click();
  const scope = main.getByRole("heading", {
    name: `${key} · In progress · Open agent tasks`,
  });
  const clear = main.getByRole("link", { name: "Clear view" });
  for (const width of [1280, 390]) {
    await resizeApp(page, { width, height: 850 });
    await expect(scope).toBeVisible();
    const [heading, action] = await boxesOf(scope, clear);
    expect(Math.abs(action.y - heading.y)).toBeLessThanOrEqual(2);
    expect(action.x - (heading.x + heading.width)).toBeLessThanOrEqual(16);
    expect(action.x).toBeGreaterThan(heading.x);
    await expectNoHorizontalScroll(page);
  }
  await resizeApp(page, { width: 1280, height: 850 });
  await expect(rows).toHaveText(["Build roof", "Build walls"]);
  await expect(main).toContainText(
    /Waiting for you · 1 · oldest .+ · All visible teams/,
  );
  await expect(main).not.toContainText("No visible open tasks");
  await main.getByRole("link", { name: /^Elm\b/ }).click();
  await expect(rows).toHaveText(["Build roof"]);
  await main.getByRole("link", { name: "All agents" }).click();
  await expect(rows).toHaveText(["Build roof", "Build walls"]);

  await page.goto(`/agents?view=${building.id}&blocked=true`);
  await expect(main.getByText("No agent tasks in this view")).toBeVisible();
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const viewPath = `/api/v1/views/${all.id}`;
  const earlierReads = new Set<Promise<unknown>>();
  let holdReads = false;
  await page.route(
    (url) =>
      url.pathname === viewPath ||
      ((url.pathname === "/api/v1/tasks" ||
        url.pathname === "/api/v1/agent-tasks") &&
        url.searchParams.get("view") === all.id),
    async (route) => {
      if (holdReads) {
        if (new URL(route.request().url()).pathname === viewPath)
          checking.resolve();
        await release.promise;
        return route.fallback();
      }
      const read = route.request().response();
      earlierReads.add(read);
      const settled = () => earlierReads.delete(read);
      void read.then(settled, settled);
      await route.fallback();
    },
  );
  await page.goto(`/agents?view=${all.id}`);
  const more = main.getByRole("button", { name: "Show more" });
  await expect(more).toBeVisible();
  await page.route(
    (url) =>
      url.searchParams.get("view") === all.id && url.searchParams.has("cursor"),
    async (route) => {
      await api.request(updateViewRoute, {
        params: { id: all.id },
        body: { name: "Under way", filter: ViewFilter.parse(building.filter) },
      });
      await route.fallback();
    },
    { times: 1 },
  );
  await more.click();
  await expect(main).toContainText("Under way");
  await expect(rows).toHaveText(["Build roof", "Build walls"]);
  holdReads = true;
  try {
    await Promise.all(earlierReads);
    await api.request(updateViewRoute, {
      params: { id: all.id },
      body: { shared: false },
    });
    await page.clock.fastForward(30_000);
    await checking.promise;
    await expect(rows).toHaveText(["Build roof", "Build walls"]);
    await rows.first().hover();
  } finally {
    release.resolve();
  }
  await expect(main.getByText("View unavailable")).toBeVisible();
  await expect(rows).toHaveCount(0);
  await main.getByRole("link", { name: "Clear view" }).click();
  await expect(more).toBeVisible();
});

test("Agents requires a matching view on every task page", async ({ page }) => {
  const { reader, create, view } = await setup();
  await create("Review samples");
  const { id } = await view("Samples");
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  await page.route(
    (url) =>
      (url.pathname === "/api/v1/tasks" ||
        url.pathname === "/api/v1/agent-tasks") &&
      url.searchParams.has("view"),
    async (route) => {
      const response = await route.fetch();
      const { view: _view, ...rest } = await response.json();
      await route.fulfill({ response, json: rest });
    },
  );
  for (const value of [id, "unknown", "42", ""]) {
    await page.goto(`/agents?view=${value}`);
    await expect(page.getByText("View unavailable")).toBeVisible();
    await expect(page.locator("main a[data-row]")).toHaveCount(0);
  }
});

test("the agent timeline keeps each count and pager and shares its dates", async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const { reader, first, second, create, view } = await setup();
  for (let i = 1; i <= 51; i++) await create(`Check package ${i}`);
  const { task } = await create("Build scaffolding", second, true);
  const agent = await agentApi(second);
  await agent.request(createCommentRoute, {
    params: { ref: task.identifier },
    body: { body: `@${reader.user.handle} Please check the height` },
  });
  const { id } = await view("Packages");
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  const path = `/agents?view=${id}`;
  await page.goto(path);
  const main = page.getByRole("main");
  const button = (name: string) =>
    main.getByRole("button", { name, exact: true });
  const elm = main.getByRole("region", {
    name: first.displayName,
    exact: true,
  });
  const oak = main.getByRole("region", {
    name: second.displayName,
    exact: true,
  });
  await expect(button("List")).toHaveAttribute("aria-pressed", "true");
  await button("Timeline").press("Enter");
  await expect(page).toHaveURL(`${path}&timeline=7`);
  await expect(elm.getByRole("heading")).toContainText("50+");
  await expect(oak.locator("[data-span]")).toHaveCount(1);
  await expect(main.locator("[data-span]")).toHaveCount(51);
  await expect(button("Show more")).toHaveCount(1);
  await elm.getByRole("button", { name: "Show more" }).click();
  await expect(elm.getByRole("heading")).toContainText("51");
  await expect(main.locator("[data-span]")).toHaveCount(52);
  await expect(oak.getByRole("heading")).toContainText("1");
  await expect(button("Show more")).toHaveCount(0);
  await button("30 days").press("Enter");
  await expect(page).toHaveURL(`${path}&timeline=30`);
  await expect(main.locator("[data-span]")).toHaveCount(52);
  const row = oak.locator("[data-row]");
  await row.focus();
  await expect(row).toHaveAccessibleDescription(/last update.*With Oak/i);
  const mention = oak.locator("[data-mention]");
  await expect(mention).toContainText("Please check the height");
  for (const width of [1280, 1920, 390]) {
    await resizeApp(page, { width, height: 850 });
    await expectNoHorizontalScroll(page);
    await expect(oak.getByText(/With Oak /)).toBeVisible();
    await expect(oak.getByText(/last update/)).toBeVisible();
    if (width > 390) {
      const marks = await main
        .getByText("Now", { exact: true })
        .evaluateAll((all) =>
          all.map((el) => el.getBoundingClientRect().right),
        );
      expect(marks).toHaveLength(2);
      expect(marks[0]).toEqual(marks[1]);
      const [bar, note] = await boxesOf(oak.locator("[data-span]"), mention);
      expect(note.y).toBeGreaterThanOrEqual(bar.y + bar.height);
    }
  }
  await page.reload();
  await expect(button("30 days")).toHaveAttribute("aria-pressed", "true");
  await setWorkerOffline(context, true);
  await expect(main.getByText("Not available offline")).toBeVisible();
  await expect(main.locator("[data-row]")).toHaveCount(0);
  await button("List").press("Enter");
  await expect(page).toHaveURL(path);
  await setWorkerOffline(context, false);
  await expect(elm.getByRole("heading")).toBeVisible();
  await page.goto(`${path}&blocked=true`);
  await button("Timeline").click();
  await expect(page).toHaveURL(`${path}&blocked=true&timeline=7`);
  await expect(button("Timeline")).toHaveAttribute("aria-pressed", "true");
  await button("List").click();
  await expect(page).toHaveURL(`${path}&blocked=true`);
});

test("the timeline refreshes a stale holding once and can retry missing spans", async ({
  page,
}) => {
  const { api, reader, first, create, view } = await setup();
  const { task } = await create("Inspect the frame", first, true);
  const { id } = await view("Frames");
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api);
  let reads = 0;
  await page.route("**/api/v1/task-spans?*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    reads++;
    if (reads === 1) answer.data[0].spans.at(-1).holderId = reader.user.id;
    if (reads === 2) answer.data = [];
    await route.fulfill({ response, json: answer });
  });
  await page.goto(`/agents?agent=${first.id}&view=${id}&timeline=7`);
  const main = page.getByRole("main");
  const retry = main.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  expect(reads).toBe(2);
  await expect(main.locator("[data-span]")).toHaveCount(0);
  await expect(
    main.getByRole("button", { name: "List", exact: true }),
  ).toBeEnabled();
  await retry.click();
  await expect(main.locator("[data-span=agent]")).toBeVisible();
  await expect(main.locator("[data-row]")).toHaveAccessibleDescription(
    new RegExp(`With ${first.displayName}`),
  );
  await page.route(
    "**/api/v1/task-spans?*",
    async (route) => {
      await api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        body: { delegateId: null },
      });
      await route.fallback();
    },
    { times: 1 },
  );
  await main.getByRole("button", { name: "30 days" }).click();
  await expect(main.getByText("No agent tasks in this view")).toBeVisible();
  await expect(main.locator("[data-row]")).toHaveCount(0);
});
