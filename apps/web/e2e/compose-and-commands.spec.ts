import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  defaultStatusColors,
  deleteStatusRoute,
  listStatusesRoute,
  listTaskSubscribersRoute,
  listTasksRoute,
  type Project,
  problemType,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type Task,
  updateProjectRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { moveFocusTo } from "./acceptance/keyboard.ts";
import { expectNoHorizontalScroll, uncoveredWhole } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, type Reader, workspace } from "./people.ts";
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

function chip(page: Page, name: string | RegExp): Locator {
  return composer(page).getByRole("button", { name, exact: true });
}

async function chooseProperty(page: Page, trigger: string, choice: string) {
  await chip(page, trigger).click();
  await page.getByRole("menuitem", { name: choice, exact: true }).click();
}

function nextCreation(page: Page) {
  return page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/tasks",
  );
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
  await expect(activeOption(page)).toHaveText(option);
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

test("C opens New task in the project the page shows with the title focused, a board column sets its status, and using the project's default omits status from the request", async ({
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
  await expect(chip(page, "Status: Backlog")).toHaveText("Backlog");
  await chooseProperty(page, "Status: Backlog", "Todo");
  await chooseProperty(page, "Status: Todo", "Default (Backlog)");
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.getByRole("textbox", { name: "Title" }).fill("Water the ferns");
  const description = dialog.getByRole("textbox", { name: "Description" });
  await description.fill("Water slowly.");
  await description.press("ControlOrMeta+A");
  await description.press("ControlOrMeta+K");
  const link = dialog.getByLabel("Link", { exact: true });
  await link.fill("https://example.test");
  await link.press("Enter");
  await description.press("ControlOrMeta+K");
  await expect(async () => {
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
  }).toPass({ timeout: 5_000 });
  await dialog.getByRole("button", { name: "Remove link" }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  const defaultCreation = nextCreation(page);
  await description.press("ControlOrMeta+Enter");
  expect((await defaultCreation).postDataJSON()).not.toHaveProperty("statusId");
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
  await expect(chip(page, "Status: In Progress")).toHaveText("In Progress");
  await page.keyboard.type("Prune the roses");
  await expect(chip(page, "Create task")).toBeEnabled();
  const columnCreation = nextCreation(page);
  await page.keyboard.press("Enter");
  expect((await columnCreation).postDataJSON()).toHaveProperty(
    "statusId",
    expect.any(String),
  );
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

test("a refused creation at 640 by 400 keeps the draft and reveals the focused chip and its error, repeated submissions create one task, dismissal keeps the draft until Discard, and signing out forgets it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const helper = await newReader(api, garden);
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);

  await page.setViewportSize({ width: 640, height: 400 });
  await page.getByRole("button", { name: "New task", exact: true }).click();
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Fix the gate");
  const description = dialog.getByRole("textbox", { name: "Description" });
  const draftLines = [
    "The latch sticks.",
    "Check for loose screws.",
    "Clean the strike plate.",
    "Check the alignment.",
    "Replace the latch if it still sticks.",
    "Test the gate from both sides.",
  ];
  await description.click();
  for (const [index, line] of draftLines.entries()) {
    if (index > 0) await page.keyboard.press("Enter");
    await page.keyboard.type(line);
  }
  await chooseProperty(page, "Status: Backlog", "Todo");
  await chooseProperty(page, "Priority: No priority", "High");
  await chooseProperty(page, "Assignee: No assignee", helper.user.displayName);
  const assignee = chip(page, `Assignee: ${helper.user.displayName}`);
  await api.request(removeProjectMemberRoute, {
    params: { key: garden.key, actorId: helper.user.id },
  });
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(assignee).toHaveAttribute("aria-invalid", "true");
  await expect(assignee).toHaveAccessibleDescription(/.+/);
  await expect(assignee).toBeFocused();
  const message = assignee
    .locator("..")
    .getByText(
      "An assignee, delegate, or subscriber must be an active member of the project",
    );
  for (const target of [assignee, message]) {
    await expect(target).toBeInViewport({ ratio: 1 });
    await expect.poll(() => target.evaluate(uncoveredWhole)).toBeNull();
  }
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Fix the gate",
  );
  await expect(description.locator("p")).toHaveText(draftLines);
  await expect(chip(page, "Status: Todo")).toBeVisible();
  await expect(chip(page, "Priority: High")).toBeVisible();

  await chooseProperty(
    page,
    `Assignee: ${helper.user.displayName}`,
    "No assignee",
  );
  const creations: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/v1/tasks"
    ) {
      creations.push(request.url());
    }
  });
  const sending = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() === "POST") await sending.promise;
    await route.fallback();
  });
  const create = dialog.getByRole("button", { name: "Create task" });
  try {
    await create.click();
    await expect(create).toBeDisabled();
    await create.click({ force: true });
    await description.press("ControlOrMeta+Enter");
    await page.keyboard.press("Escape");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  } finally {
    sending.resolve();
  }
  await expect(
    page.getByRole("heading", { name: "Fix the gate" }),
  ).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  expect(creations).toHaveLength(1);
  const created = await reader.api.requestAll(listTasksRoute, {
    query: { project: garden.key, q: "gate" },
  });
  expect(created.map((task) => task.title)).toEqual(["Fix the gate"]);

  await page.setViewportSize({ width: 1280, height: 720 });
  await visit(page, `/projects/${garden.key}`);
  await page.keyboard.press("c");
  await page.keyboard.type("Paint the shed");
  await chooseProperty(page, "Status: Backlog", "In Progress");
  await chooseProperty(page, "Priority: No priority", "Medium");
  await chooseProperty(page, "Assignee: No assignee", reader.user.displayName);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Paint the shed",
  );
  await expect(chip(page, "Status: In Progress")).toBeVisible();
  await expect(chip(page, "Priority: Medium")).toBeVisible();
  await expect(
    chip(page, `Assignee: ${reader.user.displayName}`),
  ).toBeVisible();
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
  await expect(chip(page, "Status: Backlog")).toBeEnabled();
  await expect(chip(page, "Priority: No priority")).toBeEnabled();
  await expect(chip(page, "Assignee: No assignee")).toBeEnabled();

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

test("a reopened draft drops a deleted status and a removed assignee from the chips and the create request", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const helper = await newReader(api, garden);
  const status = await api.request(createStatusRoute, {
    params: { key: garden.key },
    body: {
      name: "Ready for review",
      type: "unstarted",
      color: defaultStatusColors.unstarted,
    },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: garden.key },
  });
  const backlog = statuses.find(({ name }) => name === "Backlog");
  if (backlog === undefined) throw new Error("A new project has a backlog");

  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);
  const open = page.getByRole("button", { name: "New task", exact: true });
  await open.click();
  const dialog = composer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Tie the vines");
  await chooseProperty(page, "Status: Backlog", status.name);
  await chooseProperty(page, "Assignee: No assignee", helper.user.displayName);
  await expect(chip(page, `Status: ${status.name}`)).toHaveText(status.name);
  await expect(chip(page, `Assignee: ${helper.user.displayName}`)).toHaveText(
    helper.user.displayName,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await Promise.all([
    api.request(deleteStatusRoute, {
      params: { id: status.id },
      query: { moveTo: backlog.id },
    }),
    api.request(removeProjectMemberRoute, {
      params: { key: garden.key, actorId: helper.user.id },
    }),
  ]);
  await open.click();
  await expect(chip(page, "Status: Backlog")).toHaveText("Backlog");
  await expect(chip(page, "Assignee: No assignee")).toHaveText("Assignee");
  const creation = nextCreation(page);
  await dialog.getByRole("button", { name: "Create task" }).click();
  const body = (await creation).postDataJSON();
  expect(body).not.toHaveProperty("statusId");
  expect(body).not.toHaveProperty("assigneeId");
  await expect(
    page.getByRole("heading", { name: "Tie the vines" }),
  ).toBeVisible();
});

test.describe("when a reopened draft has no cached property options", () => {
  test.use({ serviceWorkers: "block" });

  for (const { action, title } of [
    {
      action: "retry",
      title:
        "failed status and assignee lookups block creation until Retry verifies the saved choices, and the request uses the values on the chips",
    },
    {
      action: "clear",
      title:
        "clearing unverified status and assignee choices allows creation and omits both properties from the request",
    },
  ]) {
    test(title, async ({ page }) => {
      const { api } = await workspace();
      const garden = await newProject(api, "Garden");
      const reader = await newReader(api, garden);
      const { data: statuses } = await api.request(listStatusesRoute, {
        params: { key: garden.key },
      });
      const todo = statuses.find(({ name }) => name === "Todo");
      if (todo === undefined) throw new Error("A new project has Todo");

      await page.clock.install();
      await signIn(page, reader.credentials);
      await visit(page, "/inbox");
      const open = page.getByRole("button", { name: "Create new task" });
      await open.click();
      const dialog = composer(page);
      const create = dialog.getByRole("button", { name: "Create task" });
      const titleField = dialog.getByRole("textbox", { name: "Title" });
      const description = dialog.getByRole("textbox", { name: "Description" });
      await dialog
        .getByRole("combobox", { name: "Project" })
        .selectOption(garden.id);
      await titleField.fill("Prepare the greenhouse");
      await description.fill("Gather the seed trays.");
      await chooseProperty(page, "Status: Backlog", todo.name);
      await chooseProperty(
        page,
        "Assignee: No assignee",
        reader.user.displayName,
      );
      await expect(create).toBeEnabled();
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toHaveCount(0);
      await page.clock.fastForward("05:01");

      const allowedLookups = new Set<string>();
      const releaseLookups = Promise.withResolvers<void>();
      for (const lookup of ["statuses", "members"]) {
        await page.route(
          (url) => url.pathname === `/api/v1/projects/${garden.key}/${lookup}`,
          async (route) => {
            if (allowedLookups.has(lookup)) return route.fallback();
            await releaseLookups.promise;
            await route.fulfill({
              status: 500,
              contentType: "application/problem+json",
              json: { title: "Lookup failed", status: 500 },
            });
          },
        );
      }
      const creations: string[] = [];
      await page.route("**/api/v1/tasks", (route) => {
        if (route.request().method() === "POST") {
          creations.push(route.request().url());
          allowedLookups.add("statuses");
          allowedLookups.add("members");
        }
        return route.fallback();
      });

      try {
        await open.click();
        await expect(chip(page, "Status: Unverified")).toBeVisible();
        await expect(chip(page, "Assignee: Unverified")).toBeVisible();
        await expect(create).toBeDisabled();
        await expect(
          dialog.getByText("Checking the saved status…"),
        ).toBeVisible();
        await expect(
          dialog.getByText("Checking the saved assignee…"),
        ).toBeVisible();
      } finally {
        releaseLookups.resolve();
      }

      for (const { property, lookup, chipName } of [
        {
          property: "status",
          lookup: "statuses",
          chipName:
            action === "retry" ? `Status: ${todo.name}` : "Status: Default",
        },
        {
          property: "assignee",
          lookup: "members",
          chipName:
            action === "retry"
              ? `Assignee: ${reader.user.displayName}`
              : "Assignee: No assignee",
        },
      ]) {
        const retry = chip(page, `Retry ${property} lookup`);
        const clear = chip(page, `Clear saved ${property}`);
        await expect(
          dialog.getByText(`Could not verify the saved ${property}.`),
        ).toBeVisible();
        await expect(retry).toBeEnabled();
        await expect(clear).toBeEnabled();
        await expect(create).toBeDisabled();
        await titleField.press("Enter");
        await expect(titleField).toHaveValue("Prepare the greenhouse");
        if (action === "retry") allowedLookups.add(lookup);
        await moveFocusTo(page, "Tab", action === "retry" ? retry : clear);
        await page.keyboard.press("Enter");
        await expect(chip(page, chipName)).toBeVisible();
      }

      await expect(create).toBeEnabled();
      await expect(description).toContainText("Gather the seed trays.");
      const creation = nextCreation(page);
      await create.click();
      const body = (await creation).postDataJSON();
      if (action === "retry") {
        expect(body).toMatchObject({
          statusId: todo.id,
          assigneeId: reader.user.id,
        });
      } else {
        expect(body).not.toHaveProperty("statusId");
        expect(body).not.toHaveProperty("assigneeId");
      }
      await expect(
        page.getByRole("heading", { name: "Prepare the greenhouse" }),
      ).toBeVisible();
      expect(creations).toHaveLength(1);
    });
  }
});

test("submitting closes the open picker, disables all chips while sending, and focuses Assignee when the server rejects it", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await composer(page)
    .getByRole("textbox", { name: "Title" })
    .fill("Turn the soil");
  await chooseProperty(page, "Assignee: No assignee", reader.user.displayName);
  const assignee = chip(page, `Assignee: ${reader.user.displayName}`);
  const status = chip(page, "Status: Backlog");
  const reason = "Choose an active project member.";
  const sending = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await sending.promise;
    await route.fulfill({
      status: 400,
      contentType: "application/problem+json",
      json: {
        type: problemType("validation"),
        title: "Request validation failed",
        status: 400,
        errors: [{ in: "body", pointer: "/assigneeId", detail: reason }],
      },
    });
  });

  const menu = page.getByRole("menu");
  const create = chip(page, "Create task");
  await expect(create).toBeEnabled();
  await status.click();
  await expect(menu).toBeVisible();
  try {
    const creation = nextCreation(page);
    await page
      .locator('[role="dialog"] form')
      .evaluate((form: HTMLFormElement) => {
        form.requestSubmit();
      });
    await creation;
    await expect(menu).toHaveCount(0);
    for (const button of [
      status,
      chip(page, "Priority: No priority"),
      assignee,
    ]) {
      await expect(button).toBeDisabled();
      await button.click({ force: true });
      await expect(menu).toHaveCount(0);
    }
  } finally {
    sending.resolve();
  }
  await expect(assignee).toBeEnabled();
  await expect(assignee).toHaveAccessibleDescription(reason);
  await expect(assignee).toBeFocused();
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
  await dialog.getByRole("textbox", { name: "Title" }).fill("Pick apples");
  await expect(chip(page, "Status: Todo")).toBeEnabled();
  await chooseProperty(page, "Priority: No priority", "High");
  const unassigned = chip(page, "Assignee: No assignee");
  const menu = page.getByRole("menu");
  await unassigned.click();
  await expect(
    menu.getByRole("menuitem", { name: "No assignee", exact: true }),
  ).toBeVisible();
  await menu
    .getByRole("menuitem", { name: gardener.user.displayName, exact: true })
    .click();
  await expect(
    chip(page, `Assignee: ${gardener.user.displayName}`),
  ).toBeVisible();

  await projectField.selectOption({ label: orchard.name });
  await expect(chip(page, "Status: Backlog")).toBeEnabled();
  await expect(chip(page, "Priority: High")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Pick apples",
  );
  await unassigned.click();
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole("menuitem", {
      name: gardener.user.displayName,
      exact: true,
    }),
  ).toHaveCount(0);
  await menu
    .getByRole("menuitem", { name: reader.user.displayName, exact: true })
    .click();
  await projectField.selectOption({ label: garden.name });
  await expect(projectField).toHaveValue(garden.id);
  await expect(
    chip(page, `Assignee: ${reader.user.displayName}`),
  ).toBeEnabled();
  const creation = nextCreation(page);
  await dialog.getByRole("button", { name: "Create task" }).click();
  expect((await creation).postDataJSON()).not.toHaveProperty("statusId");
  await expect(
    page.getByRole("heading", { name: "Pick apples", exact: true }),
  ).toBeVisible();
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
  await pressInTheMenu(page, "single-key", "Turn on single-key shortcuts");
  await blur(page);
  await page.keyboard.press("c");
  await expect(composer(page)).toBeVisible();
});

test("the three New task property chips share a row below Description at 1440 pixels and wrap without horizontal scrolling at 390 pixels", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);
  await page.getByRole("button", { name: "New task", exact: true }).click();

  const dialog = composer(page);
  const description = dialog.getByRole("textbox", { name: "Description" });
  const chips = [
    { name: "Status: Backlog", text: "Backlog" },
    { name: "Priority: No priority", text: "No priority" },
    { name: "Assignee: No assignee", text: "Assignee" },
  ];
  for (const { name, text } of chips) {
    await expect(chip(page, name)).toHaveText(text);
    await expect(chip(page, name).locator("svg")).toBeVisible();
  }

  for (const { width, height, rows } of [
    { width: 1440, height: 900, rows: 1 },
    { width: 390, height: 844, rows: 2 },
  ]) {
    await page.setViewportSize({ width, height });
    await expectNoHorizontalScroll(page);
    await expect(async () => {
      const bounds = await dialog.boundingBox();
      const editor = await description.boundingBox();
      if (bounds === null || editor === null)
        throw new Error("Composer is laid out");
      const positions = new Set<number>();
      for (const { name } of chips) {
        const box = await chip(page, name).boundingBox();
        if (box === null) throw new Error(`${name} is laid out`);
        positions.add(box.y);
        expect(box.y).toBeGreaterThanOrEqual(editor.y + editor.height);
        expect(box.x).toBeGreaterThanOrEqual(bounds.x);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
        expect(box.width).toBeGreaterThanOrEqual(24);
        expect(box.height).toBeGreaterThanOrEqual(24);
      }
      expect(positions.size).toBe(rows);
      expect(
        await dialog.evaluate((element) =>
          [element, ...element.querySelectorAll("form, form > div")].every(
            (region) => region.scrollWidth <= region.clientWidth,
          ),
        ),
      ).toBe(true);
    }).toPass({ timeout: 5_000 });
  }
});

test("at 390 pixels the property menus wrap long labels and show both member names in full", async ({
  page,
}) => {
  const { api } = await workspace();
  const garden = await newProject(api, "Garden");
  const reader = await newReader(api, garden);
  const prefix = "Alexandra Maximiliana Fairweather-Montgomery Winterbourne";
  const names = [`${prefix} North`, `${prefix} South`];
  for (const displayName of names) {
    const handle = `gardener-${suffix()}`;
    const member = await joinByInvite(api, {
      displayName,
      handle,
      email: `${handle}@example.test`,
      password: passphrases.reader,
      role: "member",
    });
    await api.request(setProjectMemberRoute, {
      params: { key: garden.key, actorId: member.id },
      body: { role: "member" },
    });
  }
  const statusName = "WIDE WEB MIGRATION WAITING FOR WORKSPACE APPROVAL";
  await api.request(createStatusRoute, {
    params: { key: garden.key },
    body: {
      name: statusName,
      type: "unstarted",
      color: defaultStatusColors.unstarted,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await visit(page, `/projects/${garden.key}`);
  await page.getByRole("button", { name: "New task", exact: true }).click();

  const menu = page.getByRole("menu");
  for (const { trigger, labels } of [
    { trigger: "Status: Backlog", labels: [statusName] },
    { trigger: "Assignee: No assignee", labels: names },
  ]) {
    await chip(page, trigger).click();
    await expectNoHorizontalScroll(page);
    for (const name of labels) {
      const item = menu.getByRole("menuitem", { name, exact: true });
      await expect(item).toBeInViewport({ ratio: 1 });
      await expect
        .poll(() =>
          item.getByText(name, { exact: true }).evaluate((label) => {
            const range = document.createRange();
            range.selectNodeContents(label);
            const lines = [...range.getClientRects()];
            const item = label.closest('[role="menuitem"]');
            const menu = item?.closest('[role="menu"]');
            if (item === null || menu == null) return false;
            const row = item.getBoundingClientRect();
            const bounds = menu.getBoundingClientRect();
            return (
              lines.length > 1 &&
              lines.every(
                (line) =>
                  line.left >= Math.max(row.left, bounds.left) &&
                  line.right <= Math.min(row.right, bounds.right) &&
                  line.top >= Math.max(row.top, bounds.top) &&
                  line.bottom <= Math.min(row.bottom, bounds.bottom),
              )
            );
          }),
        )
        .toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(chip(page, trigger)).toBeFocused();
  }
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
