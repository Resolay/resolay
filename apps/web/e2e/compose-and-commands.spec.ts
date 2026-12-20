import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  type Project,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type Task,
  updateProjectRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { openWorkspaceMenu } from "./workspace-menu.ts";

function suffix() {
  return randomBytes(3).toString("hex");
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

function leadingIcon(option: Locator): Locator {
  return option.locator(':scope > svg[aria-hidden="true"]:first-child');
}

async function expectUnresolvedStatus(icon: Locator) {
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute("data-status-type", "unknown");
  await expect(icon).toHaveCSS("width", "16px");
  await expect(icon).toHaveCSS("height", "16px");
  const ring = icon.locator("circle");
  await expect(ring).toBeVisible();
  await expect(ring).toHaveAttribute("fill", "none");
  await expect(ring).toHaveAttribute("stroke", "currentColor");
  await expect(ring).toHaveAttribute("stroke-dasharray", "1 1");
  await expect(ring).toHaveAttribute("pathLength", "8");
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

test("the command menu opens from its button by pointer and by keyboard and with Ctrl+K or Meta+K; arrows move the active command, Enter runs it, Tab stays inside, and Escape closes it and returns focus to its button", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);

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
  await expect(activeOption(page)).toHaveText("Go to Inbox");
  await page.keyboard.press("ArrowDown");
  await expect(activeOption(page)).toHaveText("Go to My tasks");
  await page.keyboard.press("ArrowUp");
  await expect(activeOption(page)).toHaveText("Go to Inbox");
  const active = await activeOption(page).getAttribute("id");
  await expect(combobox).toHaveAttribute("aria-activedescendant", active ?? "");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(menu).toHaveCount(0);

  await trigger.click();
  await pressInTheMenu(page, project.name, `Go to ${project.name}`);
  await expect(page).toHaveURL(new RegExp(`/projects/${project.key}$`));
  await trigger.click();
  await pressInTheMenu(page, "settings", "Go to Settings");
  await expect(page).toHaveURL(/\/settings\/notifications$/);
});

test("each command has a leading icon, Create new task alone describes its C shortcut, and matching letters keep the command's name", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const reader = await newReader(api, project);
  const task = await newTask(api, project, `Prepare beds ${suffix()}`);
  await signIn(page, reader.credentials);
  await visit(page, `/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Command menu" }).click();

  const menu = commandMenu(page);
  const create = menu.getByRole("option", {
    name: "Create new task",
    exact: true,
  });
  const projectOption = menu.getByRole("option", {
    name: `Go to ${project.name}`,
    exact: true,
  });
  await expect(
    menu.getByRole("option", { name: "Change status…" }),
  ).toBeVisible();
  for (const option of await menu.getByRole("option").all()) {
    const icon = leadingIcon(option);
    await expect(icon).toHaveCount(1);
    await expect(icon).toBeVisible();
    await expect(icon).toHaveCSS("width", "16px");
    await expect(icon).toHaveCSS("height", "16px");
  }
  await expect(projectOption.locator("svg text")).toHaveText("G");
  await expect(menu.locator("kbd")).toHaveCount(1);
  await expect(create.locator("kbd")).toBeVisible();
  await expect(create.locator("kbd")).toHaveText("C");
  await expect(create).toHaveAccessibleDescription("Shortcut: C");

  await menu.getByRole("combobox").fill("rEaT TaSk");
  const marks = create.locator("mark");
  await expect(marks).toHaveText(["reat", "task"]);
  for (const mark of await marks.all()) await expect(mark).toBeVisible();
  await expect(create).toHaveAccessibleName("Create new task");
});

test("a task title search highlights the typed text, keeps the option's name and leads with its status icon", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const reader = await newReader(api, project);
  const query = `zinnia${suffix()}`;
  const task = await newTask(api, project, `Plant ${query} this week`, "Todo");
  await signIn(page, reader.credentials);
  await page.getByRole("button", { name: "Command menu" }).click();

  const menu = commandMenu(page);
  await menu.getByRole("combobox").fill(query);
  const option = menu.getByRole("group", { name: "Tasks" }).getByRole("option");
  await expect(option.locator("mark")).toHaveText(query);
  await expect(option.locator("mark")).toBeVisible();
  await expect(option).toHaveAccessibleName(`${task.identifier} ${task.title}`);
  const icon = leadingIcon(option);
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute("data-status-type", "unstarted");
  await expect(icon).toHaveCSS("width", "16px");
  await expect(icon).toHaveCSS("height", "16px");
});

test("a task title search highlights non-adjacent words and keeps the option's name", async ({
  page,
}) => {
  const { api } = await workspace();
  const project = await newProject(api, "Garden");
  const reader = await newReader(api, project);
  const word = `zinnia${suffix()}`;
  const task = await newTask(api, project, `Plant new ${word}`);
  await signIn(page, reader.credentials);
  await page.getByRole("button", { name: "Command menu" }).click();

  const menu = commandMenu(page);
  await menu.getByRole("combobox").fill(`plant ${word}`);
  const option = menu.getByRole("group", { name: "Tasks" }).getByRole("option");
  const marks = option.locator("mark");
  await expect(marks).toHaveText(["Plant", word]);
  for (const mark of await marks.all()) await expect(mark).toBeVisible();
  await expect(option).toHaveAccessibleName(`${task.identifier} ${task.title}`);
});

test.describe("status requests in the command menu", () => {
  test.use({ serviceWorkers: "block" });

  test("a task result shows an empty dashed ring until its status loads", async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Garden");
    const reader = await newReader(api, project);
    const task = await newTask(api, project, `zinnia${suffix()}`, "Backlog");
    await signIn(page, reader.credentials);
    const statuses = `**/api/v1/projects/${project.key}/statuses`;
    const release = Promise.withResolvers<void>();
    await page.route(statuses, async (route) => {
      await release.promise;
      await route.fallback();
    });
    await page.getByRole("button", { name: "Command menu" }).click();

    const menu = commandMenu(page);
    const icon = leadingIcon(
      menu.getByRole("option", { name: `${task.identifier} ${task.title}` }),
    );
    try {
      await Promise.all([
        page.waitForRequest(statuses),
        menu.getByRole("combobox").fill(task.title),
      ]);
      await expectUnresolvedStatus(icon);
    } finally {
      release.resolve();
    }
    await expect(icon).toHaveAttribute("data-status-type", "backlog");
    await expect(icon.locator("circle")).toHaveAttribute("pathLength", "16");
  });

  test("a task result keeps its empty dashed ring when its status request fails", async ({
    page,
  }) => {
    const { api } = await workspace();
    const project = await newProject(api, "Garden");
    const reader = await newReader(api, project);
    const task = await newTask(api, project, `zinnia${suffix()}`, "Todo");
    await signIn(page, reader.credentials);
    const statuses = `**/api/v1/projects/${project.key}/statuses`;
    await page.route(statuses, (route) => route.fulfill({ status: 404 }));
    await page.getByRole("button", { name: "Command menu" }).click();

    const menu = commandMenu(page);
    const [response] = await Promise.all([
      page.waitForResponse(statuses),
      menu.getByRole("combobox").fill(task.title),
    ]);
    expect(response.status()).toBe(404);
    await response.finished();
    await expectUnresolvedStatus(
      leadingIcon(
        menu.getByRole("option", { name: `${task.identifier} ${task.title}` }),
      ),
    );
  });
});

test("C and Ctrl+K are left to fields, editors, input methods, key repeats and open menus, and Escape closes an editor's suggestions before the dialog", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Rake the leaves ${suffix()}`);
  await signIn(page, reader.credentials);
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
    await signIn(page, reader.credentials);
    await visit(page, `/projects/${project.key}`);
    const editorRequested = Promise.withResolvers<void>();
    const editorReleased = Promise.withResolvers<void>();
    await page.route(/\/assets\/markdown-editor-[^/]+\.js$/, async (route) => {
      editorRequested.resolve();
      await editorReleased.promise;
      await route.fallback();
    });
    await page.getByRole("button", { name: "New task", exact: true }).click();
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

test("C opens New task in the project the page shows with the title focused, a board column starts it in that column's status, the project's default status applies otherwise, and the new task opens", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await newTask(api, garden, `Sow the beans ${suffix()}`, "Todo");
  await signIn(page, reader.credentials);

  await visit(page, `/projects/${garden.key}`);
  await page.keyboard.press("c");
  const dialog = composer(page);
  await expect(dialog.getByRole("combobox", { name: "Project" })).toHaveValue(
    garden.id,
  );
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await expect(dialog.getByLabel("Status", { exact: true })).toHaveValue("");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.type("Water the ferns");
  const description = dialog.getByRole("textbox", { name: "Description" });
  await description.fill("Water slowly.");
  await description.press("ControlOrMeta+A");
  await description.press("ControlOrMeta+K");
  const link = dialog.getByLabel("Link", { exact: true });
  await link.fill("https://example.test");
  await link.press("Enter");
  await description.press("ControlOrMeta+K");
  const dialogBox = await dialog.boundingBox();
  if (!dialogBox) throw new Error("Dialog has no bounds");
  for (const element of [
    link,
    dialog.getByRole("button", { name: "Apply" }),
    dialog.getByRole("button", { name: "Remove link" }),
  ]) {
    const box = await element.boundingBox();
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
  await page.setViewportSize({ width: 1280, height: 720 });
  await description.press("ControlOrMeta+Enter");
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

  await visit(page, `/projects/${garden.key}?view=board`);
  await page.getByRole("button", { name: "New task in In Progress" }).click();
  await expect(dialog.getByLabel("Status", { exact: true })).toHaveValue(/.+/);
  await expect(
    dialog.getByLabel("Status", { exact: true }).locator("option:checked"),
  ).toHaveText("In Progress");
  await page.keyboard.type("Prune the roses");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Prune the roses" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Status: In Progress" }),
  ).toBeAttached();

  await visit(page, "/inbox");
  await page.getByRole("button", { name: "Create new task" }).click();
  const projectField = dialog.getByRole("combobox", { name: "Project" });
  await expect(projectField).toBeFocused();
  await expect(projectField).toHaveValue("");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Mulch the beds");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Choose a project.")).toBeVisible();
  await expect(projectField).toHaveAttribute("aria-invalid", "true");
  await expect(projectField).toBeFocused();
  await projectField.selectOption({ label: garden.name });
  await dialog.getByRole("textbox", { name: "Title" }).fill("");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Enter a title.")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await page.keyboard.type("Mulch the beds");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(
    page.getByRole("heading", { name: "Mulch the beds" }),
  ).toBeVisible();
});

test("a refused creation keeps everything typed and says why at the field, a second click while it is sent creates one task, closing keeps the draft until Discard, and signing out forgets it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const helper = await newReader(api, garden);
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);

  await page.getByRole("button", { name: "New task", exact: true }).click();
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Fix the gate");
  await dialog.getByRole("textbox", { name: "Description" }).click();
  await page.keyboard.type("The latch sticks.");
  await dialog.getByLabel("Priority").selectOption({ label: "High" });
  const assignee = dialog.getByLabel("Assignee");
  await assignee.selectOption({ label: helper.user.displayName });
  await api.request(removeProjectMemberRoute, {
    params: { key: garden.key, actorId: helper.user.id },
  });
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(assignee).toHaveAttribute("aria-invalid", "true");
  await expect(assignee).toBeFocused();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Fix the gate",
  );
  await expect(dialog.getByRole("textbox", { name: "Description" })).toHaveText(
    "The latch sticks.",
  );
  await expect(dialog.getByLabel("Priority")).toHaveValue("2");

  await assignee.selectOption({ label: "No assignee" });
  const creations: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/tasks"
    ) {
      creations.push(request.url());
    }
  });
  await page.route("**/api/v1/tasks", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fallback();
  });
  const create = dialog.getByRole("button", { name: "Create task" });
  await create.click();
  await create.click({ force: true });
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await expect(
    page.getByRole("heading", { name: "Fix the gate" }),
  ).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  expect(creations).toHaveLength(1);
  const created = await reader.api.requestAll(listTasksRoute, {
    query: { project: garden.key, q: "gate" },
  });
  expect(created.map((task) => task.title)).toEqual(["Fix the gate"]);

  await visit(page, `/projects/${garden.key}`);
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
  await visit(page, `/projects/${garden.key}`);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue("");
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
  await signIn(page, reader.credentials);

  await visit(page, `/projects/${garden.key}?view=board`);
  await page.getByRole("button", { name: "New task in Todo" }).click();
  const dialog = composer(page);
  const projectField = dialog.getByRole("combobox", { name: "Project" });
  const projectNames = await projectField.locator("option").allTextContents();
  expect(projectNames).toContain(garden.name);
  expect(projectNames).toContain(orchard.name);
  expect(projectNames).not.toContain(hidden.name);
  const assignee = dialog.getByLabel("Assignee");
  await expect(assignee.locator("option")).toContainText([
    "No assignee",
    gardener.user.displayName,
  ]);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Pick apples");
  await assignee.selectOption({ label: gardener.user.displayName });

  await projectField.selectOption({ label: orchard.name });
  await expect(dialog.getByLabel("Status", { exact: true })).toHaveValue("");
  await expect(assignee).toHaveValue("");
  await expect(assignee.locator("option")).not.toContainText([
    gardener.user.displayName,
  ]);
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Pick apples",
  );

  await assignee.selectOption({ label: reader.user.displayName });
  await projectField.selectOption({ label: garden.name });
  await expect(assignee.locator("option:checked")).toHaveText(
    reader.user.displayName,
  );
});

test("the command menu finds tasks by title and by current or earlier identifier, shows at most ten, never a task of a project the person cannot see, says when nothing matches, and shows an error instead of results when the search fails", async ({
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
  await expect(found).toHaveCount(10);
  expect(searches.length).toBeLessThan(word.length);
  await expect(found.filter({ hasText: hidden.key })).toHaveCount(0);
  await expect(found.filter({ hasText: secret.identifier })).toHaveCount(0);

  const [first] = tasks;
  if (first === undefined) throw new Error("Twelve tasks were created");
  await menu.getByRole("combobox").fill(first.identifier);
  await expect(found).toHaveCount(1);
  await expect(found).toContainText(first.title);
  await page.keyboard.press("Escape");

  const renamed = await api.request(updateProjectRoute, {
    params: { key: garden.key },
    body: { key: `M${suffix().toUpperCase()}` },
  });
  await page.keyboard.press("Control+k");
  await menu.getByRole("combobox").fill(first.identifier);
  await expect(found).toHaveCount(1);
  await expect(found).toContainText(`${renamed.key}-`);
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

test("on a task, the command menu opens the status and priority pickers, subscribes and unsubscribes, and starts a task in the same project; each picker and dialog gives focus back when closed", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const task = await newTask(api, garden, `Trim the hedge ${suffix()}`);
  await signIn(page, reader.credentials);
  await visit(page, `/tasks/${task.identifier}`);

  await page.keyboard.press("Control+k");
  const menu = commandMenu(page);
  await expect(
    menu.getByRole("group", { name: task.identifier }).getByRole("option"),
  ).toHaveText(["Change status…", "Change priority…", "Subscribe"]);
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
  await expect(dialog.getByRole("combobox", { name: "Project" })).toHaveValue(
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
  await expect(
    page.getByRole("button", { name: "Priority: High" }),
  ).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Properties" }),
  ).toHaveAttribute("aria-expanded", "true");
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
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}?view=board`);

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

  await visit(page, `/projects/${garden.key}`);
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

test("single-key shortcuts turn off and on from the command menu and stay so after a reload, while Ctrl+K and the buttons keep working", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await newTask(api, garden, `Sweep ${suffix()}`, "Todo");
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);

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
  await expect(
    commandMenu(page).getByRole("option", {
      name: "Create new task",
      exact: true,
    }),
  ).toBeVisible();
  await expect(commandMenu(page).locator("kbd")).toHaveCount(0);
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
  await signIn(page, reader.credentials);

  const header = page.getByRole("banner");
  await header.getByRole("button", { name: "Create new task" }).click();
  const dialog = composer(page);
  await expect(dialog.getByRole("combobox", { name: "Project" })).toBeFocused();
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByText("Choose a project.")).toBeVisible();
  const sideways = () =>
    page.evaluate<boolean>(
      "document.documentElement.scrollWidth > window.innerWidth",
    );
  expect(await sideways()).toBe(false);
  await page.keyboard.press("Escape");

  await header.getByRole("button", { name: "Command menu" }).click();
  await expect(commandMenu(page).getByRole("combobox")).toBeFocused();
  expect(await sideways()).toBe(false);
  await page.keyboard.press("Escape");
  await expect(
    header.getByRole("button", { name: "Command menu" }),
  ).toBeFocused();
});
