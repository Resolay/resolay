import {
  archiveOutcomeRoute,
  type CreateTask,
  createAgentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  listTasksRoute,
  setProjectMemberRoute,
  type Task,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { confirmConversion } from "./input-method.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

async function team() {
  const { api } = await workspace();
  const newProject = (name: string) => {
    const key = `R${uniqueSuffix().toUpperCase()}`;
    return api.request(createProjectRoute, {
      body: { key, name: `${name} ${key}`, visibility: "private" },
    });
  };
  const project = await newProject("Relations");
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusId = (name: string) => {
    const status = statuses.find((each) => each.name === name);
    if (!status) throw new Error(`The team has no status ${name}`);
    return status.id;
  };
  const newTask = async (
    title: string,
    fields: Omit<Partial<CreateTask>, "title"> = {},
  ) => {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title, ...fields },
    });
    return task;
  };
  const graphOf = async (task: Task) =>
    (
      await api.request(getTaskRoute, {
        params: { ref: task.id },
        query: { include: "graph" },
      })
    ).graph?.edges;
  const childrenOf = async (task: Task) =>
    (
      await api.request(listTasksRoute, {
        query: { parent: task.identifier, sort: "createdAt" },
      })
    ).data;
  return {
    api,
    newProject,
    project,
    reader,
    statusId,
    newTask,
    graphOf,
    childrenOf,
  };
}

function parts(page: Page) {
  const section = page.getByRole("region", { name: "Relations" });
  const list = (name: string) =>
    section.getByRole("list", { name, exact: true });
  return {
    section,
    subtasks: list("Sub-tasks"),
    blockedBy: list("Blocked by"),
    blocks: list("Blocks"),
    add: section.getByRole("button", { name: "Add sub-task" }),
    addBlocker: section.getByRole("button", { name: "Add blocker" }),
    field: section.getByRole("textbox", { name: "Sub-task title" }),
    again: section.getByRole("button", { name: "Add again" }),
    actions: page.getByRole("button", { name: "Task actions" }),
    picker: page.getByRole("dialog").getByRole("combobox"),
  };
}

async function open(page: Page, task: Task) {
  await page.goto(`/tasks/${task.identifier}`);
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    task.title,
  );
  return parts(page);
}

async function chooseTask(page: Page, task: Task) {
  await parts(page).picker.fill(task.identifier);
  await expect(
    page.getByRole("option", { name: `${task.identifier} ${task.title}` }),
  ).toHaveAttribute("aria-selected", "true");
}

test("a task links to its parent and lists its sub-tasks with status, assignee and how many of the readable ones are finished, hidden ones included", async ({
  page,
}) => {
  const { newProject, newTask, reader, statusId } = await team();
  const elsewhere = await newProject("Closed");
  const parent = await newTask("Plan the orchard");
  const task = await newTask("Plant the trees", { parentId: parent.id });
  const parentId = task.id;
  const assigneeId = reader.user.id;
  const dig = await newTask("Dig", { parentId, assigneeId });
  const buy = await newTask("Buy", { parentId, statusId: statusId("Done") });
  await newTask("Water", { parentId, statusId: statusId("Canceled") });
  await newTask("Stake", { parentId, statusId: statusId("Todo") });
  const secret = await newTask("Out of sight", {
    parentId,
    projectId: elsewhere.id,
  });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);

  await expect(
    shown.section.getByRole("heading", { name: "Sub-tasks 2 of 4" }),
  ).toBeVisible();
  await expect(shown.subtasks.getByRole("listitem")).toHaveCount(5);
  await expect(shown.subtasks.getByRole("link")).toHaveCount(4);
  await expect(
    shown.subtasks.getByRole("listitem").filter({ hasText: "cannot see" }),
  ).toHaveText("A task you cannot see");
  await expect(page.getByRole("main")).not.toContainText(secret.title);
  await expect(
    shown.subtasks.getByRole("link", { name: buy.identifier }),
  ).toHaveAccessibleName(`Done ${buy.identifier} Buy Unassigned`);
  const link = shown.subtasks.getByRole("link", { name: dig.identifier });
  await expect(link).toHaveAccessibleName(
    `Backlog ${dig.identifier} Dig ${reader.user.displayName}`,
  );
  await expect(link.locator("[data-status-type=backlog]")).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(`/tasks/${dig.identifier}`);
  await expect(
    page.getByRole("paragraph").filter({ hasText: "Sub-task of" }),
  ).toHaveText(`Sub-task of Open ${task.identifier} Plant the trees`);
  await expect(shown.subtasks).toHaveCount(0);
  await expect(shown.section.getByRole("heading")).toHaveCount(0);
  await expect(shown.add).toBeVisible();
  await page.getByRole("link", { name: "Plant the trees" }).click();
  await expect(page).toHaveURL(`/tasks/${task.identifier}`);
});

test("the heading of sub-tasks that the reader cannot open has no progress", async ({
  page,
}) => {
  const { newProject, newTask, reader } = await team();
  const elsewhere = await newProject("Closed");
  const task = await newTask("Mend the fence");
  await newTask("Out of sight", {
    parentId: task.id,
    projectId: elsewhere.id,
  });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await expect(shown.subtasks.getByRole("listitem")).toHaveText([
    "A task you cannot see",
  ]);
  await expect(shown.section.getByRole("heading")).toHaveText(["Sub-tasks"]);
});

test("sub-tasks are added one after another with the team, priority, project and own assignment of the parent, and without its labels", async ({
  page,
}) => {
  const { api, project, newTask, reader, childrenOf } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Harvest ${project.key}`, leadTeamId: project.id },
  });
  const label = await api.request(createLabelRoute, {
    body: {
      name: `Fruit ${project.key}`,
      color: "#aa3300",
      projectId: project.id,
    },
  });
  const task = await newTask("Pick the apples", {
    labelIds: [label.id],
    priority: 2,
    outcomeId: outcome.id,
    assigneeId: reader.user.id,
  });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);

  await shown.add.click();
  await expect(shown.field).toBeFocused();
  await shown.field.fill("Bring ladders");
  await confirmConversion(shown.field);
  await shown.field.press("Enter");
  await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
  await expect(shown.field).toHaveValue("");
  await expect(shown.field).toBeFocused();
  await page.keyboard.type("Bring baskets");
  await shown.add.click();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(2);
  await expect(shown.field).toHaveValue("");
  await expect(shown.field).toBeFocused();
  await page.keyboard.type("Never saved");
  await page.keyboard.press("Escape");
  await expect(shown.field).toHaveCount(0);
  await expect(shown.add).toBeFocused();

  const fresh = await newTask("Compared");
  const children = await childrenOf(task);
  expect(children.map(({ title }) => title)).toEqual([
    "Bring ladders",
    "Bring baskets",
  ]);
  for (const child of children) {
    expect(child).toMatchObject({
      projectId: project.id,
      priority: 2,
      outcomeId: outcome.id,
      assigneeId: reader.user.id,
      statusId: fresh.statusId,
      labelIds: [],
    });
  }
});

test("a sub-task of a task that somebody else owns starts without an assignee", async ({
  page,
}) => {
  const { api, project, newTask, reader, childrenOf } = await team();
  const owner = await newReader(api, project);
  const task = await newTask("Press the cider", { assigneeId: owner.user.id });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await expect(shown.add).toBeVisible();
  await expect(shown.addBlocker).toBeVisible();
  await shown.add.click();
  await shown.field.fill("Clean the press");
  await shown.field.press("Enter");
  await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
  expect((await childrenOf(task))[0]?.assigneeId).toBeNull();
});

test("a refused sub-task is shown with the reason beside the next title, and is discarded on request", async ({
  page,
}) => {
  const { newTask, reader } = await team();
  const task = await newTask("Prune the vines");
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await expect(shown.add).toBeVisible();
  await expect(shown.addBlocker).toBeVisible();
  await shown.add.click();
  await shown.field.fill("Sharpen the shears");
  await page.route("**/api/v1/tasks", (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/problem+json",
      json: {
        type: "urn:resolay:problem:forbidden",
        title: "Not allowed here",
        status: 403,
      },
    }),
  );
  await shown.field.press("Enter");
  await expect(shown.section.getByRole("alert")).toHaveText(
    "Sharpen the shears: Not allowed here",
  );
  await expect(shown.field).toHaveValue("");
  await shown.field.fill("Oil the shears");
  await shown.section.getByRole("button", { name: "Discard" }).click();
  await expect(shown.section.getByRole("alert")).toHaveCount(0);
  await expect(shown.section).not.toContainText("Sharpen the shears");
  await expect(shown.field).toHaveValue("Oil the shears");
  await expect(shown.field).toBeFocused();
});

test("sub-tasks typed one after another keep every letter, are sent in turn and saved in the order typed", async ({
  page,
}) => {
  const { newTask, reader, childrenOf } = await team();
  const task = await newTask("Test the layout");
  const titles = ["Sketch two layouts", "Check the contrast", "Announce it"];
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const sent: string[] = [];
  const saved: string[] = [];
  let waiting = 0;
  let together = 0;
  await page.route("**/api/v1/tasks", async (route) => {
    const { title } = route.request().postDataJSON();
    sent.push(title);
    together = Math.max(together, ++waiting);
    arrived.resolve();
    await held.promise;
    const response = await route.fetch();
    waiting -= 1;
    saved.push(title);
    await route.fulfill({ response });
  });
  await shown.add.click();
  for (const title of titles) {
    await page.keyboard.type(title, { delay: 70 });
    await page.keyboard.press("Enter");
  }
  await page.keyboard.type("Not yet", { delay: 70 });
  await arrived.promise;
  await expect(shown.field).toHaveValue("Not yet");
  expect(sent).toEqual(titles.slice(0, 1));
  held.resolve();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(3);
  expect(saved).toEqual(titles);
  expect(together).toBe(1);
  expect((await childrenOf(task)).map(({ title }) => title)).toEqual(titles);
  await expect(shown.field).toHaveValue("Not yet");
  await expect(shown.field).toBeFocused();
});

test("when the first of two sub-tasks is refused, the second is saved, and the first is still there after leaving the page", async ({
  page,
}) => {
  const { newTask, reader, childrenOf } = await team();
  const task = await newTask("Clean the well");
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const keys: (string | undefined)[] = [];
  let refusals = 1;
  await page.route("**/api/v1/tasks", async (route) => {
    const { title } = route.request().postDataJSON();
    if (title === "Lower the bucket")
      keys.push(route.request().headers()["idempotency-key"]);
    if (refusals-- > 0)
      await route.fulfill({ status: 500, body: "server error" });
    else await route.fallback();
  });
  await shown.add.click();
  for (const title of ["Lower the bucket", "Raise the bucket"]) {
    await page.keyboard.type(title, { delay: 70 });
    await page.keyboard.press("Enter");
  }
  await expect(shown.subtasks.getByRole("link")).toHaveText(/Raise the bucket/);
  await expect(shown.section.getByRole("alert")).toHaveCount(1);
  await shown.subtasks.getByRole("link").click();
  await expect(page.getByText("Sub-task of")).toBeVisible();
  await expect(shown.section.getByRole("alert")).toHaveCount(0);
  await page.goBack();
  await expect(shown.section).toContainText("Lower the bucket");
  await shown.again.click();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(2);
  await expect(shown.section.getByRole("alert")).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
  expect(await childrenOf(task)).toHaveLength(2);
});

for (const meanwhile of ["the parent changed", "an equal title was added"]) {
  test(`a sub-task whose answer was lost shows its title, and a repeat adds nothing, also when ${meanwhile}`, async ({
    page,
  }) => {
    const { newTask, reader, childrenOf } = await team();
    const task = await newTask("Prune the vines");
    await installApiSession(page, reader.api);
    const shown = await open(page, task);
    await shown.add.click();
    await shown.field.fill("Sharpen the shears");
    await page.route("**/api/v1/tasks", async (route) => {
      await route.fetch();
      await route.abort();
    });
    await shown.field.press("Enter");
    await expect(shown.section.getByRole("alert")).toContainText("offline");
    await expect(shown.section).toContainText("Sharpen the shears");
    expect(await childrenOf(task)).toHaveLength(1);

    await page.unroute("**/api/v1/tasks");
    await page.evaluate("window.dispatchEvent(new Event('online'))");
    if (meanwhile === "the parent changed") {
      await page.getByRole("button", { name: /^Priority: / }).click();
      await page.getByRole("menuitem", { name: "High" }).click();
      await expect(
        page.getByRole("button", { name: "Priority: High" }),
      ).toBeVisible();
    } else {
      await shown.field.fill("Sharpen the shears");
      await shown.field.press("Enter");
      await expect(shown.subtasks.getByRole("link")).toHaveCount(2);
      await expect(shown.section.getByRole("alert")).toHaveCount(1);
    }
    const count = (await childrenOf(task)).length;
    expect(count).toBe(meanwhile === "the parent changed" ? 1 : 2);
    const again = answered(page, "POST", /\/tasks$/);
    await shown.again.click();
    expect((await again).headers()["idempotency-replayed"]).toBe("true");
    await expect(shown.section.getByRole("alert")).toHaveCount(0);
    await expect(shown.subtasks.getByRole("link")).toHaveCount(count);
    await expect(shown.field).toHaveValue("");
    expect(await childrenOf(task)).toHaveLength(count);
  });
}

test("a sub-task that waits takes the team and priority that its parent has when its turn comes", async ({
  page,
}) => {
  const { api, newProject, newTask, reader, childrenOf } = await team();
  const target = await newProject("Target");
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const task = await newTask("Move the hives", { priority: 1 });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const created = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    const response = await route.fetch();
    created.resolve();
    await held.promise;
    await route.fulfill({ response });
  });
  await shown.add.click();
  for (const title of ["Smoke the hives", "Strap the hives"]) {
    await page.keyboard.type(title);
    await page.keyboard.press("Enter");
  }
  await created.promise;
  await page.getByRole("button", { name: "Priority: Urgent" }).click();
  await page.getByRole("menuitem", { name: "Medium" }).click();
  await page.getByRole("button", { name: "Priority: Medium" }).waitFor();
  await shown.actions.click();
  await page.getByRole("menuitem", { name: "Move to team…" }).click();
  await page.getByLabel("Team", { exact: true }).selectOption(target.id);
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  held.resolve();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(2);
  const [first, second] = await childrenOf(task);
  expect(first).toMatchObject({ title: "Smoke the hives", priority: 1 });
  expect(second).toMatchObject({ projectId: target.id, priority: 3 });
});

test("a sub-task that is saved late leaves the next title that is being typed", async ({
  page,
}) => {
  const { newTask, reader } = await team();
  const task = await newTask("Turn the hay");
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    arrived.resolve();
    await held.promise;
    await route.fallback();
  });
  await shown.add.click();
  await shown.field.fill("Rake the north side");
  await shown.field.press("Enter");
  await arrived.promise;
  await shown.field.press("Escape");
  await shown.add.click();
  await shown.field.fill("Rake the south side");
  held.resolve();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
  await expect(shown.field).toHaveValue("Rake the south side");
});

test("a sub-task of a task in an archived project is refused once with its title shown, and is then added without the project", async ({
  page,
}) => {
  const { api, project, newTask, reader, childrenOf } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: `Past ${project.key}`, leadTeamId: project.id },
  });
  const task = await newTask("Store the hay", { outcomeId: outcome.id });
  await api.request(archiveOutcomeRoute, { params: { id: outcome.id } });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const keys = new Set<string | undefined>();
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === createTaskRoute.path
    ) {
      keys.add(request.headers()["idempotency-key"]);
    }
  });
  await shown.add.click();
  await shown.field.fill("Sweep the barn");
  await shown.field.press("Enter");
  await expect(shown.section.getByRole("alert")).toHaveText(
    "Sweep the barn: The project is archived",
  );
  await expect(shown.section).toContainText("Sweep the barn");
  await shown.again.click();
  await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
  await expect(shown.field).toHaveValue("");
  expect(keys.size).toBe(2);
  expect(await childrenOf(task)).toMatchObject([
    { title: "Sweep the barn", outcomeId: null },
  ]);
});

test("a right-click on a found task chooses nothing, and Enter still chooses it", async ({
  page,
}) => {
  const { newTask, reader, graphOf } = await team();
  const parent = await newTask("Keep the bees");
  const task = await newTask("Build a hive");
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await shown.actions.click();
  await page.getByRole("menuitem", { name: "Set parent…" }).click();
  await chooseTask(page, parent);
  await page
    .getByRole("option", { name: parent.identifier })
    .click({ button: "right" });
  await expect(page.getByRole("dialog")).toHaveCount(1);
  expect(await graphOf(task)).toEqual([]);
  await shown.picker.press("Enter");
  await expect(page.getByRole("link", { name: parent.title })).toBeVisible();
});

test("blockers and blocked tasks are links with their status, finished ones are struck through, and only a visible one can be removed", async ({
  page,
}) => {
  const { newProject, newTask, reader, statusId, graphOf } = await team();
  const elsewhere = await newProject("Closed");
  const open1 = await newTask("Mend the pump");
  const done = await newTask("Order the pipe", { statusId: statusId("Done") });
  const secret = await newTask("Out of sight", { projectId: elsewhere.id });
  const waiting = await newTask("Fill the pond");
  const task = await newTask("Lay the pipe", {
    blockedBy: [open1.id, done.id, secret.id],
    blocks: [waiting.id],
  });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);

  const blocker = shown.blockedBy.getByRole("link", { name: open1.identifier });
  const finished = shown.blockedBy.getByRole("link", { name: done.identifier });
  await expect(blocker).toHaveAccessibleName(
    `Open ${open1.identifier} Mend the pump Unassigned`,
  );
  await expect(finished).toHaveAccessibleName(
    `Finished ${done.identifier} Order the pipe Unassigned`,
  );
  await expect(finished.locator("[data-status-type=completed]")).toBeVisible();
  await expect(finished.getByText(done.title)).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(blocker.getByText(open1.title)).toHaveCSS(
    "text-decoration-line",
    "none",
  );
  await expect(shown.blockedBy.getByRole("listitem")).toHaveCount(3);
  await expect(shown.blockedBy.getByRole("button")).toHaveCount(2);
  await expect(shown.blocks.getByRole("link")).toHaveAccessibleName(
    `Open ${waiting.identifier} Fill the pond Unassigned`,
  );

  await shown.blockedBy
    .getByRole("button", { name: `Remove ${open1.identifier}` })
    .click();
  await expect(blocker).toHaveCount(0);
  await shown.blocks
    .getByRole("button", { name: `Remove ${waiting.identifier}` })
    .click();
  await expect(shown.blocks).toHaveCount(0);
  await expect(shown.section).toBeFocused();
  expect(await graphOf(task)).toHaveLength(2);
});

test("blockers and blocked tasks name who holds them now, as sub-tasks do", async ({
  page,
}) => {
  const { api, project, newTask, reader } = await team();
  const tag = uniqueSuffix();
  const agent = await api.request(createAgentRoute, {
    body: { displayName: `Maple ${tag}`, handle: `maple-${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const mine = { assigneeId: reader.user.id };
  const held = { ...mine, delegateId: agent.id };
  const blocker = await newTask("Sand the frame", held);
  const waiting = await newTask("Varnish the frame", held);
  const task = await newTask("Hang the frame", {
    ...mine,
    blockedBy: [blocker.id],
    blocks: [waiting.id],
  });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await expect(shown.blockedBy.getByRole("link")).toHaveAccessibleName(
    `Open ${blocker.identifier} Sand the frame Delegated to ${agent.displayName}`,
  );
  await expect(shown.blocks.getByRole("link")).toHaveAccessibleName(
    `Open ${waiting.identifier} Varnish the frame Delegated to ${agent.displayName}`,
  );
});

test("a choice that would close a loop says so in one sentence and changes nothing", async ({
  page,
}) => {
  const { newTask, reader, graphOf } = await team();
  const child = await newTask("Cut the boards");
  const task = await newTask("Build the shed", { blockedBy: [child.id] });
  const inside = await newTask("Hang the door", { parentId: task.id });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const before = await graphOf(task);
  for (const [name, choice, sentence] of [
    ["Add blocked task…", child, "These tasks would wait for each other."],
    ["Set parent…", inside, "These tasks would contain each other."],
  ] as const) {
    await shown.actions.click();
    await page.getByRole("menuitem", { name }).click();
    await chooseTask(page, choice);
    const answer = answered(page, "PATCH", /\/tasks\//);
    await page.keyboard.press("Enter");
    expect((await answer).status()).toBe(409);
    await expect(page.getByRole("alert")).toHaveText(sentence);
    await expect(shown.actions).toBeFocused();
  }
  expect(await graphOf(task)).toEqual(before);
});

test("by keyboard alone a parent, a blocker, a blocked task and a sub-task are added and removed, and focus stays on the page", async ({
  page,
}) => {
  const { newTask, reader, graphOf } = await team();
  const parent = await newTask("Open the market");
  const blocker = await newTask("Rent the stall");
  const secondBlocker = await newTask("Fetch the jars");
  const blocked = await newTask("Sell the honey");
  const task = await newTask("Set up the stall");
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const command = async (typed: string, name: string) => {
    await page.keyboard.press("Control+k");
    await expect(
      page.getByRole("dialog", { name: "Command menu" }),
    ).toBeVisible();
    await page.keyboard.type(typed);
    await expect(page.getByRole("option", { selected: true })).toHaveText(name);
    await page.keyboard.press("Enter");
  };
  await page.keyboard.press("Control+k");
  const groups = page.getByRole("dialog").getByRole("group");
  await expect(groups.nth(0)).toHaveAccessibleName(task.identifier);
  await expect(groups.nth(2)).toHaveAccessibleName("Relations");
  await expect(groups.nth(2).getByRole("option")).toHaveText([
    "Set parent…",
    "Add blocker…",
    "Add blocked task…",
    "Add related task…",
    "Mark as duplicate of…",
  ]);
  await expect(page.getByRole("option", { selected: true })).toHaveText(
    "Rename task",
  );
  await page.keyboard.press("Escape");
  for (const [typed, name, choice] of [
    ["set parent", "Set parent…", parent],
    ["add blocker", "Add blocker…", blocker],
    ["add blocked", "Add blocked task…", blocked],
  ] as const) {
    await command(typed, name);
    await expect(
      page.getByRole("dialog", { name: name.replace("…", "") }),
    ).toBeVisible();
    await expect(shown.picker).toBeFocused();
    await expect(shown.picker).toHaveAttribute("placeholder", name);
    await page.keyboard.type(choice.identifier);
    await expect(page.getByRole("option", { selected: true })).toHaveText(
      `${choice.identifier}${choice.title}`,
    );
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toContainText(choice.title);
    await expect(shown.actions).toBeFocused();
  }
  expect(await graphOf(task)).toHaveLength(3);

  await command("remove parent", "Remove parent");
  await expect(page.getByText("Sub-task of")).toHaveCount(0);
  await expect(page.locator(":focus")).toBeVisible();

  await shown.add.focus();
  await page.keyboard.press("Enter");
  await expect(shown.field).toBeFocused();
  await page.keyboard.type("Paint the sign");
  await page.keyboard.press("Enter");
  await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(shown.add).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(shown.addBlocker).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Add blocker" })).toBeVisible();
  await expect(shown.picker).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(shown.addBlocker).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.type(secondBlocker.identifier);
  await expect(page.getByRole("option", { selected: true })).toHaveText(
    `${secondBlocker.identifier}${secondBlocker.title}`,
  );
  await page.keyboard.press("Enter");
  await expect(shown.blockedBy.getByRole("link")).toHaveCount(2);
  await expect(shown.addBlocker).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(
    shown.blockedBy.getByRole("button", { name: /^Remove / }).first(),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(shown.blockedBy.getByRole("link")).toHaveCount(1);
  await expect(shown.section).toBeFocused();
  expect(await graphOf(task)).toHaveLength(3);
});

test.describe("at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("relations are set from the task menu, long titles wrap, and a dependency is removed on its row", async ({
    page,
  }) => {
    const { newTask, reader, graphOf } = await team();
    const long = "WithoutAnyBreak".repeat(8);
    const parent = await newTask(`Parent ${long}`, {
      assigneeId: reader.user.id,
    });
    const blocker = await newTask(`Blocker ${long}`, {
      assigneeId: reader.user.id,
    });
    const task = await newTask("Clear the path");
    await installApiSession(page, reader.api);
    const shown = await open(page, task);
    await shown.actions.tap();
    await page.getByRole("menuitem", { name: "Set parent…" }).tap();
    await shown.picker.fill(parent.identifier);
    await page.getByRole("option", { name: parent.identifier }).tap();
    await expect(
      page.getByRole("main").getByRole("link", { name: parent.title }),
    ).toBeVisible();
    await expect(shown.addBlocker).toBeVisible();
    await shown.addBlocker.tap();
    await shown.picker.fill(blocker.identifier);
    await page.getByRole("option", { name: blocker.identifier }).tap();
    await expect(
      page.getByRole("main").getByRole("link", { name: blocker.title }),
    ).toBeVisible();
    await shown.add.tap();
    await shown.field.fill(`Child ${long}`);
    await shown.add.tap();
    await expect(shown.subtasks.getByRole("link")).toHaveCount(1);
    await expect(shown.field).toBeFocused();
    await expect(shown.field).toHaveValue("");
    await shown.add.tap();
    await expect(shown.field).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    const remove = shown.blockedBy.getByRole("button", { name: /^Remove / });
    await expect(remove).toBeInViewport({ ratio: 1 });
    await remove.tap();
    await expect(shown.blockedBy).toHaveCount(0);
    await shown.actions.tap();
    await page.getByRole("menuitem", { name: "Remove parent" }).tap();
    await expect(page.getByText("Sub-task of")).toHaveCount(0);
    expect(await graphOf(task)).toHaveLength(1);
  });
});

test("at 390 pixels an assignee with a long unbroken name stays inside the row, clear of the remove control", async ({
  page,
}) => {
  const { api, project, newTask, reader } = await team();
  const suffix = uniqueSuffix(8);
  const owner = await joinByInvite(api, {
    email: `long-${suffix}@example.test`,
    password: passphrases.reader,
    handle: `long-${suffix}`,
    displayName: "W".repeat(100),
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: owner.id },
    body: { role: "member" },
  });
  const blocker = await newTask("Mix the lime", { assigneeId: owner.id });
  const task = await newTask("Paint the wall", { blockedBy: [blocker.id] });
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  const link = shown.blockedBy.getByRole("link");
  await expect(link).toContainText(owner.displayName);
  expect(
    await link.evaluate((row) => row.scrollWidth - row.clientWidth),
  ).toBeLessThanOrEqual(0);
  await expect(shown.blockedBy.getByRole("button")).toBeInViewport({
    ratio: 1,
  });
  await expectNoHorizontalScroll(page);
});

test("offline the lists stay and every control for them is gone, and a sub-task that is being typed is kept", async ({
  page,
  context,
}) => {
  const { newTask, reader } = await team();
  const blocker = await newTask("Fix the gate");
  const task = await newTask("Move the sheep", { blockedBy: [blocker.id] });
  await newTask("Call the dog", { parentId: task.id });
  await installApiSession(page, reader.api);
  const shown = await open(page, task);
  await expect(shown.add).toBeVisible();
  await expect(shown.addBlocker).toBeVisible();
  await shown.add.click();
  await shown.field.fill("Count them");
  await setWorkerOffline(context, true);
  await expect(shown.section.getByRole("button")).toHaveCount(0);
  await expect(shown.section.getByRole("link")).toHaveCount(2);
  await shown.field.press("Enter");
  await expect(shown.section.getByRole("alert")).toContainText("offline");
  await expect(shown.section).toContainText("Count them");
  await shown.actions.click();
  await expect(
    page.getByRole("menuitem", { name: "Archive task" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: /parent|block/ }),
  ).toHaveCount(0);
  await setWorkerOffline(context, false);
});

test("a task with more related tasks than the answer holds says so", async ({
  page,
  context,
}) => {
  const { newTask, reader } = await team();
  const task = await newTask("Count the leaves");
  await newTask("Count the first", { parentId: task.id });
  await openSignedIn(page, reader.api);
  const line = page.getByText("Some related tasks are not shown.");
  const shown = await open(page, task);
  await expect(shown.subtasks).toBeVisible();
  await expect(line).toHaveCount(0);
  await context.route(`**/api/v1/tasks/${task.identifier}?*`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.graph.truncated = true;
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await expect(line).toBeVisible();
});
