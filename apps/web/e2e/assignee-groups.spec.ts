import {
  createAgentRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listViewPreferencesRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll, showIn } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { chooseFromChip, propertyChip } from "./property-chips.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

async function setupTeam() {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const project = await api.request(createProjectRoute, {
    body: { key: `G${tag.toUpperCase()}`, name: `Groups ${tag}` },
  });
  const reader = await newReader(api, project);
  const join = (actorId: string) =>
    api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId },
      body: { role: "member" },
    });
  const person = async (name: string) => {
    const user = await joinByInvite(api, {
      displayName: `${name} ${tag}`,
      handle: `${name.toLowerCase()}-${tag}`,
      email: `${name.toLowerCase()}-${tag}@example.test`,
      password: passphrases.reader,
      role: "member",
    });
    await join(user.id);
    return user;
  };
  const bea = await person("Bea");
  const gil = await person("Gil");
  const zed = await person("Zed");
  const coder = await api.request(createAgentRoute, {
    body: { displayName: `Coder ${tag}`, handle: `coder-${tag}` },
  });
  await join(coder.id);
  const newTask = async (
    title: string,
    body: {
      assigneeId?: string;
      delegateId?: string;
      blockedBy?: string[];
    } = {},
  ) => {
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title, ...body } as never,
    });
    return task;
  };
  const mine = await newTask("Sweep the yard", { assigneeId: reader.user.id });
  const beas = await newTask("Paint the fence", {
    assigneeId: bea.id,
    delegateId: reader.user.id,
  });
  const coders = await newTask("Sort the seeds", {
    assigneeId: coder.id,
  });
  const gils = await newTask("Fix the gate", { assigneeId: gil.id });
  const open = await newTask("Order timber");
  const waiting = await newTask("Build the shed", {
    assigneeId: bea.id,
    blockedBy: [open.identifier],
  });
  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: gil.id },
  });
  const assigneeOf = async (ref: string) =>
    (await api.request(getTaskRoute, { params: { ref }, query: {} }))
      .assigneeId;
  return {
    api,
    project,
    reader,
    bea,
    gil,
    zed,
    coder,
    newTask,
    assigneeOf,
    tasks: { mine, beas, coders, gils, open, waiting },
  };
}

type Team = Awaited<ReturnType<typeof setupTeam>>;

const headings = (page: Page) => page.getByRole("main").locator("h2");

const headingText = (name: string, count: number) =>
  new RegExp(`^${name}\\s*${count}$`);

function filledHeadings({ reader, bea, gil, coder }: Team) {
  return [
    headingText(reader.user.displayName, 1),
    headingText(bea.displayName, 2),
    headingText(coder.displayName, 1),
    headingText(gil.displayName, 1),
    headingText("Unassigned", 1),
  ];
}

function everyHeading(team: Team) {
  const [mine, bea, coder, gil, none] = filledHeadings(team);
  return [
    mine,
    headingText("Ada Admin", 0),
    bea,
    coder,
    gil,
    headingText(team.zed.displayName, 0),
    none,
  ] as RegExp[];
}

async function openDisplay(page: Page) {
  await page.getByRole("button", { name: "Display options" }).click();
  return page.getByRole("menu", { name: "Display options" });
}

function grouping(menu: Locator, name: string) {
  return menu
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name, exact: true });
}

async function groupByAssignee(page: Page) {
  await grouping(await openDisplay(page), "Assignee").click();
  await page.keyboard.press("Escape");
}

function column(page: Page, name: string) {
  return page
    .getByRole("region", { name: "Board" })
    .getByRole("region", { name, exact: true });
}

function card(page: Page, scope: Locator, identifier: string) {
  return scope
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: identifier }) });
}

async function expectTooltip(mark: Locator) {
  await expect
    .poll(() =>
      mark.evaluate((element) => {
        element.scrollIntoView({ block: "center" });
        const box = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        return element.contains(hit);
      }),
    )
    .toBe(true);
}

test("the list of a team groups by assignee from the keyboard, shows members without a task on request, keeps the choice, and marks the blocked task", async ({
  page,
}) => {
  const team = await setupTeam();
  const { api, project, reader, zed, tasks } = team;
  await openSignedIn(page, reader.api, `/teams/${project.key}`);

  await page.getByRole("button", { name: "Display options" }).press("Enter");
  const menu = page.getByRole("menu", { name: "Display options" });
  await grouping(menu, "Assignee").press("Enter");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(headings(page)).toHaveText(filledHeadings(team));
  await expect(
    card(page, page.getByRole("main"), tasks.beas.identifier),
  ).toContainText("Delegated to you");

  const mark = card(
    page,
    page.getByRole("main"),
    tasks.waiting.identifier,
  ).getByTitle("Blocked", { exact: true });
  await expect(mark).toHaveText("Blocked");
  await expectTooltip(mark);
  await expect(page.getByTitle("Blocked", { exact: true })).toHaveCount(1);

  await (await openDisplay(page))
    .getByRole("menuitemcheckbox", { name: "Show empty groups" })
    .click();
  await page.keyboard.press("Escape");
  await expect(headings(page).filter({ hasText: zed.displayName })).toHaveText(
    headingText(zed.displayName, 0),
  );

  await expect
    .poll(async () => {
      const { data } = await reader.api.request(listViewPreferencesRoute, {
        query: { viewType: "allTasks", project: project.key },
      });
      return data.find((record) => record.type === "user")?.preferences;
    })
    .toMatchObject({ taskGrouping: "assignee", showEmptyGroupsList: true });
  await page.reload();
  await expect(headings(page)).toHaveText(everyHeading(team));

  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: `Spring ${project.key}`,
      leadTeamId: project.id,
      teamIds: [project.id],
    },
  });
  await page.goto(`/project/${outcome.id}`);
  const projectMenu = await openDisplay(page);
  await expect(grouping(projectMenu, "Priority")).toBeVisible();
  await expect(grouping(projectMenu, "Assignee")).toBeVisible();
});

test("on the board grouped by assignee a drop sets or clears the assignee, a former member's column refuses, and the + starts a task with the column's assignee", async ({
  page,
}) => {
  const team = await setupTeam();
  const { project, reader, bea, gil, tasks, assigneeOf } = team;
  await page.setViewportSize({ width: 2400, height: 900 });
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);
  await groupByAssignee(page);
  await expect(headings(page)).toHaveText(everyHeading(team));

  const mineCol = column(page, reader.user.displayName);
  const beaCol = column(page, bea.displayName);
  const gilCol = column(page, gil.displayName);
  const noneCol = column(page, "Unassigned");

  await expect(
    card(page, beaCol, tasks.waiting.identifier).getByTitle("Blocked"),
  ).toHaveText("Blocked");
  await expectTooltip(
    card(page, beaCol, tasks.waiting.identifier).getByTitle("Blocked"),
  );

  const dragged = card(page, mineCol, tasks.mine.identifier);
  await dragged.evaluate((element) => {
    element.dispatchEvent(
      new DragEvent("dragstart", {
        bubbles: true,
        dataTransfer: new DataTransfer(),
      }),
    );
  });
  await expect(gilCol).toHaveAttribute("data-drop-state", "refused");
  await expect(beaCol).not.toHaveAttribute("data-drop-state");
  await dragged.evaluate((element) => {
    element.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
  });

  await dragged.dragTo(beaCol);
  await expect.poll(() => assigneeOf(tasks.mine.identifier)).toBe(bea.id);
  const moved = card(page, beaCol, tasks.mine.identifier);
  await expect(moved).toHaveAttribute("draggable", "true");
  await moved.dragTo(noneCol);
  await expect.poll(() => assigneeOf(tasks.mine.identifier)).toBeNull();
  await expect(card(page, noneCol, tasks.mine.identifier)).toBeVisible();

  await expect(
    gilCol.getByRole("button", { name: /^New task in/ }),
  ).toHaveCount(0);

  const dialog = page.getByRole("dialog", { name: "New task" });
  const assignee = propertyChip(dialog, "Assignee");
  const newTaskButton = page.getByRole("button", {
    name: "New task",
    exact: true,
  });
  await newTaskButton.click();
  await chooseFromChip(assignee, team.zed.displayName);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const isFor = (name: string) =>
    expect(assignee).toHaveAccessibleName(`Assignee: ${name}`);
  const inBea = page.getByRole("button", {
    name: `New task in ${bea.displayName}`,
  });
  const inNone = page.getByRole("button", { name: "New task in Unassigned" });
  for (const button of [inBea, inNone, newTaskButton]) {
    await button.press("Enter");
    await isFor(team.zed.displayName);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  await newTaskButton.click();
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toHaveCount(0);
  await inNone.click();
  await isFor("Unassigned");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await inBea.click();
  await isFor(bea.displayName);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Water the beds");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(/\/tasks\/[A-Z0-9]+-\d+$/);
  const identifier = page.url().split("/").at(-1) ?? "";
  await expect.poll(() => assigneeOf(identifier)).toBe(bea.id);
});

test("an agent's group heading links to its page in the list and on the board, and a person's does not", async ({
  page,
}) => {
  const { project, reader, coder, tasks, assigneeOf } = await setupTeam();
  const owner = page.getByText(`@${coder.handle} · Owner: Ada Admin`);
  const link = { name: coder.displayName, exact: true };
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  await showIn(page, {
    viewport: { width: 1321, height: 979 },
    colorScheme: "dark",
  });
  await groupByAssignee(page);
  await expect(headings(page).getByRole("link")).toHaveText([
    coder.displayName,
  ]);
  await headings(page).getByRole("link", link).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/agents?agent=${coder.id}`);
  await expect(owner).toBeVisible();

  await page.goBack();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  const lane = column(page, coder.displayName);
  await expect(card(page, lane, tasks.coders.identifier)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await lane.getByRole("link", link).click();
  await expect(page).toHaveURL(`/agents?agent=${coder.id}`);
  await expect(owner).toBeVisible();
  expect(await assigneeOf(tasks.coders.identifier)).toBe(coder.id);
});

test("Holder groups and filters follow delegated work across team layouts and saved views", async ({
  page,
}) => {
  const { project, reader, bea, coder, newTask, tasks } = await setupTeam();
  const delegated = await newTask(
    `Check the seedlings with ${coder.displayName}`,
    {
      assigneeId: reader.user.id,
      delegateId: coder.id,
    },
  );
  const agent = coder.displayName;
  await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);
  await grouping(await openDisplay(page), "Holder").click();
  await page.keyboard.press("Escape");

  const agentCard = card(page, column(page, agent), delegated.identifier);
  await expect(agentCard).toHaveAttribute("draggable", "false");
  await expect(headings(page).last()).toHaveText(headingText("Unassigned", 1));
  await expect(
    column(page, agent).getByRole("button", { name: /^New task in/ }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: `New task in ${bea.displayName}` })
    .click();
  const composer = page.getByRole("dialog", { name: "New task" });
  await expect(propertyChip(composer, "Assignee")).toHaveAccessibleName(
    `Assignee: ${bea.displayName}`,
  );
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Timeline", exact: true }).click();
  await expect(page.getByRole("group", { name: "Time shown" })).toBeVisible();
  await expect(page.getByRole("region", { name: agent })).toContainText(
    delegated.title,
  );
  const filters = page.getByRole("region", { name: "Active filters" });
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Holder", exact: true }).hover();
  await expect(page.getByText("Who has the task now")).toBeVisible();
  await page.getByRole("menuitemcheckbox", { name: "Me", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(filters).toContainText("Holder is Me");
  await expect(page.getByRole("region", { name: agent })).toHaveCount(0);

  const command = async (search: string) => {
    await page.getByRole("button", { name: "Command menu" }).click();
    const menu = page.getByRole("dialog", { name: "Command menu" });
    await menu.getByRole("combobox").fill(search);
    return menu;
  };
  const actorCommand = `Tasks of ${coder.displayName} in ${project.name}`;
  const results = (await command(coder.displayName)).getByRole("option");
  await expect(results.first()).toContainText(delegated.title);
  await results.filter({ hasText: actorCommand }).click();
  const main = page.getByRole("main");
  await expect(filters).toContainText(`Holder is ${coder.displayName}`);
  await expect(
    main.getByRole("link", { name: delegated.identifier }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: tasks.mine.identifier }),
  ).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Time shown" })).toHaveCount(0);
  await filters
    .getByRole("button", { name: "Holder is, switch to is not" })
    .click();
  await expect(
    main.getByRole("link", { name: tasks.mine.identifier }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: delegated.identifier }),
  ).toHaveCount(0);
  await filters
    .getByRole("button", { name: "Holder is not, switch to is" })
    .click();

  await page.getByRole("button", { name: "Save view", exact: true }).click();
  const save = page.getByRole("dialog", { name: "Save view" });
  await save.getByRole("textbox", { name: "Name" }).fill("Seed work");
  await save.getByRole("button", { name: "Save view", exact: true }).click();
  await expect(
    main.getByRole("heading", { name: "Seed work", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole("region", { name: agent })).toContainText(
    delegated.title,
  );

  const options = await command("theme");
  await expect(options.getByRole("option")).toHaveText([
    "Appearance: Same as the system (current)",
    "Appearance: Light",
    "Appearance: Dark",
  ]);
  await options.getByRole("combobox").fill("dark");
  await options.getByRole("option", { name: "Appearance: Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-appearance", "dark");
  await (await command("light"))
    .getByRole("option", { name: "Appearance: Light" })
    .click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-appearance",
    "light",
  );
  await (await command("appearance"))
    .getByRole("option", { name: "Appearance: Same as the system" })
    .click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-appearance",
    "system",
  );
  await (await command("views"))
    .getByRole("option", { name: `Go to Views of ${project.name}` })
    .click();
  await expect(main.getByRole("link", { name: "Seed work" })).toBeVisible();

  await page.goto("/my-tasks/assigned");
  await grouping(await openDisplay(page), "Holder").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: agent })).toContainText(
    delegated.title,
  );
  await (await command(coder.displayName))
    .getByRole("option", { name: actorCommand, exact: true })
    .click();
  await expect(filters).toContainText(`Holder is ${coder.displayName}`);
});

test.describe("at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the board is grouped by assignee and the + starts a task for that person", async ({
    page,
  }) => {
    const team = await setupTeam();
    const { project, reader, bea, tasks } = team;
    await openSignedIn(page, reader.api, `/teams/${project.key}?view=board`);
    await page.getByRole("button", { name: "Display options" }).tap();
    await grouping(
      page.getByRole("menu", { name: "Display options" }),
      "Assignee",
    ).tap();
    await page.keyboard.press("Escape");
    await expect(headings(page)).toHaveText(everyHeading(team));
    await expectTooltip(
      card(
        page,
        column(page, bea.displayName),
        tasks.waiting.identifier,
      ).getByTitle("Blocked"),
    );

    await page
      .getByRole("button", { name: `New task in ${bea.displayName}` })
      .tap();
    await expect(
      propertyChip(page.getByRole("dialog", { name: "New task" }), "Assignee"),
    ).toHaveAccessibleName(`Assignee: ${bea.displayName}`);
  });
});

test("two people with the same display name have headings, columns and + buttons that name their handles", async ({
  page,
}) => {
  const { api } = await workspace();
  const tag = uniqueSuffix();
  const team = await api.request(createProjectRoute, {
    body: { key: `H${tag.toUpperCase()}`, name: `Handles ${tag}` },
  });
  const name = `Robin ${tag}`;
  const reader = await newReader(api, team, name);
  const other = await newReader(api, team, name);
  for (const { user } of [reader, other])
    await api.request(createTaskRoute, {
      body: { projectId: team.id, title: "Water", assigneeId: user.id },
    });
  await page.setViewportSize({ width: 2400, height: 900 });
  await openSignedIn(page, reader.api, `/teams/${team.key}?view=board`);
  await groupByAssignee(page);
  for (const { user } of [reader, other]) {
    const label = `${name} @${user.handle}`;
    const lane = column(page, label);
    await expect(lane.getByRole("heading")).toHaveText(
      new RegExp(`^${name}\\s*@${user.handle}\\s*1$`),
    );
    await expect(
      lane.getByRole("button", { name: `New task in ${label}`, exact: true }),
    ).toBeVisible();
  }
  await page.getByRole("button", { name: "Command menu" }).click();
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill(name);
  for (const { user } of [reader, other])
    await expect(
      menu.getByRole("option", {
        name: `Tasks of ${name} @${user.handle} in ${team.name}`,
        exact: true,
      }),
    ).toBeVisible();
});
