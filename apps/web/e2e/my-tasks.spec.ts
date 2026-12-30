import {
  archiveTaskRoute,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  listEventsRoute,
  listStatusesRoute,
  type Priority,
  type Project,
  type StatusType,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

function suffix() {
  return uniqueSuffix();
}

async function statusOfType(api: Client, project: Project, type: StatusType) {
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = data.find((candidate) => candidate.type === type);
  if (status === undefined) throw new Error(`No ${type} status`);
  return status;
}

function tabs(page: Page) {
  return page.getByRole("navigation", { name: "My tasks" });
}

function headingBlock(page: Page) {
  return page
    .getByRole("heading", { name: "My tasks", level: 1 })
    .locator("xpath=..");
}

function rows(page: Page) {
  return page.getByRole("main").locator("[data-row]");
}

async function expectTab(page: Page, label: string, path: string) {
  await expect(page).toHaveURL(path);
  await expect(tabs(page).getByRole("link", { name: label })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(tabs(page).locator('[aria-current="page"]')).toHaveCount(1);
  await expect(headingBlock(page)).toHaveText("My tasks");
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "My tasks" }),
  ).toHaveAttribute("aria-current", "page");
}

test("Assigned shows every open task whose assignee or delegate the person is and says who works on a delegated one, Only what I hold narrows it by keyboard and back, and older addresses show everything", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const other = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const create = async (title: string, priority: Priority, body: object) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, priority, ...body },
      })
    ).task;
  const handedOn = await create(`Oil the gate ${suffix()}`, 1, {
    assigneeId: reader.user.id,
    delegateId: other.user.id,
  });
  const delegated = await create(`Paint the shed ${suffix()}`, 2, {
    assigneeId: other.user.id,
    delegateId: reader.user.id,
  });
  const assigned = await create(`Mend the fence ${suffix()}`, 3, {
    assigneeId: reader.user.id,
  });
  await create(`Sweep the yard ${suffix()}`, 1, {
    assigneeId: reader.user.id,
    statusId: done.id,
  });
  await openSignedIn(page, reader.api);
  await expectTab(page, "Assigned", "/my-tasks/assigned");

  const onlyHeld = page.getByRole("switch", { name: "Only what I hold" });
  const explanation =
    "Shows tasks assigned to you with no current delegate, plus tasks delegated to you.";
  const hint = page.getByText(explanation);
  const everything = [handedOn, delegated, assigned].map((t) => t.title);
  const held = [delegated, assigned].map((t) => t.title);
  const row = ({ identifier }: Task) =>
    page.getByRole("link", { name: identifier });
  const item = (task: Task) =>
    page.getByRole("listitem").filter({ has: row(task) });
  await expect(onlyHeld).not.toBeChecked();
  await expect(hint).toBeHidden();
  await expect(rows(page)).toContainText(everything);
  const toOther = `Delegated to ${other.user.displayName}`;
  await expect(item(handedOn)).toContainText(toOther);
  await expect(row(handedOn)).toHaveAccessibleDescription(
    new RegExp(`Held since \\w+day, .* ${toOther}$`),
  );
  await expect(item(delegated)).toContainText("Delegated to you");
  await expect(row(delegated)).toHaveAccessibleDescription(
    /Held since \w+day, .* Delegated to you$/,
  );
  await expect(item(assigned)).not.toContainText(/Delegate|Assignee/);
  await expect(row(assigned)).not.toHaveAccessibleDescription(
    /Delegate|Assignee/,
  );

  await tabs(page).getByRole("link", { name: "Activity" }).focus();
  await page.keyboard.press("Tab");
  await expect(onlyHeld).toBeFocused();
  await expect(hint).toBeVisible();
  await expect(onlyHeld).toHaveAccessibleDescription(explanation);
  await page.keyboard.press("Space");
  await expect(page).toHaveURL("/my-tasks/assigned?holder=me");
  await expect(onlyHeld).toBeChecked();
  await expect(onlyHeld).toBeFocused();
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page)).toContainText(held);
  await page.reload();
  await expect(onlyHeld).toBeChecked();
  await expect(hint).toBeVisible();
  await expect(rows(page)).toHaveCount(2);

  await onlyHeld.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(onlyHeld).not.toBeChecked();
  await expect(onlyHeld).toBeFocused();
  await expect(rows(page)).toHaveCount(3);
  await page.goBack();
  await expect(onlyHeld).toBeChecked();
  await expect(rows(page)).toHaveCount(2);

  await page.goto("/my-tasks/assigned?holder=any");
  await expect(onlyHeld).not.toBeChecked();
  await expect(rows(page)).toHaveCount(3);
});

test("at 390 pixels a task that the person delegates to an agent on its page stays in Assigned with the agent's name under its title", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const agent = await api.request(createAgentRoute, {
    body: { displayName: "Atlas", handle: `atlas-${suffix()}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Prune the hedge along the whole northern path ${suffix()}`,
      assigneeId: reader.user.id,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);
  const row = page.getByRole("link", { name: task.identifier });
  await row.click();
  await page.getByRole("button", { name: "Properties" }).click();
  await page.getByRole("button", { name: "Delegate to…" }).click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");
  const words = page
    .getByRole("listitem")
    .filter({ has: row })
    .getByText("Delegated to Atlas", { exact: true });
  await expect(words).toBeInViewport({ ratio: 1 });
  const [title, below] = await boxesOf(row, words);
  if (title === null || below === null) throw new Error("The row is not shown");
  expect(below.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  const onlyHeld = page.getByRole("switch", { name: "Only what I hold" });
  await expect(onlyHeld).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  await onlyHeld.click();
  await expect(page.getByText("No open tasks you hold")).toBeVisible();
  await onlyHeld.click();
  await expect(words).toBeVisible();
});

test("Created lists the tasks the person created, newest first and without groups, completed ones included", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const titles = [
    `Draft the agenda ${suffix()}`,
    `Book the room ${suffix()}`,
    `Send the invites ${suffix()}`,
  ];
  for (const title of titles) {
    await reader.api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
  }
  const [first] = titles;
  const { task: firstTask } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: `${first} again` },
  });
  await reader.api.request(updateTaskRoute, {
    params: { ref: firstTask.identifier },
    body: { statusId: done.id },
  });
  const { task: notMine } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Clean the oven ${suffix()}` },
  });
  await openSignedIn(page, reader.api);

  await tabs(page).getByRole("link", { name: "Created" }).click();
  await expectTab(page, "Created", "/my-tasks/created");
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page)).toContainText([
    `${first} again`,
    titles[2] ?? "",
    titles[1] ?? "",
    titles[0] ?? "",
  ]);
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: notMine.identifier }),
  ).toHaveCount(0);
});

test("Subscribed lists an open task once the person subscribes on its page, grouped by status type, and drops it once they unsubscribe", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const started = await statusOfType(api, project, "started");
  const title = `Tune the piano ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, statusId: started.id },
  });
  await openSignedIn(page, reader.api);

  await tabs(page).getByRole("link", { name: "Subscribed" }).click();
  await expectTab(page, "Subscribed", "/my-tasks/subscribed");
  await expect(
    page.getByText("No open tasks you're subscribed to"),
  ).toBeVisible();

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unsubscribe" })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await tabs(page).getByRole("link", { name: "Subscribed" }).click();
  const group = page.getByRole("region", { name: "In Progress", exact: true });
  await expect(
    group.getByRole("link", { name: task.identifier }),
  ).toContainText(title);

  await group.getByRole("link", { name: task.identifier }).click();
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(
    page.getByRole("button", { name: "Subscribe", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expectTab(page, "Subscribed", "/my-tasks/subscribed");
  await expect(page.getByRole("link", { name: task.identifier })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("No open tasks you're subscribed to"),
  ).toBeVisible();
});

test("Activity groups the tasks the person created, commented on or holds a changed status of under the date of their latest action, newest first, completed ones included", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const { task: created } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Plan the route ${suffix()}` },
  });
  const { task: commented } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Pack the snacks ${suffix()}` },
  });
  const { task: held } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Fill the tank ${suffix()}`,
      assigneeId: reader.user.id,
    },
  });
  const { task: untouched } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Wash the car ${suffix()}` },
  });
  const comment = await reader.api.request(createCommentRoute, {
    params: { ref: commented.identifier },
    body: { body: "I'll bring apples." },
  });
  const { task: completed } = await api.request(updateTaskRoute, {
    params: { ref: held.identifier },
    body: { statusId: done.id },
  });
  await openSignedIn(page, reader.api);

  await tabs(page).getByRole("link", { name: "Activity" }).click();
  await expectTab(page, "Activity", "/my-tasks/activity");
  const events = [
    { id: held.identifier, at: completed.updatedAt },
    { id: commented.identifier, at: comment.createdAt },
    { id: created.identifier, at: created.createdAt },
  ];
  const dates = await page.evaluate((events) => {
    const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
    return events.map(({ at }) => day.format(new Date(at)));
  }, events);
  const days = [...new Set(dates)];
  for (const day of days) {
    const group = page.getByRole("region", { name: day });
    await expect(group.getByRole("heading", { name: day })).toBeVisible();
    await expect(group.getByRole("listitem")).toContainText(
      events.filter((_, i) => dates[i] === day).map(({ id }) => id),
    );
  }
  await expect(page.getByRole("main").getByRole("listitem")).toContainText(
    events.map(({ id }) => id),
  );
  await expect(
    page.getByRole("link", { name: untouched.identifier }),
  ).toHaveCount(0);
});

test("the tabs are links in tab order: Tab and Shift+Tab move between them, Enter opens each as the current page, and each empty tab says what it lists", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await openSignedIn(page, reader.api);
  await expectTab(page, "Assigned", "/my-tasks/assigned");
  await expect(
    page.getByText("No open tasks assigned or delegated to you"),
  ).toBeVisible();

  await tabs(page).getByRole("link", { name: "Assigned" }).focus();
  const steps = [
    ["Created", "/my-tasks/created", "No tasks you created"],
    [
      "Subscribed",
      "/my-tasks/subscribed",
      "No open tasks you're subscribed to",
    ],
    ["Activity", "/my-tasks/activity", "No activity of yours yet"],
  ] as const;
  for (const [label, path, empty] of steps) {
    await page.keyboard.press("Tab");
    await expect(tabs(page).getByRole("link", { name: label })).toBeFocused();
    await page.keyboard.press("Enter");
    await expectTab(page, label, path);
    await expect(page.getByText(empty)).toBeVisible();
    await expect(tabs(page).getByRole("link", { name: label })).toBeFocused();
  }
  for (let press = 0; press < 3; press++) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(
    tabs(page).getByRole("link", { name: "Assigned" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expectTab(page, "Assigned", "/my-tasks/assigned");

  await page.getByRole("switch", { name: "Only what I hold" }).click();
  await expect(page.getByText("No open tasks you hold")).toBeVisible();
});

const day = 24 * 60 * 60 * 1000;

async function ownTeam() {
  const { api } = await workspace();
  const key = `W${suffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const reader = await newReader(api, project);
  const status = async (type: StatusType) =>
    (await statusOfType(api, project, type)).id;
  const give = async (title: string, type: StatusType, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          title,
          statusId: await status(type),
          assigneeId: reader.user.id,
          ...body,
        },
      })
    ).task;
  return { api, project, reader, give };
}

const waitingGroup = (page: Page) =>
  page.getByRole("region", { name: "Waiting for you", exact: true });

test("My tasks waits for Holder names and keeps the groups when the directory fails", async ({
  page,
  context,
}) => {
  const { project, reader, give } = await ownTeam();
  const task = await give("Paint the hull", "backlog");
  await reader.api.request(createViewPreferencesRoute, {
    body: {
      type: "user",
      viewType: "myTasks",
      preferences: { taskGrouping: "holder" },
    },
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await context.route("**/api/v1/actors?*", async (route) => {
    held.resolve();
    await release.promise;
    await route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: { type: "about:blank", title: "Forbidden", status: 403 },
    });
  });
  try {
    await openSignedIn(page, reader.api, `/teams/${project.key}`);
    await held.promise;
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "My tasks" })
      .click();
    await expect(headingBlock(page)).toBeVisible();
    await expect(page.getByText("Loading…", { exact: true })).toBeAttached();
    await expect(rows(page)).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "A former member" }),
    ).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(
    page.getByRole("region", { name: "…", exact: true }),
  ).toContainText(task.title);
  await expect(
    page.getByRole("heading", { name: "A former member" }),
  ).toHaveCount(0);
});

for (const width of [1280, 390])
  test(`Assigned starts with the tasks that wait for the person, the keys work across its groups, and the group goes with its last task at ${width} px`, async ({
    page,
  }) => {
    const { api, reader, give } = await ownTeam();
    const oldest = await give("Count the buoys", "unstarted", { priority: 4 });
    const newer = await give("Mend the net", "started", { priority: 1 });
    const blocker = await give("Order the rope", "unstarted", {
      assigneeId: null,
    });
    const blocked = await give("Splice the rope", "unstarted", {
      blockedBy: [blocker.id],
    });
    const backlog = await give("Paint the hull", "backlog");
    const closed = await give("Sweep the quay", "completed");
    const archived = await give("Test the horn", "unstarted");
    await api.request(archiveTaskRoute, {
      params: { ref: archived.identifier },
    });
    const display = (preferences: object) =>
      reader.api.request(createViewPreferencesRoute, {
        body: { type: "user", viewType: "myTasks", preferences } as never,
      });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
    await openSignedIn(page, reader.api);
    const group = waitingGroup(page);
    const heading = group.getByRole("heading", { level: 2 });
    const row = ({ identifier }: Task) =>
      page.getByRole("main").getByRole("link", { name: identifier });
    const below = [blocked, backlog, closed];

    for (const preferences of [
      { taskGrouping: "statusType", viewOrdering: "priority" },
      { taskGrouping: "priority", orderByTimeInStatus: true },
      { taskGrouping: "none", viewOrdering: "dateCreated" },
      { taskGrouping: "holder" },
    ]) {
      await display({ showCompletedTasks: "all", ...preferences });
      await page.reload();
      await expect(heading).toHaveText(/^Waiting for you2 · oldest [23] days$/);
      await expect(group.locator("[data-row]")).toContainText([
        oldest.title,
        newer.title,
      ]);
      await expect(rows(page)).toHaveCount(5);
      for (const task of below) await expect(row(task)).toHaveCount(1);
      await expect(row(archived)).toHaveCount(0);
      if (preferences.taskGrouping === "holder")
        await expect(
          page.getByRole("region", {
            name: reader.user.displayName,
            exact: true,
          }),
        ).toContainText(backlog.title);
    }
    await expectNoHorizontalScroll(page);
    await display({ showCompletedTasks: "none", taskGrouping: "statusType" });
    await page.reload();
    await expect(rows(page)).toHaveCount(4);
    await expect(row(closed)).toHaveCount(0);

    await row(oldest).focus();
    await page.keyboard.press("j");
    await expect(row(newer)).toBeFocused();
    await page.keyboard.press("j");
    await expect(row(blocked)).toBeFocused();
    await page.keyboard.press("k");
    await page.keyboard.press("Space");
    const peek = page.getByRole("dialog", {
      name: `Peek at ${newer.identifier}`,
    });
    await expect(peek).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(peek).toHaveCount(0);
    await expect(row(newer)).toBeFocused();
    await page.keyboard.press("Shift+ArrowDown");
    await expect(page.locator("main li[data-selected]")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.locator("main li[data-selected]")).toHaveCount(0);

    const choose = async (name: string) => {
      await page.keyboard.press("s");
      await page.getByRole("menuitem", { name }).click();
    };
    await row(oldest).focus();
    await choose("In Progress");
    await expect(heading).toHaveText(/^Waiting for you1 · oldest [23] days$/);
    await expect(
      page
        .getByRole("region", { name: "In Progress", exact: true })
        .getByRole("link", { name: oldest.identifier }),
    ).toBeFocused();
    await row(newer).focus();
    await choose("Done");
    await expect(group).toHaveCount(0);
    await expect(row(newer)).toHaveCount(0);
    await expect(row(oldest)).toBeFocused();
    await choose("Done");
    await expect(row(oldest)).toHaveCount(0);
    await expect(row(blocked)).toBeFocused();
  });

test("a task that somebody hands over shows in Waiting for you within one reading, also when the list of changes names nothing", async ({
  page,
}) => {
  const { api, reader, give } = await ownTeam();
  const task = await give("Polish the brass", "started", { assigneeId: null });
  const { lastSeq } = await reader.api.request(listEventsRoute, {
    query: { after: Number.MAX_SAFE_INTEGER, changesOnly: "true" },
  });
  const firstCheck = Promise.withResolvers<void>();
  await page.route("**/api/v1/events?*", async (route) => {
    await firstCheck.promise;
    await route.fulfill({ json: { data: [], lastSeq, changed: false } });
  });
  await page.clock.install();
  await openSignedIn(page, reader.api);
  await expect(
    page.getByText("No open tasks assigned or delegated to you"),
  ).toBeVisible();
  const previousRead = Promise.all(
    ["holder", "assignee", "delegate"].map(async (field) => {
      const response = await page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/v1/tasks" &&
          url.searchParams.get(field) === "me"
        );
      });
      expect(await response.finished()).toBeNull();
    }),
  );
  firstCheck.resolve();
  await previousRead;
  await api.request(updateTaskRoute, {
    params: { ref: task.identifier },
    body: { assigneeId: reader.user.id },
  });
  await page.clock.fastForward(30_000);
  await expect(waitingGroup(page).getByRole("listitem")).toContainText([
    task.title,
  ]);
});

test("setting a task to a finished status by key focuses the next row, or the one before when there is no next one", async ({
  page,
}) => {
  const { reader, give } = await ownTeam();
  const first = await give("First active", "started", { priority: 1 });
  const second = await give("Second active", "started", { priority: 2 });
  const third = await give("Third todo", "unstarted", { priority: 3 });
  const fourth = await give("Fourth todo", "unstarted", { priority: 4 });
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  const linkOf = (id: string) =>
    page.getByRole("main").getByRole("link", { name: id });
  await expect(linkOf(first.identifier)).toBeVisible();

  let hold: PromiseWithResolvers<void> | null = null;
  await page.route("**/api/v1/tasks?*", async (route) => {
    if (hold) await hold.promise;
    await route.continue();
  });

  const finish = async (gone: string, next: string) => {
    hold = Promise.withResolvers<void>();
    try {
      await page.keyboard.press("s");
      await page
        .getByRole("menuitem", { name: "Done", exact: true })
        .press("Enter");
      await expect(linkOf(gone)).toHaveCount(0);
      await expect(linkOf(next)).toBeFocused();
    } finally {
      hold.resolve();
      hold = null;
    }
    await expect(linkOf(next)).toBeFocused();
  };

  await linkOf(first.identifier).focus();
  await finish(first.identifier, second.identifier);
  await finish(second.identifier, third.identifier);
  await linkOf(fourth.identifier).focus();
  await finish(fourth.identifier, third.identifier);
});

test("an open Display menu stays open with its focus when a tab finishes loading", async ({
  page,
}) => {
  const { reader, give } = await ownTeam();
  await give("Assigned task", "started");
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  await expect(rows(page)).toHaveCount(1);

  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks?*", async (route) => {
    if (new URL(route.request().url()).searchParams.has("creator"))
      await release.promise;
    await route.continue();
  });

  try {
    await tabs(page).getByRole("link", { name: "Created" }).click();
    await page.getByRole("button", { name: "Display options" }).click();
    const priority = page
      .getByRole("group", { name: "Grouping" })
      .getByRole("menuitemradio", { name: "Priority" });
    await priority.focus();
    await expect(priority).toBeFocused();
  } finally {
    release.resolve();
  }

  await expectTab(page, "Created", "/my-tasks/created");
  await expect(page.getByText("No tasks you created")).toBeVisible();
  await expect(
    page
      .getByRole("group", { name: "Grouping" })
      .getByRole("menuitemradio", { name: "Priority" }),
  ).toBeFocused();
});

test("a trailing slash on a My tasks tab still selects that tab and uses its Display options", async ({
  page,
}) => {
  const { reader } = await ownTeam();
  await reader.api.request(createViewPreferencesRoute, {
    body: {
      type: "user",
      viewType: "myTasksCreatedByMe",
      preferences: { taskGrouping: "priority" },
    },
  });
  await openSignedIn(page, reader.api, "/my-tasks/created/");
  await expect(
    tabs(page).getByRole("link", { name: "Created" }),
  ).toHaveAttribute("aria-current", "page");
  await expect(headingBlock(page)).toHaveText("My tasks");
  await page.getByRole("button", { name: "Display options" }).click();
  await expect(
    page
      .getByRole("group", { name: "Grouping" })
      .getByRole("menuitemradio", { name: "Priority" }),
  ).toBeChecked();
  const saved = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes("/api/v1/view-preferences"),
  );
  await page
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "Status" })
    .click();
  expect((await saved).postDataJSON()).toMatchObject({
    viewType: "myTasksCreatedByMe",
  });
});
