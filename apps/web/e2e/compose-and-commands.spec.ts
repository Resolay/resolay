import {
  archiveTaskRoute,
  createAgentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createViewRoute,
  deleteLabelRoute,
  getTaskRoute,
  listStatusesRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type Task,
  type TeamVisibility,
  updateProjectRoute,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { answered, returnToWindow, stopFollowingChanges } from "./api.ts";
import { expectFocusOn } from "./focus.ts";
import { confirmConversion } from "./input-method.ts";
import { serverUrl, uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, type Reader, workspace } from "./people.ts";
import { chooseFromChip, openChip, propertyChip } from "./property-chips.ts";
import { installApiSession, openSignedIn, signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return uniqueSuffix();
}

async function newProject(api: Client, name: string): Promise<Project> {
  const key = `K${suffix().toUpperCase()}`;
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

async function removeReaderFromTeam(
  page: Page,
  api: Parameters<typeof openSignedIn>[1],
  project: Project,
  reader: Reader,
) {
  await openSignedIn(page, api, `/teams/${project.key}/settings#members`);
  const remove = page.getByRole("button", {
    name: `Remove ${reader.user.displayName}`,
    exact: true,
  });
  await remove.click();
  const confirmation = page.getByRole("dialog", {
    name: `Remove ${reader.user.displayName} from ${project.name}?`,
  });
  await confirmation
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await expect(confirmation).toHaveCount(0);
  await expect(remove).toHaveCount(0);
}

async function refreshTeamsOnReturn(page: Page) {
  const refreshed = answered(page, "GET", /\/api\/v1\/projects$/);
  await page.clock.fastForward(31_000);
  await returnToWindow(page);
  expect((await refreshed).ok()).toBe(true);
}

async function newTask(
  api: Client,
  project: Project,
  title: string,
  statusName?: string,
): Promise<Task> {
  const statusId =
    statusName === undefined
      ? undefined
      : (
          await api.request(listStatusesRoute, {
            params: { key: project.key },
          })
        ).data.find((status) => status.name === statusName)?.id;
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title,
      ...(statusId === undefined ? {} : { statusId }),
    } as never,
  });
  return task;
}

function commandMenu(page: Page): Locator {
  return page.getByRole("dialog", { name: "Command menu" });
}

function composer(page: Page): Locator {
  return page.getByRole("dialog", { name: "New task" });
}

function activeOption(page: Page): Locator {
  return commandMenu(page).getByRole("option", { selected: true });
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

async function blur(page: Page) {
  await page.evaluate("document.activeElement?.blur()");
}

async function pressInTheMenu(page: Page, query: string, option: string) {
  await commandMenu(page).getByRole("combobox").fill(query);
  await expect(activeOption(page)).toHaveAccessibleName(option);
  await page.keyboard.press("Enter");
}

test("enter on project opens the matching team before the Projects commands", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await api.request(createProjectRoute, {
    body: { key: `P${suffix().toUpperCase()}`, name: "Project Operations" },
  });
  const reader = await newReader(api, team);
  await openSignedIn(page, reader.api);
  await page.keyboard.press("Control+k");
  await commandMenu(page).getByRole("combobox").pressSequentially("project");
  await expect(activeOption(page)).toHaveAccessibleName(
    "Go to Project Operations",
  );
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`/teams/${team.key}`);
});

test("an open command menu removes entries for a team no longer in the list", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const first = await newProject(api, `Projects Alpha ${suffix()}`);
  const second = await newProject(api, `Projects Zulu ${suffix()}`);
  const reader = await newReader(api, first);
  await join(api, second, reader);
  const firstView = `Projects Alpha view ${suffix()}`;
  const secondView = `Projects Zulu view ${suffix()}`;
  await api.request(createViewRoute, {
    body: { teamId: first.id, name: firstView, shared: true },
  });
  await api.request(createViewRoute, {
    body: { teamId: second.id, name: secondView, shared: true },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { leadTeamId: first.id, name: `Projects Alpha outcome ${suffix()}` },
  });
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  try {
    await page.clock.install();
    await openSignedIn(page, reader.api);
    await openSignedIn(other, api, `/teams/${first.key}/settings#members`);

    await page.keyboard.press("Control+k");
    const menu = commandMenu(page);
    const search = menu.getByRole("combobox");
    await search.fill("projects");
    const firstEntry = menu.getByRole("option", {
      name: `Go to ${first.name}`,
      exact: true,
    });
    const firstViews = menu.getByRole("option", {
      name: `Go to Views of ${first.name}`,
      exact: true,
    });
    const firstSavedView = menu.getByRole("option", {
      name: `Go to view: ${firstView}`,
      exact: true,
    });
    const firstProject = menu.getByRole("option", {
      name: `Go to project: ${outcome.name}`,
      exact: true,
    });
    const secondEntry = menu.getByRole("option", {
      name: `Go to ${second.name}`,
      exact: true,
    });
    const secondViews = menu.getByRole("option", {
      name: `Go to Views of ${second.name}`,
      exact: true,
    });
    const secondSavedView = menu.getByRole("option", {
      name: `Go to view: ${secondView}`,
      exact: true,
    });
    const projects = menu.getByRole("option", {
      name: "Go to Projects",
      exact: true,
    });
    for (const entry of [
      firstEntry,
      firstViews,
      firstSavedView,
      firstProject,
      secondEntry,
      secondViews,
      secondSavedView,
      projects,
    ])
      await expect(entry).toBeVisible();

    await removeReaderFromTeam(other, api, first, reader);
    await refreshTeamsOnReturn(page);

    for (const entry of [firstEntry, firstViews, firstSavedView, firstProject])
      await expect(entry).toHaveCount(0);
    for (const entry of [secondEntry, secondViews, secondSavedView, projects])
      await expect(entry).toBeVisible();
  } finally {
    await elsewhere.close();
  }
});

test("a vanished default or arrow-selected team command leaves Enter inactive until an arrow or typing", async ({
  page,
  browser,
}) => {
  const { api } = await workspace();
  const first = await newProject(api, `Projects Alpha ${suffix()}`);
  const second = await newProject(api, `Projects Zulu ${suffix()}`);
  const reader = await newReader(api, first);
  await join(api, second, reader);
  const elsewhere = await browser.newContext({ baseURL: serverUrl.origin });
  const other = await elsewhere.newPage();
  try {
    await page.clock.install();
    await openSignedIn(page, reader.api);
    await openSignedIn(other, api, `/teams/${first.key}/settings#members`);

    await page.keyboard.press("Control+k");
    const menu = commandMenu(page);
    const search = menu.getByRole("combobox");
    await search.fill("projects");
    const firstEntry = menu.getByRole("option", {
      name: `Go to ${first.name}`,
      exact: true,
    });
    const secondEntry = menu.getByRole("option", {
      name: `Go to ${second.name}`,
      exact: true,
    });
    const projects = menu.getByRole("option", {
      name: "Go to Projects",
      exact: true,
    });
    await expect(firstEntry).toHaveAttribute("aria-selected", "true");
    await expect(secondEntry).toBeVisible();

    await removeReaderFromTeam(other, api, first, reader);
    await refreshTeamsOnReturn(page);
    await expect(firstEntry).toHaveCount(0);
    await expect(secondEntry).toBeVisible();
    await expect(search).not.toHaveAttribute("aria-activedescendant");
    const address = page.url();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(address);
    await expect(menu).toBeVisible();

    await page.keyboard.press("ArrowDown");
    await expect(secondEntry).toHaveAttribute("aria-selected", "true");
    await removeReaderFromTeam(other, api, second, reader);
    await refreshTeamsOnReturn(page);
    await expect(secondEntry).toHaveCount(0);
    await expect(projects).toBeVisible();
    await expect(search).not.toHaveAttribute("aria-activedescendant");
    const unchanged = page.url();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(unchanged);
    await search.fill("go to projects");
    await expect(projects).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL("/projects");
  } finally {
    await elsewhere.close();
  }
});

test("enter on project opens a matching task before the Projects commands", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Project kickoff ${suffix()}`);
  await openSignedIn(page, reader.api);
  await page.keyboard.press("Control+k");
  const searched = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/v1/tasks" &&
      url.searchParams.get("q") === "project"
    );
  });
  await commandMenu(page).getByRole("combobox").pressSequentially("project");
  expect((await searched).status()).toBe(200);
  await expect(activeOption(page)).toContainText(task.title);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
});

test("the command menu opens from its button by pointer and by keyboard and with Ctrl+K or Meta+K; arrows move the active command, Enter runs it, Tab stays inside, and Escape closes it and returns focus to its button", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await openSignedIn(page, reader.api);

  const trigger = page.getByRole("button", { name: "Command menu" });
  await trigger.click();
  const menu = commandMenu(page);
  const combobox = menu.getByRole("combobox");
  await expect(combobox).toBeFocused();
  await expect(menu.getByRole("group", { name: "Navigate" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(combobox).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(combobox).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await blur(page);
  await page.keyboard.press("Control+k");
  await expect(combobox).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await expect(combobox).toBeFocused();

  await combobox.fill("go to");
  await expect(activeOption(page)).toContainText("Go to Inbox");
  await page.keyboard.press("ArrowDown");
  await expect(activeOption(page)).toContainText("Go to My tasks");
  await page.keyboard.press("ArrowUp");
  await expect(activeOption(page)).toContainText("Go to Inbox");
  const active = await activeOption(page).getAttribute("id");
  await expect(combobox).toHaveAttribute("aria-activedescendant", active ?? "");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(menu).toHaveCount(0);

  await trigger.click();
  await pressInTheMenu(page, project.name, `Go to ${project.name}`);
  await expect(page).toHaveURL(new RegExp(`/teams/${project.key}$`));
  await trigger.click();
  await pressInTheMenu(page, "settings", "Go to Settings");
  await expect(page).toHaveURL(/\/settings\/account\/notifications$/);
});

test("C and Ctrl+K are left to fields, editors, input methods, key repeats and open menus, and Escape closes an editor's suggestions before the dialog", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Rake the leaves ${suffix()}`);
  await installApiSession(page, reader.api);
  await visit(page, `/tasks/${task.identifier}`);

  const comment = page.getByRole("textbox", { name: "Comment" });
  await comment.click();
  await page.keyboard.type("c");
  await page.keyboard.press("Control+k");
  await expect(comment).toHaveText("c");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByRole("button", { name: /^Status: / }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("c");
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await blur(page);
  await page.evaluate(`
    for (const init of [{ key: "c", isComposing: true }, { key: "c", repeat: true }]) {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
    }
  `);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  await expect(title).toBeFocused();
  await page.keyboard.type("c");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", {
    text: "かだい",
    selectionStart: 3,
    selectionEnd: 3,
  });
  await cdp.send("Input.insertText", { text: "課題" });
  await expect(title).toHaveValue("c課題");
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(commandMenu(page)).toHaveCount(0);

  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("@");
  await expect(dialog.getByRole("listbox", { name: "Mentions" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("listbox", { name: "Mentions" })).toHaveCount(
    0,
  );
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

async function teamOf(api: Client, name: string, visibility: TeamVisibility) {
  const key = `K${suffix().toUpperCase()}`;
  return api.request(createProjectRoute, {
    body: { key, name: `${name} ${key}`, visibility },
  });
}

test("away from a team, C focuses the title and preselects the first public team joined, then the team last used by that person, and typing changes neither", async ({
  page,
}) => {
  const { api } = await workspace();
  const closed = await teamOf(api, "Closed", "private");
  const orchard = await teamOf(api, "Orchard", "public");
  const reader = await newReader(api, closed);
  const other = await newReader(api, closed);
  for (const person of [reader, other]) await join(api, orchard, person);
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  const team = dialog.getByRole("combobox", { name: "Team" });
  const create = dialog.getByRole("button", { name: "Create task" });
  try {
    await signIn(page, reader.credentials);
    await visit(page, "/my-tasks/assigned");
    await page.keyboard.press("c");
    await page.keyboard.type("Closed gate order", { delay: 70 });
    await expect(title).toHaveValue("Closed gate order");
    await expect(team).toHaveValue(orchard.id);
    await team.selectOption(closed.id);
    await expect(create).toBeEnabled();
    await create.click();
    await page.getByRole("link", { name: "Open", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Closed gate order" }),
    ).toBeVisible();

    await visit(page, "/inbox");
    await page.keyboard.press("c");
    await page.keyboard.type("Orchard", { delay: 70 });
    await expect(title).toHaveValue("Orchard");
    await expect(team).toHaveValue(closed.id);
    await dialog.getByRole("button", { name: "Discard" }).click();

    await api.request(removeProjectMemberRoute, {
      params: { key: closed.key, actorId: reader.user.id },
    });
    await visit(page, "/inbox");
    await page.keyboard.press("c");
    await expect(title).toBeFocused();
    await expect(team).toHaveValue(orchard.id);
    await page.keyboard.press("Escape");

    await (await openWorkspaceMenu(page))
      .getByRole("menuitem", { name: "Sign out" })
      .click();
    await expect(page).toHaveURL(/\/sign-in/);
    await signIn(page, other.credentials);
    await visit(page, "/inbox");
    await page.keyboard.press("c");
    await expect(team).toHaveValue(orchard.id);
  } finally {
    await api.request(updateProjectRoute, {
      params: { key: orchard.key },
      body: { visibility: "private" },
    });
  }
});

test("a kept draft keeps its team when reopened from another team, and clears it if access is lost", async ({
  page,
}) => {
  const { api } = await workspace();
  const closed = await teamOf(api, "Closed", "private");
  const orchard = await teamOf(api, "Orchard", "public");
  const reader = await newReader(api, closed);
  await join(api, orchard, reader);
  const dialog = composer(page);
  const team = dialog.getByRole("combobox", { name: "Team" });
  try {
    await installApiSession(page, reader.api);
    await visit(page, "/my-tasks/assigned");
    await page.keyboard.press("c");
    await team.selectOption(closed.id);
    await dialog.getByRole("textbox", { name: "Title" }).fill("Private plan");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: orchard.name, exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: orchard.name, level: 1 }),
    ).toBeVisible();
    await page.keyboard.press("c");
    await expect(team).toHaveValue(closed.id);
    await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Private plan",
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await api.request(removeProjectMemberRoute, {
      params: { key: closed.key, actorId: reader.user.id },
    });
    await expect(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: closed.name, exact: true }),
    ).toHaveCount(0, { timeout: 20_000 });
    await page.keyboard.press("c");
    await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
      "Private plan",
    );
    await expect(team).toHaveValue("");
    await dialog.getByRole("button", { name: "Discard" }).click();
    await page.keyboard.press("c");
    await expect(team).toHaveValue(orchard.id);
  } finally {
    await api.request(updateProjectRoute, {
      params: { key: orchard.key },
      body: { visibility: "private" },
    });
  }
});

test("without a usable browser storage New task opens away from a team, and a created task closes it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await openSignedIn(page, reader.api);
  await page.addInitScript(`
    for (const name of ["getItem", "setItem"]) {
      const real = Storage.prototype[name];
      Storage.prototype[name] = function (key, ...rest) {
        if (key.startsWith("resolay.last-team.")) throw new DOMException("Refused");
        return real.call(this, key, ...rest);
      };
    }
  `);
  await visit(page, "/inbox");
  await page.keyboard.press("c");
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Weed the beds");
  await dialog.getByRole("combobox", { name: "Team" }).selectOption(garden.id);
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Weed the beds" }),
  ).toBeVisible();
});

test("Ctrl+Enter and Meta+Enter create the task from every field of New task, once, and not while an input method composes", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  const dialog = composer(page);
  const fields: [string, string, Locator][] = [
    ["Title", "Control", dialog.getByRole("textbox", { name: "Title" })],
    [
      "Description",
      "Meta",
      dialog.getByRole("textbox", { name: "Description" }),
    ],
    ["Due date", "Control", dialog.getByLabel("Due date")],
    ["Team", "Meta", dialog.getByRole("combobox", { name: "Team" })],
    ["Priority", "Control", propertyChip(dialog, "Priority")],
    ["Project", "Meta", dialog.getByRole("combobox", { name: "Project" })],
    [
      "Labels",
      "Control",
      dialog.getByRole("button", { name: "Labels", exact: true }),
    ],
  ];
  for (const [name, modifier, field] of fields) {
    await page.keyboard.press("c");
    await page.keyboard.type(`From ${name}`);
    await expect(
      dialog.getByRole("button", { name: "Create task" }),
    ).toBeEnabled();
    if (name === "Due date") {
      await field.focus();
      await page.keyboard.type("03012027");
      await expect(field).toHaveValue("2027-03-01");
    }
    await field.focus();
    if (name === "Description") {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.imeSetComposition", {
        text: "かだい",
        selectionStart: 3,
        selectionEnd: 3,
      });
      await page.keyboard.press("Control+Enter");
      await cdp.send("Input.insertText", { text: "課題" });
      await expect(field).toHaveText("課題");
    }
    for (const init of ["Title", "Description", "Due date"].includes(name)
      ? [{ isComposing: true }, { keyCode: 229 }]
      : [])
      await field.dispatchEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        ...init,
      });
    await dialog.getByRole("textbox", { name: "Title" }).fill(`By ${name}`);
    await field.focus();
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await page.keyboard.press(`${modifier}+Enter`);
    await expect(page.getByText(`By ${name}`, { exact: true })).toBeVisible();
    expect((await created).status()).toBe(201);
    await expect(dialog).toHaveCount(0);
  }
  const { data } = await api.request(listTasksRoute, {
    query: { project: garden.key, sort: "createdAt" },
  });
  expect(data.map(({ title }) => title)).toEqual(
    fields.map(([name]) => `By ${name}`),
  );
  expect(data[2]?.dueOn).toBe("2027-03-01");
});

test("the Enter that confirms a conversion in the title of New task creates nothing", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  const title = composer(page).getByRole("textbox", { name: "Title" });
  await title.fill("課題");
  await confirmConversion(title);
  await title.fill("課題の名前");
  await title.press("Enter");
  await expect(composer(page)).toHaveCount(0);
  const { data } = await api.request(listTasksRoute, {
    query: { project: garden.key },
  });
  expect(data.map((task) => task.title)).toEqual(["課題の名前"]);
});

test("the mentions of New task stay whole inside a low window and follow the arrow keys", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  for (let count = 0; count < 8; count++) {
    await newTask(api, garden, `Rake bed ${count}`);
  }
  await page.setViewportSize({ width: 1280, height: 480 });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("@");
  const mentions = dialog.getByRole("listbox", { name: "Mentions" });
  const options = mentions.getByRole("option");
  await expect(options).toHaveCount(8);
  await expect(mentions).toBeInViewport({ ratio: 1 });
  await expect(options.last()).not.toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowUp");
  await expect(options.last()).toHaveAttribute("aria-selected", "true");
  await expect(options.last()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  await options.first().click();
  await expect(mentions).toHaveCount(0);
  await expect(dialog.locator("[data-mention]")).toHaveCount(1);
});

test("the suggestions of New task stay in the visible area when the window or the visible part of it changes", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await page.setViewportSize({ width: 1280, height: 720 });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("/");
  const commands = dialog.getByRole("listbox", { name: "Commands" });
  await expect(commands).toBeVisible();
  const outside = () =>
    commands.evaluate((list) => {
      const screen = window.visualViewport;
      if (screen === null) throw new Error("The page has no visible area");
      const { top, right, bottom, left } = list.getBoundingClientRect();
      return Math.max(
        0,
        screen.offsetTop - top,
        screen.offsetLeft - left,
        right - screen.offsetLeft - screen.width,
        bottom - screen.offsetTop - screen.height,
      );
    });
  expect(await outside()).toBe(0);

  await page.setViewportSize({ width: 1280, height: 420 });
  await expect.poll(outside).toBe(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect
    .poll(async () => (await commands.boundingBox())?.height)
    .toBeGreaterThan(280);

  await page.evaluate(() => {
    const screen = window.visualViewport;
    if (screen === null) throw new Error("The page has no visible area");
    Object.defineProperty(screen, "height", { value: 320, configurable: true });
    screen.dispatchEvent(new Event("resize"));
  });
  await expect.poll(outside).toBe(0);
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport ?? {}, "height");
  });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
  await expect
    .poll(() => page.evaluate(() => window.visualViewport?.scale))
    .toBe(2);
  await expect.poll(outside).toBe(0);
  const offset = () =>
    page.evaluate(() => window.visualViewport?.offsetTop ?? 0);
  const before = await offset();
  await dialog
    .getByRole("button", { name: "Create task" })
    .evaluate((button) => button.scrollIntoView({ block: "start" }));
  await expect.poll(offset).not.toBe(before);
  await expect.poll(outside).toBe(0);
});

function drawnText(root: Element): string[] {
  return [root, ...root.querySelectorAll("*")].flatMap((element) =>
    ["::before", "::after"].flatMap((pseudo) => {
      const style = getComputedStyle(element, pseudo);
      const text = /^"(.+)"$/.exec(style.content)?.[1];
      return text !== undefined &&
        style.display !== "none" &&
        style.visibility === "visible" &&
        element.checkVisibility({ opacityProperty: true })
        ? [text]
        : [];
    }),
  );
}

test.describe("while no service worker serves the editor's code from its cache", () => {
  test.use({ serviceWorkers: "block" });

  test("while its editor loads, New task's Description shows the placeholder, and the loaded editor draws the same placeholder", async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Description");
    const reader = await newReader(api, project);
    await installApiSession(page, reader.api);
    await visit(page, `/teams/${project.key}`);
    const editorRequested = Promise.withResolvers<void>();
    const editorReleased = Promise.withResolvers<void>();
    await page.route(/\/assets\/markdown-editor-[^/]+\.js$/, async (route) => {
      editorRequested.resolve();
      await editorReleased.promise;
      await route.fallback();
    });
    await page
      .locator("main header")
      .getByRole("button", { name: "New task", exact: true })
      .click();
    await editorRequested.promise;
    const field = composer(page).locator('[data-field="description"]');
    const editor = field.getByRole("textbox", { name: "Description" });
    await expect(
      field.getByText("Add description…", { exact: true }),
    ).toBeVisible();
    await expect(editor).toHaveCount(0);

    editorReleased.resolve();
    await expect(editor).toBeEditable();
    await expect(
      field.getByText("Add description…", { exact: true }),
    ).toHaveCount(0);
    await expect
      .poll(() => editor.evaluate(drawnText))
      .toEqual(["Add description…"]);
    const placeholder = composer(page).locator(".md-placeholder");
    await expect(placeholder).toBeVisible();
    await expect(placeholder).toHaveAttribute(
      "data-placeholder",
      "Add description…",
    );
  });
});

test("New task stays on the list or board, restores focus and offers a link to the created task", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const previous = await newTask(
    api,
    garden,
    `Sow the beans ${suffix()}`,
    "Todo",
  );
  await page.clock.install();
  await installApiSession(page, reader.api);

  await visit(page, `/teams/${garden.key}`);
  const previousRow = page.getByRole("link", { name: previous.identifier });
  await previousRow.focus();
  await page.keyboard.press("c");
  const dialog = composer(page);
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
    garden.id,
  );
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: Default (Backlog)",
  );
  await resizeApp(page, { width: 390, height: 844 });
  await page.keyboard.type("Water the ferns");
  const description = dialog.getByRole("textbox", { name: "Description" });
  await description.fill("Water slowly.");
  await description.press("ControlOrMeta+A");
  await description.press("ControlOrMeta+K");
  const link = dialog.getByLabel("Link", { exact: true });
  await link.fill("https://example.test");
  await link.press("Enter");
  await description.press("ControlOrMeta+K");
  const [dialogBox, ...controls] = await boxesOf(
    dialog,
    link,
    dialog.getByRole("button", { name: "Apply" }),
    dialog.getByRole("button", { name: "Remove link" }),
  );
  if (!dialogBox) throw new Error("Dialog has no bounds");
  for (const box of controls) {
    if (!box) throw new Error("Control has no bounds");
    expect(box.x).toBeGreaterThanOrEqual(dialogBox.x);
    expect(box.y).toBeGreaterThanOrEqual(dialogBox.y);
    expect(box.x + box.width).toBeLessThanOrEqual(
      dialogBox.x + dialogBox.width,
    );
    expect(box.y + box.height).toBeLessThanOrEqual(
      dialogBox.y + dialogBox.height,
    );
  }
  await dialog.getByRole("button", { name: "Remove link" }).click();
  await resizeApp(page, { width: 1280, height: 720 });
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await description.press("ControlOrMeta+Enter");
  await expect(page).toHaveURL(`/teams/${garden.key}`);
  await expect(previousRow).toBeFocused();
  await expect(
    page.getByText("Water the ferns", { exact: true }),
  ).toBeVisible();
  const notice = (title: RegExp) =>
    page.getByRole("status").filter({ hasText: title });
  const open = page.getByRole("link", { name: "Open", exact: true });
  await expect(notice(new RegExp(`${garden.key}-\\d+ created`))).toBeVisible();
  await open.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${garden.key}-\\d+$`));
  await expect(
    page.getByRole("heading", { name: "Water the ferns" }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Description" }),
  ).toContainText("Water slowly.");
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeAttached();

  await visit(page, `/teams/${garden.key}?view=board`);
  const newInColumn = page.getByRole("button", {
    name: "New task in In Progress",
  });
  await newInColumn.click();
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: In Progress",
  );
  await page.keyboard.type("Prune the roses");
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect(newInColumn).toBeFocused();
  await expect(
    page.getByText("Prune the roses", { exact: true }),
  ).toBeVisible();
  await open.hover();
  await page.clock.fastForward(9000);
  await expect(open).toBeVisible();
  await open.focus();
  await page.mouse.move(0, 0);
  await page.clock.fastForward(9000);
  await expect(open).toBeFocused();
  await newInColumn.focus();
  await page.clock.fastForward(9000);
  await expect(open).toHaveCount(0);
  await expect(
    page
      .getByRole("region", { name: "In Progress" })
      .getByText("Prune the roses", { exact: true }),
  ).toBeVisible();

  await visit(page, "/inbox");
  await page.getByRole("button", { name: "Create new task" }).click();
  const projectField = dialog.getByRole("combobox", { name: "Team" });
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await expect(projectField).toHaveValue(garden.id);
  await page.keyboard.type("Mulch the beds");
  await projectField.selectOption("");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Choose a team.")).toBeVisible();
  await expect(projectField).toHaveAttribute("aria-invalid", "true");
  await expect(projectField).toBeFocused();
  await projectField.selectOption({ label: garden.name });
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await dialog.getByRole("textbox", { name: "Title" }).fill("");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Enter a title.")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await page.keyboard.type("Mulch the beds");
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(page).toHaveURL("/inbox");
  await open.click();
  await expect(
    page.getByRole("heading", { name: "Mulch the beds" }),
  ).toBeVisible();
});

test.describe("choosing labels on a touch-capable device", () => {
  test.use({ hasTouch: true });
  test("New task keeps selected labels in the draft and clears them when the team changes", async ({
    page,
  }) => {
    const { api } = await workspace();
    const garden = await newProject(api, "Garden");
    const orchard = await newProject(api, "Orchard");
    const reader = await newReader(api, garden);
    await join(api, orchard, reader);
    const labels = await Promise.all(
      ["Water", "Shade"].map((name) =>
        api.request(createLabelRoute, {
          body: { projectId: garden.id, name, color: "#82868e" },
        }),
      ),
    );
    await installApiSession(page, reader.api);
    await visit(page, `/teams/${garden.key}`);
    const dialog = composer(page);
    const chip = dialog.getByRole("button", { name: /^Labels(?::|$)/ });
    const title = dialog.getByRole("textbox", { name: "Title" });
    const menu = page.getByRole("menu");
    const team = dialog.getByRole("combobox", { name: "Team" });

    async function chooseLabels(input: "click" | "tap") {
      await chip[input]();
      await menu.getByRole("menuitemcheckbox", { name: "Water" })[input]();
      await expect(
        menu.getByRole("menuitemcheckbox", { name: "Water", checked: true }),
      ).toBeVisible();
      await menu
        .getByRole("menuitemcheckbox", { name: "Shade" })
        .press("Enter");
      await expect(
        menu.getByRole("menuitemcheckbox", { name: "Shade", checked: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(chip).toBeFocused();
    }

    await page.keyboard.press("c");
    await chooseLabels("click");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press("c");
    await chip.click();
    for (const name of ["Water", "Shade"])
      await expect(
        menu.getByRole("menuitemcheckbox", { name, checked: true }),
      ).toBeVisible();
    await page.keyboard.press("Escape");
    await team.selectOption(orchard.id);
    await team.selectOption(garden.id);
    await expect(chip).toHaveAccessibleName("Labels");
    await chooseLabels("tap");
    await title.fill("Water the ferns");
    const created = answered(page, "POST", /\/api\/v1\/tasks$/);
    await dialog.getByRole("button", { name: "Create task" }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    expect((await response.json()).task.labelIds.sort()).toEqual(
      labels.map(({ id }) => id).sort(),
    );
  });
});

test("a deleted label is left out when a draft is created", async ({
  page,
}) => {
  await page.clock.install();
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const label = await api.request(createLabelRoute, {
    body: { projectId: garden.id, name: "Water", color: "#82868e" },
  });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  const dialog = composer(page);
  const chip = dialog.getByRole("button", { name: /^Labels(?::|$)/ });
  await page.keyboard.press("c");
  await chip.click();
  await page.getByRole("menuitemcheckbox", { name: "Water" }).click();
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await api.request(deleteLabelRoute, { params: { id: label.id } });
  await page.clock.fastForward(31_000);
  const refreshed = answered(page, "GET", /^\/api\/v1\/labels$/);
  await page.keyboard.press("c");
  expect((await (await refreshed).json()).data).toEqual([]);
  await expect(chip).toHaveAccessibleName("Labels");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Water the ferns");
  const created = answered(page, "POST", /^\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  expect((await created).status()).toBe(201);
});

test("a refused creation keeps everything typed and says why at the field, a second click or Enter while it is sent creates one task, closing keeps the draft until Discard, and signing out forgets it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const helper = await newReader(api, garden);
  await signIn(page, reader.credentials);
  await visit(page, `/teams/${garden.key}`);

  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Fix the gate");
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("The latch sticks.");
  await chooseFromChip(propertyChip(dialog, "Priority"), "High");
  const assignee = propertyChip(dialog, "Assignee");
  await chooseFromChip(assignee, helper.user.displayName);
  await api.request(removeProjectMemberRoute, {
    params: { key: garden.key, actorId: helper.user.id },
  });
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(assignee).toHaveAttribute("aria-invalid", "true");
  await expect(assignee).toBeFocused();
  await expect(assignee).toHaveAccessibleDescription(
    "An assignee, delegate, or subscriber must be an active member of the team",
  );
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Fix the gate",
  );
  await expect(dialog.getByRole("textbox", { name: "Description" })).toHaveText(
    "The latch sticks.",
  );
  await expect(propertyChip(dialog, "Priority")).toHaveAccessibleName(
    "Priority: High",
  );

  await chooseFromChip(assignee, "Unassigned");
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let writeArrived!: () => void;
  const intercepted = new Promise<void>((resolve) => {
    writeArrived = resolve;
  });
  const writes: Promise<void>[] = [];
  let holdingWrites = true;
  await page.route("**/api/v1/tasks", (route) => {
    if (!holdingWrites || route.request().method() !== "POST")
      return route.fallback();
    const write = (async () => {
      writeArrived();
      await writeGate;
      await route.fulfill({ response: await route.fetch() });
    })();
    writes.push(write);
    return write;
  });
  const create = dialog.getByRole("button", { name: "Create task" });
  await expect(create).toBeEnabled();
  await dialog.getByRole("textbox", { name: "Title" }).press("Enter");
  await intercepted;
  await expect(create).toBeDisabled();
  await create.click({ force: true });
  await dialog.getByRole("textbox", { name: "Title" }).press("Enter");
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  releaseWrite();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Fix the gate", { exact: true })).toBeVisible();
  holdingWrites = false;
  await Promise.all(writes);
  expect(writes).toHaveLength(1);
  const created = await reader.api.requestAll(listTasksRoute, {
    query: { project: garden.key, q: "gate" },
  });
  expect(created.map((task) => task.title)).toEqual(["Fix the gate"]);

  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  await page.keyboard.type("Paint the shed");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Paint the shed",
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Create new task" }).click();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Paint the shed",
  );
  expect(page.url()).not.toContain("Paint");
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue("");

  await page.keyboard.type("Forget me");
  await page.keyboard.press("Escape");
  await (await openWorkspaceMenu(page))
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  await expect(page).toHaveURL(/\/sign-in/);
  await signIn(page, reader.credentials);
  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue("");
});

test("Create more accepts three keyboard submissions, waits for the pending write, and keeps a refused title", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "Garden");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent: string[] = [];
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { title } = route.request().postDataJSON();
    sent.push(title);
    if (title === "Check the fence") {
      arrived.resolve();
      await release.promise;
    }
    if (title === "Replace the latch") {
      return route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        json: {
          type: "urn:resolay:problem:forbidden",
          title: "Not allowed here",
          status: 403,
        },
      });
    }
    return route.fallback();
  });

  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  const create = dialog.getByRole("button", {
    name: "Create task",
    exact: true,
  });
  const more = dialog.getByRole("button", { name: "Create more" });
  const submit = () => page.keyboard.press("Control+Shift+Enter");
  const ready = async (number: number) => {
    await expect(
      dialog.getByRole("status").filter({ hasText: "Created " }),
    ).toHaveText(`Created ${team.key}-${number}. Enter the next task title.`);
    await expect(title).toHaveValue("");
    await expect(title).toBeFocused();
    await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
      team.id,
    );
  };

  await page.keyboard.press("c");
  await expect(title).toBeFocused();
  await page.keyboard.type("Check the fence");
  await expect(more).toBeEnabled();
  await submit();
  await arrived.promise;
  try {
    await expect(create).toBeDisabled();
    await expect(more).toBeDisabled();
    await submit();
  } finally {
    release.resolve();
  }
  await ready(1);

  await page.keyboard.type("Replace the latch");
  await submit();
  await expect(dialog.getByRole("alert")).toHaveText("Not allowed here");
  await expect(title).toHaveValue("Replace the latch");
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Oil the latch");
  await submit();
  await ready(2);
  await page.keyboard.type("Paint the gate");
  await page.keyboard.press("Meta+Shift+Enter");
  await ready(3);
  expect(sent).toEqual([
    "Check the fence",
    "Replace the latch",
    "Oil the latch",
    "Paint the gate",
  ]);
  await expect(page.getByText("Paint the gate", { exact: true })).toBeVisible();
});

test("Create more uses the same key when the server saved the task before its answer was lost", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "Garden");
  const reader = await newReader(api, team);
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}`);

  const keys: (string | undefined)[] = [];
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 1) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, context);
    expect(response.status()).toBe(201);
    await route.fulfill({ status: 500, body: "Answer unavailable" });
  });
  await page.keyboard.press("c");
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  const more = dialog.getByRole("button", { name: "Create more" });
  await title.fill("Check the drain");
  await more.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(title).toHaveValue("Check the drain");

  await more.click();
  await expect(
    dialog.getByRole("status").filter({ hasText: "Created " }),
  ).toHaveText(`Created ${team.key}-1. Enter the next task title.`);
  expect(keys).toEqual([expect.any(String), keys[0]]);
  const tasks = await reader.api.requestAll(listTasksRoute, {
    query: { project: team.key },
  });
  expect(tasks.map(({ title }) => title)).toEqual(["Check the drain"]);
});

test.describe(() => {
  test.use({ serviceWorkers: "block" });

  test("Create more rechecks the assignee and team after each save", async ({
    page,
    context,
  }) => {
    const { api } = await workspace();
    const team = await newProject(api, "Garden");
    const reader = await newReader(api, team);
    const agent = await api.request(createAgentRoute, {
      body: { handle: `planner-${suffix()}`, displayName: "Planner" },
    });
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: agent.id },
      body: { role: "member" },
    });
    await openSignedIn(page, reader.api);
    await stopFollowingChanges(page);
    await visit(page, "/my-tasks/assigned");

    await page.keyboard.press("c");
    const dialog = composer(page);
    const title = dialog.getByRole("textbox", { name: "Title" });
    const assignee = propertyChip(dialog, "Assignee");
    const more = dialog.getByRole("button", { name: "Create more" });
    const teamField = dialog.getByRole("combobox", { name: "Team" });
    await teamField.selectOption(team.id);
    await title.fill("Check the tools");
    await chooseFromChip(assignee, "Planner");
    await more.click();
    await expect(
      dialog.getByRole("status").filter({ hasText: "Created " }),
    ).toHaveText(`Created ${team.key}-1. Enter the next task title.`);
    await expect(assignee).toHaveAccessibleName("Assignee: Planner");
    await expect(more).toBeEnabled();

    const readPaths = [
      "/api/v1/tasks",
      "/api/v1/projects",
      `/api/v1/projects/${team.key}/members`,
      "/api/v1/actors",
    ];
    const reads = new Set<string>();
    let held = false;
    const release = Promise.withResolvers<void>();
    await page.route(
      (url) => readPaths.includes(url.pathname),
      async (route) => {
        if (held && route.request().method() === "GET") {
          reads.add(new URL(route.request().url()).pathname);
          await release.promise;
        }
        await route.fallback();
      },
    );

    await page.route("**/api/v1/tasks", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await fetchFromItsOwnAddress(route, context);
      expect(response.status()).toBe(201);
      await api.request(removeProjectMemberRoute, {
        params: { key: team.key, actorId: agent.id },
      });
      held = true;
      await route.fulfill({ response });
    });
    await title.fill("Repair the tools");
    await more.click();
    try {
      await expect.poll(() => [...reads].sort()).toEqual([...readPaths].sort());
      await expect(
        dialog.getByRole("status").filter({ hasText: "Created " }),
      ).toHaveText(`Created ${team.key}-2. Enter the next task title.`);
      await expect(title).toBeFocused();
      await page.keyboard.type("Count the tools");
      await expect(title).toHaveValue("Count the tools");
      await expect(more).toBeDisabled();
      await page.keyboard.press("Control+Shift+Enter");
      await expect(
        dialog.getByText(/Your task will be created when they finish/),
      ).toBeVisible();
    } finally {
      held = false;
      release.resolve();
    }
    await expect(assignee).toHaveAccessibleName("Assignee: Unassigned");
    await expect(assignee).toHaveAccessibleDescription(
      "Choose another assignee or Unassigned.",
    );
    await expect(title).toBeFocused();
    await expect(title).toHaveValue("Count the tools");
    await page.unroute("**/api/v1/tasks");
    await page.keyboard.press("Control+Shift+Enter");
    await expect(assignee).toBeFocused();
    await expect(title).toHaveValue("Count the tools");
    await chooseFromChip(assignee, "Unassigned");
    await more.click();
    await expect(
      dialog.getByRole("status").filter({ hasText: "Created " }),
    ).toHaveText(`Created ${team.key}-3. Enter the next task title.`);

    await page.route("**/api/v1/tasks", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await fetchFromItsOwnAddress(route, context);
      expect(response.status()).toBe(201);
      await api.request(removeProjectMemberRoute, {
        params: { key: team.key, actorId: reader.user.id },
      });
      await route.fulfill({ response });
    });
    await title.fill("Return the tools");
    await more.click();
    await expect(
      dialog.getByRole("status").filter({ hasText: "Created " }),
    ).toHaveText(`Created ${team.key}-4. Enter the next task title.`);
    await expect(teamField).toHaveValue("");
    await expect(teamField).toHaveAccessibleDescription("Choose a team again.");
  });
});

test("Create more fits a narrow board dialog, resets its fields, and only keeps an edited draft", async ({
  page,
}) => {
  const { api } = await workspace();
  const team = await newProject(api, "Garden");
  const reader = await newReader(api, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${team.key}?view=board`);

  const column = page.getByRole("button", { name: "New task in Todo" });
  await column.click();
  const dialog = composer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  const description = dialog.getByRole("textbox", { name: "Description" });
  const status = propertyChip(dialog, "Status");
  const priority = propertyChip(dialog, "Priority");
  const more = dialog.getByRole("button", { name: "Create more" });
  const create = dialog.getByRole("button", {
    name: "Create task",
    exact: true,
  });
  const discard = dialog.getByRole("button", { name: "Discard" });
  await expect(status).toHaveAccessibleName("Status: Todo");
  await title.fill("Water the seedlings");
  await description.fill("Use the small can.");
  await chooseFromChip(priority, "High");
  await dialog.getByLabel("Due date").fill("2027-02-01");
  await expect(create).toBeInViewport({ ratio: 1 });
  await expect(more).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  await more.click();
  await expect(
    dialog.getByRole("status").filter({ hasText: "Created " }),
  ).toHaveText(`Created ${team.key}-1. Enter the next task title.`);
  await expect(description).toBeEmpty();
  await expect(priority).toHaveAccessibleName("Priority: High");
  await expect(status).toHaveAccessibleName("Status: Todo");
  await expect(dialog.getByLabel("Due date")).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(column).toBeFocused();
  await column.click();
  await expect(discard).toHaveCount(0);
  await expect(title).toHaveValue("");
  await expect(status).toHaveAccessibleName("Status: Todo");
  await title.fill("Leave this unsent");
  await page.keyboard.press("Escape");
  await column.click();
  await expect(title).toHaveValue("Leave this unsent");
  await expect(discard).toBeVisible();
});

test("changing the project clears a status and an assignee the new project does not have and keeps the rest, and only the projects and members the person can see are offered", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const orchard = await newProject(api, "Orchard");
  const hidden = await newProject(api, "Hidden");
  const reader = await newReader(api, garden);
  await join(api, orchard, reader);
  const gardener = await newReader(api, garden);
  await installApiSession(page, reader.api);

  await visit(page, `/teams/${garden.key}?view=board`);
  await page.getByRole("button", { name: "New task in Todo" }).click();
  const dialog = composer(page);
  const projectField = dialog.getByRole("combobox", { name: "Team" });
  const projectNames = await projectField.locator("option").allTextContents();
  expect(projectNames).toContain(garden.name);
  expect(projectNames).toContain(orchard.name);
  expect(projectNames).not.toContain(hidden.name);
  const assignee = propertyChip(dialog, "Assignee");
  const offered = await openChip(assignee);
  await expect(offered.getByRole("menuitem")).toContainText([
    "Unassigned",
    gardener.user.displayName,
  ]);
  await page.keyboard.press("Escape");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Pick apples");
  await chooseFromChip(assignee, gardener.user.displayName);

  await projectField.selectOption({ label: orchard.name });
  await expect(propertyChip(dialog, "Status")).toHaveAccessibleName(
    "Status: Default (Backlog)",
  );
  await expect(assignee).toHaveAccessibleName("Assignee: Unassigned");
  await openChip(assignee);
  await expect(
    offered.getByRole("menuitem", { name: reader.user.displayName }),
  ).toBeVisible();
  await expect(
    offered.getByRole("menuitem", { name: gardener.user.displayName }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Pick apples",
  );

  await chooseFromChip(assignee, reader.user.displayName);
  await projectField.selectOption({ label: garden.name });
  await expect(assignee).toHaveAccessibleName(
    `Assignee: ${reader.user.displayName}`,
  );
});

test("the property chips of New task open their menus by keyboard, Escape gives focus back to the chip and keeps the dialog open, and the chosen values are sent", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: garden.key },
  });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await page.keyboard.type("Rake the leaves");
  const menu = page.getByRole("menu");
  for (const [property, current, choice] of [
    ["Status", "Default (Backlog)", "Todo"],
    ["Priority", "No priority", "High"],
    ["Assignee", "Unassigned", reader.user.displayName],
  ] as const) {
    const chip = propertyChip(dialog, property);
    await expect(chip).toBeEnabled();
    await expect(chip).toHaveAccessibleName(`${property}: ${current}`);
    await expect(chip).toHaveText(current);
    await expect(chip.locator("svg")).toBeVisible();
    await chip.focus();
    await page.keyboard.press("Enter");
    await expect(
      property === "Assignee"
        ? menu.getByRole("menuitem").first()
        : menu.getByRole("menuitem", { name: current, exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAccessibleName(`${property}: ${current}`);

    await page.keyboard.press("Enter");
    await expect(
      property === "Assignee"
        ? menu.getByRole("menuitem").first()
        : menu.getByRole("menuitem", { name: current, exact: true }),
    ).toBeFocused();
    await page.keyboard.type(choice);
    await expect(
      menu.getByRole("menuitem", { name: choice, exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(chip).toBeFocused();
    await expect(chip).toHaveAccessibleName(`${property}: ${choice}`);
  }
  const created = answered(page, "POST", /\/api\/v1\/tasks$/);
  await dialog.getByRole("button", { name: "Create task" }).click();
  expect((await created).request().postDataJSON()).toEqual({
    projectId: garden.id,
    title: "Rake the leaves",
    description: "",
    priority: 2,
    statusId: statuses.find(({ name }) => name === "Todo")?.id,
    assigneeId: reader.user.id,
  });
});

test("at 390 pixels the properties of New task wrap and stay inside the dialog with long values, and a chip has the full value as its title", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const status = await api.request(createStatusRoute, {
    params: { key: garden.key },
    body: { name: "S".repeat(50), type: "started", color: "#5e6ad2" },
  });
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "P".repeat(255), leadTeamId: garden.id },
  });
  const handle = `long-${suffix()}`;
  const member = await joinByInvite(api, {
    email: `${handle}@example.test`,
    handle,
    displayName: "M".repeat(100),
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key: garden.key, actorId: member.id },
    body: { role: "member" },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);
  await page
    .locator("main header")
    .getByRole("button", { name: "New task", exact: true })
    .click();
  const dialog = composer(page);
  const project = dialog.getByRole("combobox", { name: "Project" });
  await project.selectOption(outcome.id);
  for (const [property, choice] of [
    ["Status", status.name],
    ["Assignee", member.displayName],
  ] as const) {
    const chip = propertyChip(dialog, property);
    const menu = await openChip(chip);
    await expect
      .poll(() =>
        menu.evaluate((element) => {
          const { left, right } = element.getBoundingClientRect();
          return (
            left >= 0 &&
            right <= window.innerWidth &&
            element.scrollWidth <= element.clientWidth
          );
        }),
      )
      .toBe(true);
    await menu.getByRole("menuitem", { name: choice, exact: true }).click();
    await expect(chip).toHaveAccessibleName(`${property}: ${choice}`);
    await expect(chip).toHaveAttribute("title", choice);
  }
  await expectNoHorizontalScroll(page);
  const row = dialog.locator("form > div").first();
  expect(
    await row.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBe(0);
  const tops = new Set<number>();
  const [bounds, ...controls] = await boxesOf(
    dialog,
    propertyChip(dialog, "Status"),
    propertyChip(dialog, "Priority"),
    propertyChip(dialog, "Assignee"),
    project,
  );
  if (!bounds) throw new Error("Dialog has no bounds");
  for (const box of controls) {
    if (box === null) throw new Error("Control has no bounds");
    expect(box.x).toBeGreaterThanOrEqual(bounds.x);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    tops.add(box.y);
  }
  expect(tops.size).toBeGreaterThan(1);
});

test("pasting the address of a pull request into the command menu finds the task that links it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, "Repair the gate");
  const url = `https://github.com/acme/${suffix()}/pull/128`;
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { pullRequests: [{ url }] },
  });
  await openSignedIn(page, reader.api);
  await page.keyboard.press("Control+k");
  await commandMenu(page).getByRole("combobox").fill(`${url}/files`);
  await expect(activeOption(page)).toContainText(task.title);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
});

test("the command menu puts a numbered task from the current or only joined team before text matches", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden 1");
  const kitchen = await newProject(api, "Kitchen");
  const reader = await newReader(api, garden);
  const rake = await newTask(api, garden, "Sharpen the rake");
  const whisk = await newTask(api, kitchen, "Replace the whisk");
  expect(whisk.number).toBe(rake.number);
  const number = String(rake.number);
  const text = await newTask(api, garden, `Check bench #${number}`);
  const search = async (query: string) => {
    await page.keyboard.press("Control+k");
    await commandMenu(page).getByRole("combobox").pressSequentially(query);
  };
  const nameOf = (task: Task) => `${task.identifier} ${task.title}`;
  const match = (task: Task) =>
    commandMenu(page).getByRole("option", { name: nameOf(task), exact: true });
  await openSignedIn(page, reader.api);
  await search(number);
  await expect(activeOption(page)).toHaveAccessibleName(nameOf(rake));
  await expect(match(text)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: rake.title })).toBeVisible();

  await join(api, kitchen, reader);
  await visit(page, "/my-tasks/assigned");
  await expect(
    page.getByRole("link", { name: kitchen.name, exact: true }),
  ).toBeVisible();
  await search(number);
  await expect(match(text)).toBeVisible();
  await expect(match(rake)).toHaveCount(0);
  await expect(match(whisk)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await visit(page, `/teams/${kitchen.key}`);
  await search(`#${number}`);
  await expect(activeOption(page)).toHaveAccessibleName(nameOf(whisk));
  await expect(match(text)).toBeVisible();
  await expect(match(rake)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await search("987654321");
  await expect(commandMenu(page).getByText("No results")).toBeVisible();
  await expect(commandMenu(page).getByRole("option")).toHaveCount(0);
});

test.describe("search answers arriving at different times", () => {
  test.use({ serviceWorkers: "block" });

  for (const enter of ["immediately", "while task search is pending"]) {
    test(`Enter opens Inbox ${enter}`, async ({ page }) => {
      const { api } = await workspace();
      const team = await newProject(api, "Garden");
      const reader = await newReader(api, team);
      await openSignedIn(page, reader.api);
      const held = Promise.withResolvers<void>();
      const requested = Promise.withResolvers<void>();
      await page.route(
        (url) =>
          url.pathname === "/api/v1/tasks" &&
          url.searchParams.get("q") === "inbox",
        async (route) => {
          requested.resolve();
          await held.promise;
          await route.fallback();
        },
      );
      try {
        await page.keyboard.press("Control+k");
        const search = commandMenu(page).getByRole("combobox");
        await search.fill("inbox");
        if (enter === "while task search is pending") await requested.promise;
        await search.press("Enter");
        await expect(page).toHaveURL("/inbox");
      } finally {
        held.resolve();
      }
    });
  }

  for (const early of ["text", "exact"]) {
    test(`the command menu keeps the chosen entry when the ${early} search answer arrives first`, async ({
      page,
    }) => {
      const { api } = await workspace();
      const key = `K${suffix().toUpperCase()}`;
      const garden = await api.request(createProjectRoute, {
        body: { key, name: `Garden ${key}-1` },
      });
      const reader = await newReader(api, garden);
      const numbered = await newTask(api, garden, "Sort the seeds");
      const query = numbered.identifier.toLowerCase();
      const text = await newTask(api, garden, `Check shelf ${query}`);
      await openSignedIn(page, reader.api);

      const exactFirst = early === "exact";
      const held = Promise.withResolvers<void>();
      await page.route(
        (url) =>
          exactFirst
            ? url.pathname === "/api/v1/tasks" &&
              url.searchParams.get("q") === query
            : url.pathname === `/api/v1/tasks/${numbered.identifier}`,
        async (route) => {
          await held.promise;
          await route.fallback();
        },
      );
      await page.keyboard.press("Control+k");
      const menu = commandMenu(page);
      const field = menu.getByRole("combobox");
      const exact = menu.getByRole("option", {
        name: `${numbered.identifier} ${numbered.title}`,
      });
      const team = menu.getByRole("option", { name: `Go to ${garden.name}` });
      const ordinary = menu.getByRole("option", {
        name: `${text.identifier} ${text.title}`,
      });
      const chosen = exactFirst ? team : ordinary;
      try {
        await field.pressSequentially(query);
        await expect(exactFirst ? exact : ordinary).toBeVisible();
        await expect(exactFirst ? ordinary : exact).toHaveCount(0);
        await expect(menu.getByText("Searching tasks…")).toBeVisible();
        if (exactFirst) await team.hover();
        else await ordinary.hover();
        await expect(chosen).toHaveAttribute("aria-selected", "true");
        held.resolve();
        await expect(menu.getByText("Searching tasks…")).toHaveCount(0);
        const results = menu.getByRole("option", { name: /^(Go to Garden|K)/ });
        await expect(results).toHaveCount(3);
        await expect(results.nth(0)).toHaveAccessibleName(
          `${numbered.identifier} ${numbered.title}`,
        );
        await expect(results.nth(1)).toHaveAccessibleName(
          `Go to ${garden.name}`,
        );
        await expect(results.nth(2)).toHaveAccessibleName(
          `${text.identifier} ${text.title}`,
        );
        await expect(chosen).toHaveAttribute("aria-selected", "true");
        await field.press("Enter");
        await expect(page).toHaveURL(
          exactFirst ? `/teams/${garden.key}` : `/tasks/${text.identifier}`,
        );
      } finally {
        held.resolve();
      }
    });
  }
});

test("the command menu opens an archived task by identifier and only shows tasks the person can read", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const hidden = await teamOf(api, "Hidden", "private");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Repaint the trellis ${suffix()}`);
  const secret = await newTask(api, hidden, `Repair the fence ${suffix()}`);
  for (const { id } of [task, secret])
    await api.request(archiveTaskRoute, { params: { ref: id } });
  await openSignedIn(page, reader.api);
  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  const field = menu.getByRole("combobox");
  const absent = async (identifier: string) => {
    await field.press("ControlOrMeta+a");
    await field.pressSequentially(identifier.toLowerCase());
    await expect(menu.getByText("No results")).toBeVisible();
    return {
      status: await menu.getByRole("status").textContent(),
      options: await menu.getByRole("option").allTextContents(),
    };
  };
  expect(await absent(secret.identifier)).toEqual(
    await absent(`${hidden.key}-987654321`),
  );
  await field.press("ControlOrMeta+a");
  await field.pressSequentially(task.title);
  await expect(menu.getByText("No results")).toBeVisible();
  await field.press("ControlOrMeta+a");
  await field.pressSequentially(task.identifier.toLowerCase());
  await expect(activeOption(page)).toHaveAccessibleName(
    `${task.identifier} ${task.title} Archived`,
  );
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Restore", exact: true }),
  ).toBeVisible();
});

for (const command of ["Hand back", "Take back"]) {
  test(`the command menu opens the hand-off dialog for ${command.toLowerCase()} and submits a note`, async ({
    page,
  }) => {
    const { api } = await workspace();
    const garden = await newProject(api, "Garden");
    const reader = await newReader(api, garden);
    const ownTask = command === "Take back";
    const delegate = ownTask
      ? await api.request(createAgentRoute, {
          body: { handle: `planner-${suffix()}`, displayName: "Planner" },
        })
      : (await newReader(api, garden)).user;
    if (ownTask)
      await api.request(setProjectMemberRoute, {
        params: { key: garden.key, actorId: delegate.id },
        body: { role: "member" },
      });
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: garden.id,
        title: "Plan the planting",
        assigneeId: ownTask ? reader.user.id : delegate.id,
        delegateId: ownTask ? delegate.id : reader.user.id,
      },
    });
    await openSignedIn(page, reader.api);
    const menu = commandMenu(page);
    if (ownTask) {
      const other = await newReader(api, garden);
      const { task: delegated } = await api.request(createTaskRoute, {
        body: {
          projectId: garden.id,
          title: "Prepare the seed trays",
          assigneeId: other.user.id,
          delegateId: delegate.id,
        },
      });
      await visit(page, `/tasks/${delegated.identifier}`);
      await page.keyboard.press("Control+k");
      await expect(
        menu.getByRole("option", { name: "End delegation" }),
      ).toBeVisible();
      await expect(menu.getByRole("option", { name: "Take back" })).toHaveCount(
        0,
      );
      await page.keyboard.press("Escape");
    }
    await visit(page, `/tasks/${task.identifier}`);
    await page.keyboard.press("Control+k");
    await expect(
      menu.getByRole("option", { name: "Delegate to…" }),
    ).toBeVisible();
    await expect(menu.getByRole("option", { name: command })).toHaveCount(1);
    const otherCommand = ownTask ? "Hand back" : "Take back";
    await expect(menu.getByRole("option", { name: otherCommand })).toHaveCount(
      0,
    );
    await pressInTheMenu(page, "hand back", command);
    const dialog = page.getByRole("dialog", { name: command });
    const note = dialog.getByLabel("Hand-off note");
    await note.fill("The planting plan is ready.");
    await note.press("ControlOrMeta+Enter");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("region", { name: "Activity" })).toContainText(
      ownTask ? "took back the task" : "handed the task back to the assignee",
    );
    await expect(page.getByRole("region", { name: "Activity" })).toContainText(
      "The planting plan is ready.",
    );
    expect(
      await api.request(getTaskRoute, { params: { ref: task.id } }),
    ).toMatchObject({
      assigneeId: ownTask ? reader.user.id : delegate.id,
      delegateId: null,
    });
  });
}

test("the hand-off dialog stays closed when another delegate takes over after a refresh", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const original = await newReader(api, garden);
  const next = await newReader(api, garden);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: garden.id,
      title: "Plan the planting",
      assigneeId: reader.user.id,
      delegateId: original.user.id,
    },
  });
  await installApiSession(page, reader.api);
  await visit(page, `/tasks/${task.identifier}`);
  await page.keyboard.press("Control+k");
  await pressInTheMenu(page, "hand back", "Take back");
  const dialog = page.getByRole("dialog", { name: "Take back" });
  await expect(dialog).toBeVisible();
  const start = Date.now();
  const setDelegate = async (delegateId: Task["delegateId"], time: number) => {
    await api.request(updateTaskRoute, {
      params: { ref: task.id },
      body: { delegateId },
    });
    await page.clock.setFixedTime(time);
    await page.evaluate('window.dispatchEvent(new Event("visibilitychange"))');
  };
  await setDelegate(null, start + 31_000);
  await expect(dialog).toBeHidden();
  await setDelegate(next.user.id, start + 62_000);
  await expect(
    page.getByRole("region", { name: "Properties", includeHidden: true }),
  ).toContainText(next.user.displayName);
  await expect(dialog).toBeHidden();
});

test("the command menu finds tasks by title and by current or earlier identifier, shows ten at a time, never a task of a project the person cannot see, says when nothing matches, and shows an error instead of results when the search fails", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const hidden = await newProject(api, "Hidden");
  const reader = await newReader(api, garden);
  const word = `zinnia${suffix()}`;
  const tasks: Task[] = [];
  for (let index = 1; index <= 12; index++) {
    tasks.push(await newTask(api, garden, `Plant ${word} ${index}`));
  }
  const secret = await newTask(api, hidden, `Plant ${word} secret`);
  await signIn(page, reader.credentials);

  const searches: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/tasks" && url.searchParams.has("q")) {
      searches.push(url.searchParams.get("q") ?? "");
    }
  });
  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  await menu.getByRole("combobox").pressSequentially(word, { delay: 20 });
  const found = menu.getByRole("group", { name: "Tasks" }).getByRole("option");
  await expect(found.filter({ hasText: word })).toHaveCount(10);
  await expect(found.last()).toHaveText("Show more tasks");
  await found.last().click();
  await expect(found).toHaveCount(12);
  await expect(found.filter({ hasText: word })).toHaveCount(12);
  expect(searches.length).toBeLessThan(word.length);
  await expect(found.filter({ hasText: hidden.key })).toHaveCount(0);
  await expect(found.filter({ hasText: secret.identifier })).toHaveCount(0);

  const [first] = tasks;
  if (first === undefined) throw new Error("Twelve tasks were created");
  const exact = menu
    .getByRole("group", { name: "Exact match" })
    .getByRole("option");
  await menu.getByRole("combobox").fill(first.identifier);
  await expect(exact).toHaveCount(1);
  await expect(exact).toContainText(first.title);
  await expect(found).toHaveCount(0);
  await page.keyboard.press("Escape");

  const renamed = await api.request(updateProjectRoute, {
    params: { key: garden.key },
    body: { key: `M${suffix().toUpperCase()}` },
  });
  await page.keyboard.press("Control+k");
  await menu.getByRole("combobox").fill(first.identifier);
  await expect(exact).toHaveCount(1);
  await expect(exact).toContainText(`${renamed.key}-`);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: first.title })).toBeVisible();

  await page.keyboard.press("Control+k");
  await menu.getByRole("combobox").fill(`nothing${suffix()}`);
  await expect(menu.getByText("No results")).toBeVisible();
  await expect(menu.getByRole("option")).toHaveCount(0);

  await page.route("**/api/v1/tasks?*q=*", (route) => route.abort());
  await menu.getByRole("combobox").fill(`${word} 3`);
  await expect(menu.getByText(/Couldn't search tasks/)).toBeVisible();
  await expect(found).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await menu.getByRole("combobox").fill(`${word} 1`);
  await expect(found).not.toHaveCount(0);
  await page.keyboard.press("Escape");

  const outsider = await newReader(api, hidden);
  await (await openWorkspaceMenu(page))
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  await expect(page).toHaveURL(/\/sign-in/);
  await signIn(page, outsider.credentials);
  await page.keyboard.press("Control+k");
  await menu.getByRole("combobox").fill(word);
  await expect(found).toHaveCount(1);
  await expect(found).toContainText(secret.identifier);
});

test("each result starts with an icon outside its name, a command with a key describes it while single-key shortcuts are on, and the typed words are marked in commands and task titles without changing their names", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const word = `aster${suffix()}`;
  const todo = await newTask(api, garden, `Water (${word}) today`, "Todo");
  const done = await newTask(api, garden, `Cut ${word}`, "Done");
  await api.request(createLabelRoute, {
    body: { projectId: garden.id, name: "Garden work", color: "#aa5500" },
  });
  await installApiSession(page, reader.api);
  await visit(page, `/tasks/${todo.identifier}`);

  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  const option = (name: string) =>
    menu.getByRole("option", { name, exact: true });
  const names = [
    "Change status…",
    "Create new task",
    "Go to Inbox",
    "Turn off single-key shortcuts",
  ];
  const icons = await Promise.all(
    names.map((name) => option(name).locator("svg[aria-hidden]").innerHTML()),
  );
  expect(new Set(icons.slice(0, 3)).size).toBe(3);
  expect(icons[3]).toBe(icons[0]);
  await expect(
    option(`Go to ${garden.name}`).locator("[aria-hidden]"),
  ).toHaveText("G");

  const create = option("Create new task");
  const keys = [
    ["Create new task", "C"],
    ["Keyboard shortcuts", "?"],
    ["Change status…", "S"],
    ["Change priority…", "P"],
    ["Change due date…", "Shift+D"],
    ["Change assignee…", "A"],
    ["Change labels…", "L"],
    ["Delegate to…", "D"],
    ["Assign to me", "I"],
    ["Write a comment", "M"],
  ] as const;
  for (const [name, key] of keys) {
    await expect(option(name)).toHaveAccessibleDescription(key);
    await expect(option(name).locator("kbd")).toHaveText(key);
  }

  await menu.getByRole("combobox").fill("TASK new");
  await expect(create.locator("mark")).toHaveText(["new", "task"]);

  await menu.getByRole("combobox").fill(`${word}) `);
  const found = option(`${todo.identifier} ${todo.title}`);
  await expect(found.locator("mark")).toHaveText([`${word})`]);
  await expect(found.locator("[data-status-type=unstarted]")).toBeVisible();
  await expect(
    option(`${done.identifier} ${done.title}`).locator(
      "[data-status-type=completed]",
    ),
  ).toBeVisible();

  await pressInTheMenu(page, "single-key", "Turn off single-key shortcuts");
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Control+k");
  for (const [name] of keys) {
    await expect(option(name)).toHaveAccessibleDescription("");
    await expect(option(name).locator("kbd")).toHaveCount(0);
  }
});

test("on a task, the command menu opens the status and priority pickers, subscribes and unsubscribes, and starts a task in the same project; each picker and dialog gives focus back when closed", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Trim the hedge ${suffix()}`);
  await installApiSession(page, reader.api);
  await visit(page, `/tasks/${task.identifier}`);

  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  const options = menu
    .getByRole("group", { name: task.identifier })
    .getByRole("option");
  const expected = [
    "Rename task",
    "Archive task",
    "Find in comments",
    "Add sub-task",
    "Change status…",
    "Change priority…",
    "Change due date…",
    "Change assignee…",
    "Change project…",
    "Delegate to…",
    "Assign to me",
    "Link pull request…",
    "Subscribe",
    "Write a comment",
    "Copy identifier",
    "Copy link",
    "Copy git branch name",
    "Move to team…",
  ];
  await expect(options).toHaveCount(expected.length);
  for (const [index, name] of expected.entries())
    await expect(options.nth(index)).toHaveAccessibleName(name);
  await pressInTheMenu(page, "status", "Change status…");
  await expect(menu).toHaveCount(0);
  const statusMenu = page.getByRole("menu");
  await expect(statusMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Status: Backlog" }),
  ).toBeFocused();

  await page.keyboard.press("Control+k");
  await pressInTheMenu(page, "status", "Change status…");
  await statusMenu.getByRole("menuitem", { name: "Todo" }).click();
  await expect(
    page.getByRole("button", { name: "Status: Todo" }),
  ).toBeVisible();

  await page.keyboard.press("Control+k");
  await pressInTheMenu(page, "priority", "Change priority…");
  await page.getByRole("menu").getByRole("menuitem", { name: "High" }).click();
  await expect(
    page.getByRole("button", { name: "Priority: High" }),
  ).toBeVisible();

  await page.keyboard.press("Control+k");
  await menu.getByRole("combobox").fill("subscribe");
  await menu.getByRole("option", { name: "Subscribe", exact: true }).hover();
  await expect(activeOption(page)).toHaveText("Subscribe");
  const subscriberIds = async () =>
    (
      await api.requestAll(listTaskSubscribersRoute, {
        params: { ref: task.identifier },
      })
    ).map((person) => person.id);
  expect(await subscriberIds()).not.toContain(reader.user.id);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Unsubscribe" })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(
    menu.getByRole("group", { name: task.identifier }).getByRole("option"),
  ).toContainText(["Unsubscribe"]);
  await page.keyboard.press("Escape");

  const trigger = page.getByRole("button", { name: "Command menu" });
  await trigger.click();
  await pressInTheMenu(page, "create", "Create new task");
  const dialog = composer(page);
  await expect(dialog.getByRole("combobox", { name: "Team" })).toHaveValue(
    garden.id,
  );
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Properties" }),
  ).toHaveAttribute("aria-expanded", "false");
  await page.getByRole("button", { name: "Command menu" }).click();
  await pressInTheMenu(page, "priority", "Change priority…");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expectFocusOn(page.getByRole("button", { name: "Priority: High" }));
  await expect(
    page.getByRole("button", { name: "Properties" }),
  ).toHaveAttribute("aria-expanded", "false");
});

test("on the board, arrows and J and K move within the focused column, Enter opens the card, and arrows do nothing until a card has focus; on the list they move through every row", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const sow = await newTask(api, garden, `Sow ${suffix()}`, "Todo");
  const weed = await newTask(api, garden, `Weed ${suffix()}`, "Todo");
  const water = await newTask(api, garden, `Water ${suffix()}`, "In Progress");
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}?view=board`);

  const board = page.getByRole("region", { name: "Board" });
  const card = (task: Task) =>
    board.getByRole("link", { name: new RegExp(task.identifier) });
  await expect(card(sow)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("body")).toBeFocused();

  await page.keyboard.press("j");
  const todo = board.getByRole("region", { name: "Todo" });
  const firstTodo = todo.getByRole("link").first();
  await expect(firstTodo).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(todo.getByRole("link").nth(1)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(todo.getByRole("link").nth(1)).toBeFocused();
  await page.keyboard.press("k");
  await expect(firstTodo).toBeFocused();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(todo.getByRole("link").nth(1)).toBeFocused();
  await expect(card(water)).not.toBeFocused();

  const focusedTitle = await todo.getByRole("link").nth(1).textContent();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { level: 1, name: focusedTitle ?? "" }),
  ).toBeVisible();

  await visit(page, `/teams/${garden.key}`);
  await page.keyboard.press("j");
  const links = page.getByRole("main").locator("a[data-row]");
  await expect(links.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(links.nth(2)).toBeFocused();
  for (const task of [sow, weed, water]) {
    await expect(
      page.getByRole("link", { name: new RegExp(task.identifier) }),
    ).toBeVisible();
  }
});

test("on the board, the left and right arrows move to the nearest card of the next column with cards, stop at the first and last, show the whole card, and do nothing in a menu, a text field or during a drag", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  for (const status of ["Backlog", "In Progress"])
    for (const name of ["Rake", "Hoe", "Spade"])
      await newTask(api, garden, name, status);
  await newTask(api, garden, "Trowel", "Done");
  await page.setViewportSize({ width: 900, height: 700 });
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}?view=board`);

  const cards = (name: string) =>
    page
      .getByRole("region", { name: "Board" })
      .getByRole("region", { name, exact: true })
      .getByRole("listitem");
  const expectOn = async (card: Locator) => {
    await expect(card.locator("a[data-row]")).toBeFocused();
    await expect(card).toBeInViewport({ ratio: 1 });
  };
  const backlog = cards("Backlog");
  const progress = cards("In Progress");
  const done = cards("Done");
  await expect(progress).toHaveCount(3);
  await expect(cards("Todo")).toHaveCount(0);
  await backlog.nth(1).locator("a[data-row]").focus();

  await page.keyboard.press("ArrowRight");
  await expectOn(progress.nth(1));
  await page.keyboard.press("ArrowRight");
  await expectOn(done.first());
  await page.keyboard.press("ArrowRight");
  await expectOn(done.first());
  await page.keyboard.press("ArrowLeft");
  await expectOn(progress.first());
  await page.keyboard.press("ArrowLeft");
  await expectOn(backlog.first());
  await page.keyboard.press("ArrowLeft");
  await expectOn(backlog.first());

  await page.keyboard.press("p");
  const menu = page.getByRole("menu");
  await expect(menu.locator(":focus")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(menu.locator(":focus")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expectOn(backlog.first());

  await page.keyboard.press("Control+k");
  const field = commandMenu(page).getByRole("combobox");
  await expect(field).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(commandMenu(page)).toHaveCount(0);
  await expectOn(backlog.first());

  const drag = (type: "dragstart" | "dragend") =>
    backlog.first().evaluate(
      (card, name) =>
        card.dispatchEvent(
          new DragEvent(name, {
            bubbles: true,
            dataTransfer: new DataTransfer(),
          }),
        ),
      type,
    );
  await drag("dragstart");
  await expect(page.locator("[data-dragging]")).toHaveCount(1);
  await page.keyboard.press("ArrowRight");
  await expect(backlog.first().locator("a[data-row]")).toBeFocused();
  await drag("dragend");
  await expect(page.locator("[data-dragging]")).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expectOn(progress.first());
});

test("single-key shortcuts turn off and on from the command menu and stay so after a reload, while Ctrl+K and the buttons keep working", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await newTask(api, garden, `Sweep ${suffix()}`, "Todo");
  await installApiSession(page, reader.api);
  await visit(page, `/teams/${garden.key}`);

  await page.keyboard.press("Control+k");
  await pressInTheMenu(page, "single-key", "Turn off single-key shortcuts");
  await page.reload();
  await expect(page.getByRole("link", { name: /Sweep/ })).toBeVisible();
  await blur(page);
  await page.keyboard.press("c");
  await page.keyboard.press("j");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("body")).toBeFocused();

  await page.getByRole("button", { name: "Create new task" }).click();
  await expect(composer(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await blur(page);
  await page.keyboard.press("Control+k");
  await pressInTheMenu(page, "single-key", "Turn on single-key shortcuts");
  await blur(page);
  await page.keyboard.press("c");
  await expect(composer(page)).toBeVisible();
});

test("below 768 pixels the header keeps the command menu and create buttons, and neither dialog makes the page scroll sideways", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);

  const header = page.getByRole("banner");
  const create = header.getByRole("button", { name: "Create new task" });
  await create.click();
  const dialog = composer(page);
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  const team = dialog.getByRole("combobox", { name: "Team" });
  await expect(team).toHaveValue(garden.id);
  await team.selectOption("");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Choose a team.")).toBeVisible();
  const sideways = () =>
    page.evaluate<boolean>(
      "document.documentElement.scrollWidth > window.innerWidth",
    );
  expect(await sideways()).toBe(false);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(create).toBeFocused();

  const commands = header.getByRole("button", { name: "Command menu" });
  await commands.click();
  const menu = commandMenu(page);
  await expect(menu.getByRole("combobox")).toBeFocused();
  expect(await sideways()).toBe(false);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(commands).toBeFocused();
});

test("going back in the browser closes the open command menu so it does not keep the previous page's commands", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Prune the hedge ${suffix()}`);
  await openSignedIn(page, reader.api, `/teams/${garden.key}`);
  await page.getByRole("link", { name: task.title }).click();
  await expect(page.getByRole("heading", { name: task.title })).toBeVisible();

  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  await expect(menu.getByRole("option", { name: "Rename task" })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(`/teams/${garden.key}`);
  await expect(
    page.getByRole("heading", { name: garden.name, level: 1 }),
  ).toBeVisible();
  await expect(menu).toHaveCount(0);

  await page.keyboard.press("Control+k");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: "Rename task" })).toHaveCount(
    0,
  );
});

test("command menu shows a plain marked excerpt once for a description match, without a second request or overflow at 390 px", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const word = `ferrocyan${suffix()}`;
  const longWord = "x".repeat(120);
  const { task: byBody } = await api.request(createTaskRoute, {
    body: {
      projectId: garden.id,
      title: `Check outbox ${suffix()}`,
      description: `## Notes\n\nCheck **${word}** and [docs](https://example.test/x) ${longWord}`,
    },
  });
  const { task: byTitle } = await api.request(createTaskRoute, {
    body: {
      projectId: garden.id,
      title: `Title ${word}`,
      description: `Other ${word} note`,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api);

  const taskRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/tasks" && url.searchParams.has("q")) {
      taskRequests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  await menu.getByRole("combobox").fill(word);

  const bodyOption = menu.getByRole("option", {
    name: new RegExp(byBody.identifier),
  });
  await expect(bodyOption).toBeVisible();
  await expect(bodyOption.locator("mark")).toHaveText([word]);
  await expect(bodyOption).not.toContainText("**");
  await expect(bodyOption).not.toContainText("##");
  await expect(bodyOption).toHaveAccessibleDescription("");
  const name = await bodyOption.evaluate((el) => el.textContent ?? "");
  expect(name.split(word).length - 1).toBe(1);

  const titleOption = menu.getByRole("option", {
    name: `${byTitle.identifier} ${byTitle.title}`,
    exact: true,
  });
  await expect(titleOption).toBeVisible();
  await expect(titleOption.locator("mark")).toHaveText([word]);

  expect(taskRequests).toEqual([
    `/api/v1/tasks?q=${word}&comments=true&limit=10`,
  ]);
  const overflows = await page.evaluate(
    () =>
      document.documentElement.scrollWidth > window.innerWidth ||
      [...document.querySelectorAll('[role="option"]')].some(
        (el) => el.scrollWidth > el.clientWidth + 1,
      ),
  );
  expect(overflows).toBe(false);
});
