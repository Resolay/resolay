import {
  archiveTaskRoute,
  type CreateTask,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  deleteStatusRoute,
  getTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import {
  boxesOf,
  expectEllipsis,
  expectNoHorizontalScroll,
  resizeApp,
  showIn,
} from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US", timezoneId: "UTC" });

const day = 24 * 60 * 60 * 1000;

async function seed(name = "Beacon") {
  const { api } = await workspace();
  const newTeam = async (visibility: "public" | "private" = "public") => {
    const key = `H${uniqueSuffix().toUpperCase()}`;
    const team = await api.request(createProjectRoute, {
      body: { key, name: `Harbor ${key}`, visibility },
    });
    const { data } = await api.request(listStatusesRoute, { params: { key } });
    const status = (name: string) => {
      const found = data.find((each) => each.name === name);
      if (!found) throw new Error(`No status ${name}`);
      return found.id;
    };
    return { ...team, status };
  };
  const team = await newTeam();
  const reader = await newReader(api, team, "Ben Reader");
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `beacon-${uniqueSuffix()}`,
      displayName: name,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const task = async (title: string, body: Partial<CreateTask> = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, ...body },
      })
    ).task;
  const held = { assigneeId: reader.user.id, delegateId: agent.id };
  return { api, newTeam, team, reader, agent, task, held };
}

for (const width of [1280, 768, 390])
  test(`at ${width} px the task page names the delegate, the newest progress and who has each sub-task`, async ({
    page,
  }) => {
    const { reader, agent, team, task, held } = await seed();
    const parent = await task("Repair the north pier", held);
    const parentId = parent.id;
    const survey = await task("Survey the piles", {
      parentId,
      ...held,
      statusId: team.status("In Progress"),
    });
    const order = await task("Order new planks", {
      parentId,
      assigneeId: reader.user.id,
      statusId: team.status("Todo"),
      blockedBy: [survey.id],
    });
    const paint = await task("Paint the railing", {
      parentId,
      statusId: team.status("Canceled"),
    });
    const asAgent = await agentApi(agent);
    const newest = `**Stopped:** the gate\nis locked, @${agent.handle}. ${"I need the key. ".repeat(20)}`;
    for (const body of ["Reading the plan.", newest])
      await asAgent.request(createCommentRoute, {
        params: { ref: parent.identifier },
        body: { type: "agent_progress", body },
      });
    await page.setViewportSize({ width, height: 844 });
    await openSignedIn(page, reader.api, `/tasks/${parent.identifier}`);

    const subtasks = page.getByRole("list", { name: "Sub-tasks" });
    await expect(
      subtasks.getByRole("link", { name: survey.identifier }),
    ).toHaveAccessibleName(
      /^In Progress \S+ Survey the piles Delegated to\s+Beacon$/,
    );
    await expect(
      subtasks.getByRole("link", { name: order.identifier }),
    ).toHaveAccessibleName(/^Todo \S+ Order new planks Blocked ?Ben Reader$/);
    await expect(
      subtasks.getByRole("link", { name: paint.identifier }),
    ).toHaveAccessibleName(/^Canceled \S+ Paint the railing Unassigned$/);
    await expect(subtasks.getByTitle("Blocked")).toHaveCount(1);

    for (const [task, name] of [
      [survey, "In Progress"],
      [order, "Todo"],
      [paint, "Canceled"],
    ] as const) {
      const shown = subtasks
        .getByRole("link", { name: task.identifier })
        .getByText(name, { exact: true });
      const box = await shown.boundingBox();
      if (width === 390) expect(box?.width).toBeLessThan(2);
      else expect(box?.width).toBeGreaterThan(20);
    }
    expect(
      (await subtasks.getByText("Survey the piles").boundingBox())?.height,
    ).toBeLessThan(30);

    const underTitle = page
      .getByRole("main")
      .getByText("Delegated to", { exact: true })
      .and(page.locator(":not([aria-label=Sub-tasks] *)"));
    if (width < 1024) await expect(underTitle).toBeVisible();
    else await expect(underTitle).toHaveCount(0);

    const run = page.locator("summary", { hasText: "2 progress updates" });
    await expect(run).toHaveText(/^Beacon posted 2 progress updates\D*now/);
    await expect(run).not.toContainText("Stopped");
    const line = page
      .locator("p:not(article *)")
      .filter({ hasText: /^Stopped: the gate is locked, Beacon\. I/ });
    await expect(line).toHaveText(/^.{199}…$/);
    await expect(line).toBeVisible();
    await expect(line).toHaveCSS("text-overflow", "ellipsis");
    expect((await line.boundingBox())?.height).toBeLessThan(30);
    await expectNoHorizontalScroll(page);
    await run.click();
    await expect(line).toBeHidden();
    await expect(page.getByText("Reading the plan.")).toBeVisible();
  });

test("an agent assigned directly shows its name alone, an archived sub-task its status, and a long delegate name leaves the words before it", async ({
  page,
}) => {
  const name =
    "Beacon of the North Harbor and of all the Lighthouses along the Coast";
  const { api, reader, agent, team, task, held } = await seed(name);
  const parent = await task("Repair the north pier", held);
  const parentId = parent.id;
  const direct = await task("Survey", { parentId, assigneeId: agent.id });
  const old = await task("Paint", {
    parentId,
    statusId: team.status("In Progress"),
  });
  await api.request(archiveTaskRoute, { params: { ref: old.id } });
  await openSignedIn(page, reader.api, `/tasks/${parent.identifier}`);
  const subtasks = page.getByRole("list", { name: "Sub-tasks" });
  const assigned = subtasks.getByRole("link", { name: direct.identifier });
  await expect(assigned).toContainText(name);
  await expect(assigned).not.toContainText("agent of");
  await expect(
    subtasks.getByRole("link", { name: old.identifier }),
  ).toHaveAccessibleName(/^In Progress /);
  await resizeApp(page, { width: 390, height: 844 });
  const words = page.getByText("Delegated to", { exact: true });
  await expect(words).toBeInViewport({ ratio: 1 });
  await expect(words.locator("+ *")).toHaveText(name);
  await expectNoHorizontalScroll(page);
});

test("an agent assignee has a link to its page beside the menu, and a person has the menu alone", async ({
  page,
}) => {
  const name =
    "Beacon of the North Harbor and of all the Lighthouses along the Coast";
  const { reader, agent, task } = await seed(name);
  const direct = await task("Survey", { assigneeId: agent.id });
  const own = await task("Paint", { assigneeId: reader.user.id });
  const assignments: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "PATCH" && pathname.includes("/tasks/"))
      assignments.push(pathname);
  });
  await openSignedIn(page, reader.api, `/tasks/${direct.identifier}`);
  await showIn(page, {
    viewport: { width: 1321, height: 979 },
    colorScheme: "dark",
  });
  const property = page.locator('[data-property="Assignee"]');
  const menu = property.getByRole("button", {
    name: `Assignee: ${name}`,
    exact: true,
  });
  const profile = property.getByRole("link", {
    name: `View ${name}`,
    exact: true,
  });
  await expect(menu).toHaveText(name);
  await expect(menu.getByRole("link")).toHaveCount(0);
  await expectEllipsis(menu.getByText(name));
  await expectNoHorizontalScroll(page);
  const [area, button, link] = await boxesOf(property, menu, profile);
  expect(link?.x).toBeGreaterThanOrEqual(
    (button?.x ?? 0) + (button?.width ?? 0),
  );
  expect((link?.x ?? 0) + (link?.width ?? 0)).toBeLessThanOrEqual(
    area.x + area.width,
  );
  expect(link?.width).toBeGreaterThanOrEqual(24);
  expect(link?.height).toBeGreaterThanOrEqual(24);

  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(profile).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/agents?agent=${agent.id}`);
  await expect(
    page.getByText(`@${agent.handle} · Owner: Ada Admin`),
  ).toBeVisible();
  expect(assignments).toEqual([]);

  await page.goto(`/tasks/${own.identifier}`);
  await expect(
    property.getByRole("button", { name: "Assignee: Ben Reader" }),
  ).toBeVisible();
  await expect(property.getByRole("link")).toHaveCount(0);
});

test("a long right-to-left agent name keeps its first word when the delegate link is cut", async ({
  page,
}) => {
  const first = "מגדלור";
  const { reader, task, held } = await seed(
    `${first} הנמל הצפוני וכל המגדלורים שלאורך החוף הארוך`,
  );
  const { identifier } = await task("Survey", held);
  await openSignedIn(page, reader.api, `/tasks/${identifier}`);
  await showIn(page, {
    viewport: { width: 1321, height: 979 },
    colorScheme: "dark",
  });
  const link = page
    .locator('[data-property="Delegate"]')
    .getByRole("link", { name: first });
  await expectEllipsis(link);
  const hidden = await link.evaluate((element, length) => {
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const node = text.nextNode() as Text;
    range.setStart(node, 0);
    range.setEnd(node, length);
    const word = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return Math.max(box.left - word.left, word.right - box.right);
  }, first.length);
  expect(hidden).toBeLessThanOrEqual(0.5);
  await expect(link).toHaveCSS("direction", "rtl");
});

test("a sub-task that the reader cannot see alone does not ask for a list", async ({
  page,
}) => {
  const { newTeam, reader, task } = await seed();
  const parent = await task("Repair the north pier");
  const hidden = await newTeam("private");
  await task("Out of sight", { parentId: parent.id, projectId: hidden.id });
  const asked: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).searchParams.has("parent"))
      asked.push(request.url());
  });
  await openSignedIn(page, reader.api, `/tasks/${parent.identifier}`);
  await expect(
    page.getByRole("list", { name: "Sub-tasks" }).getByRole("listitem"),
  ).toHaveText(["A task you cannot see"]);
  expect(asked).toEqual([]);
});

async function archiveOnPage(page: Page) {
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Archive task" }).click();
}

const undo = (page: Page) =>
  page.getByRole("button", { name: "Undo", exact: true });

test("Ctrl+Z after Archive task on the task page restores the task, the step is there before the lists are read again, and Restore takes it out", async ({
  page,
}) => {
  const { reader, task } = await seed();
  const { identifier } = await task("Coil the rope");
  await openSignedIn(page, reader.api, `/tasks/${identifier}`);
  const archived = page.getByText("This task is archived.");
  const release = Promise.withResolvers<void>();
  const reads = (url: URL) => url.pathname === "/api/v1/tasks";
  await page.route(reads, async (route) => {
    await release.promise;
    await route.continue();
  });
  await archiveOnPage(page);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: `Task archived · ${identifier}` }),
  ).toContainText("Undo");
  release.resolve();
  await expect(archived).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(archived).toHaveCount(0);
  const params = { ref: identifier };
  const stored = await reader.api.request(getTaskRoute, { params, query: {} });
  expect(stored.archivedAt).toBeNull();

  await archiveOnPage(page);
  await expect(undo(page)).toBeVisible();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(archived).toHaveCount(0);
  await expect(undo(page)).toHaveCount(0);
});

test("archiving a task that someone else archived in the meantime leaves no step", async ({
  page,
}) => {
  const { api, reader, task } = await seed();
  const { identifier } = await task("Coil the rope");
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);
  await page.goto(`/tasks/${identifier}`);
  await expect(
    page.getByRole("button", { name: "Task actions" }),
  ).toBeVisible();
  await api.request(archiveTaskRoute, { params: { ref: identifier } });
  await archiveOnPage(page);
  await expect(page.getByRole("alert")).toContainText(
    `${identifier} changed since this page loaded`,
  );
  await expect(page.getByText("This task is archived.")).toBeVisible();
  await expect(undo(page)).toHaveCount(0);
});

test("Time in status has one line for statuses of two teams with the same name, and one for each status that is gone", async ({
  page,
}) => {
  const { api, newTeam, team, reader, task } = await seed();
  const other = await newTeam();
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const newStatus = (
    key: string,
    name: string,
    type: "started" | "completed",
  ) =>
    api.request(createStatusRoute, {
      params: { key },
      body: { name, type, color: "#aa5500" },
    });
  const cut = await newStatus(team.key, "Cut", "started");
  const sand = await newStatus(team.key, "Sand", "started");
  const review = await newStatus(team.key, "Review", "started");
  const reviewed = await newStatus(other.key, "Review", "completed");
  const made = await task("Order new rope", { statusId: cut.id });
  const change = (body: UpdateTask) =>
    api.request(updateTaskRoute, { params: { ref: made.id }, body });
  await change({ statusId: sand.id });
  await change({ statusId: review.id });
  const { task: moved } = await change({
    projectId: other.id,
    statusId: reviewed.id,
  });
  const query = { moveTo: review.id };
  for (const { id } of [cut, sand])
    await api.request(deleteStatusRoute, { params: { id }, query });
  await openSignedIn(page, reader.api, `/tasks/${moved.identifier}`);
  await expect(
    page.getByRole("region", { name: "Time in status" }).getByRole("listitem"),
  ).toHaveText([
    "a deleted statusunder 1 min",
    "a deleted statusunder 1 min",
    "Reviewunder 1 min",
  ]);
});

test("the day headings of Activity change after midnight without a reload", async ({
  page,
}) => {
  const { reader, task } = await seed();
  const created = await task("Light the beacon");
  const noon = new Date(created.createdAt);
  noon.setUTCHours(12, 0, 0, 0);
  await page.clock.install({ time: noon });
  await openSignedIn(page, reader.api, "/activity");
  const headings = page.getByRole("main").getByRole("heading", { level: 2 });
  await expect(headings.first()).toHaveText("Today");
  await page.clock.fastForward(day);
  await expect(headings.first()).toHaveText("Yesterday");
});
