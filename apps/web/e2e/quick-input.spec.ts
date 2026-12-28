import {
  createOutcomeRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createWebhookRoute,
  getOutcomeRoute,
  getTaskRoute,
  listStatusesRoute,
  removeProjectMemberRoute,
  updateTaskRoute,
  updateWebhookRoute,
} from "@resolay/schema";
import { answered } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function newTeam() {
  const { api } = await workspace();
  const key = `K${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Garden ${key}` },
  });
  return { api, project };
}

async function openComposer(page: Page) {
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  return dialog;
}

test("status and priority menus keep the current value on a second Enter", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const done = statuses.find(({ name }) => name === "Done");
  if (!done) throw new Error("The team needs a Done status");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Water the beds",
      statusId: done.id,
      priority: 4,
    },
  });
  await installApiSession(page, reader.api);
  const menu = page.getByRole("menu");
  for (const path of [
    `/tasks/${task.identifier}`,
    `/teams/${project.key}?view=list`,
    `/teams/${project.key}?view=board`,
  ]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const link = page.getByRole("link", { name: task.identifier });
    for (const [key, label] of [
      ["s", "Done"],
      ["p", "Low"],
    ] as const) {
      if (path.startsWith("/teams/")) await link.focus();
      await page.keyboard.press(key);
      await expect(
        menu.getByRole("menuitem", { name: label, exact: true }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(menu).toBeHidden();
    }
    const stored = await api.request(getTaskRoute, {
      params: { ref: task.id },
      query: {},
    });
    expect(stored).toMatchObject({ statusId: done.id, priority: 4 });
  }

  const dialog = await openComposer(page);
  for (const [field, label] of [
    ["Status", "Done"],
    ["Priority", "Low"],
  ] as const) {
    await dialog
      .getByRole("button", { name: new RegExp(`^${field}:`) })
      .press("Enter");
    await menu
      .getByRole("menuitem", { name: label, exact: true })
      .press("Enter");
    const chip = dialog.getByRole("button", { name: `${field}: ${label}` });
    await chip.press("Enter");
    await expect(
      menu.getByRole("menuitem", { name: label, exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(chip).toBeVisible();
  }
});

test("the current status is visible in a menu with 24 statuses", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  let current = data.at(-1);
  for (let count = data.length + 1; count <= 24; count++) {
    current = await api.request(createStatusRoute, {
      params: { key: project.key },
      body: { name: `Round ${count}`, type: "unstarted", color: "#82868e" },
    });
  }
  if (!current) throw new Error("The team needs a status");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      statusId: current.id,
      title: "Review the order",
    },
  });
  await page.setViewportSize({ width: 1280, height: 610 });
  await openSignedIn(page, api);
  const name = current.name;
  const item = page.getByRole("menuitem", { name, exact: true });
  const check = async (surface: string) => {
    let geometry: unknown;
    await expect
      .poll(
        async () => {
          geometry = await item.evaluate((entry) => {
            const menu = entry.closest('[role="menu"]');
            if (!(entry instanceof HTMLElement) || !menu)
              throw new Error("The status entry has no HTML menu");
            const box = entry.getBoundingClientRect();
            const container = menu.getBoundingClientRect();
            return {
              focused: document.activeElement === entry,
              inside:
                box.top >= container.top &&
                box.bottom <= container.bottom &&
                box.left >= container.left &&
                box.right <= container.right,
              scrollTop: menu.scrollTop,
              clientHeight: menu.clientHeight,
              offsetTop: entry.offsetTop,
            };
          });
          return geometry;
        },
        {
          message: `The current status is focused and inside the menu on ${surface}`,
        },
      )
      .toMatchObject({ focused: true, inside: true })
      .catch((error: unknown) => {
        throw new Error(`${surface}: ${JSON.stringify(geometry)}`, {
          cause: error,
        });
      });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();
  };

  for (const surface of ["list", "board", "task page"] as const) {
    const path =
      surface === "task page"
        ? `/tasks/${task.identifier}`
        : `/teams/${project.key}?view=${surface}`;
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    if (surface !== "task page") {
      await page.getByRole("link", { name: task.identifier }).focus();
    }
    await page.keyboard.press("s");
    await check(surface);
  }

  await page.goto(`/teams/${project.key}`);
  const dialog = await openComposer(page);
  await dialog.getByRole("button", { name: /^Status:/ }).press("Enter");
  await item.press("Enter");
  await dialog.getByRole("button", { name: `Status: ${name}` }).press("Enter");
  await check("New task");
});

test("an unsent hand-off keeps its recipient and note together", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const first = await newReader(api, project);
  const second = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Move the planters",
      assigneeId: reader.user.id,
    },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const trigger = page.getByRole("button", { name: "Delegate to…" });
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const recipient = dialog.getByRole("combobox", { name: "Delegate" });
  const note = dialog.getByRole("textbox", { name: "Hand-off note" });
  await trigger.press("Enter");
  await recipient.selectOption(first.user.id);
  await note.fill("Check the roots");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await trigger.press("Enter");
  await expect(note).toHaveText("Check the roots");
  await expect(recipient).toHaveValue(first.user.id);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { delegateId: first.user.id },
  });
  await page.reload();
  await trigger.press("Enter");
  await expect(recipient).toHaveValue("");
  await expect(
    recipient.getByRole("option", { name: first.user.displayName }),
  ).toHaveCount(0);
  await expect(note).toHaveText("Check the roots");
  await recipient.selectOption(second.user.id);
  await dialog
    .getByRole("button", { name: "Delegate", exact: true })
    .press("Enter");
  await expect(dialog).toBeHidden();
  expect(
    (await api.request(getTaskRoute, { params: { ref: task.id }, query: {} }))
      .delegateId,
  ).toBe(second.user.id);
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { delegateId: null },
  });
  await page.reload();
  await trigger.press("Enter");
  await expect(
    recipient.getByRole("option", { name: second.user.displayName }),
  ).toHaveCount(1);
  await expect(recipient).toHaveValue("");
  await expect(note).toBeEmpty();
});

test("enter on the project lead keeps the current lead, even when they are absent from the menu", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const lead = await newReader(api, project);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Plant the garden",
      leadTeamId: project.id,
      leadId: lead.user.id,
    },
  });
  const storedLead = async () =>
    (await api.request(getOutcomeRoute, { params: { id: outcome.id } })).leadId;
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const trigger = page.getByRole("button", {
    name: `Lead: ${lead.user.displayName}`,
  });
  const menu = page.getByRole("menu", { name: /^Lead:/ });
  await expect(trigger).toBeEnabled();
  await trigger.press("Enter");
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  expect(await storedLead()).toBe(lead.user.id);

  await api.request(removeProjectMemberRoute, {
    params: { key: project.key, actorId: lead.user.id },
  });
  await page.reload();
  await expect(trigger).toBeEnabled();
  await trigger.press("Enter");
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toHaveCount(0);
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeFocused();
  expect(await storedLead()).toBe(lead.user.id);
});

test("the current lead gets focus when the people arrive while the menu is open", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const lead = await newReader(api, project);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Plant the garden",
      leadTeamId: project.id,
      leadId: lead.user.id,
    },
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/api/v1/projects/${project.key}/members`,
    async (route) => {
      held.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const trigger = page.getByRole("button", {
    name: `Lead: ${lead.user.displayName}`,
  });
  const menu = page.getByRole("menu", { name: /^Lead:/ });
  await expect(trigger).toBeEnabled();
  await held.promise;
  await trigger.press("Enter");
  await expect(menu).toBeFocused();
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toHaveCount(0);
  release.resolve();
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toBeFocused();
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      request.url().endsWith(`/outcomes/${outcome.id}`)
    )
      patches.push(request.postDataJSON());
  });
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(patches).toEqual([]);
  const stored = await api.request(getOutcomeRoute, {
    params: { id: outcome.id },
  });
  expect(stored.leadId).toBe(lead.user.id);
  const saved = answered(page, "PATCH", new RegExp(`/outcomes/${outcome.id}$`));
  await trigger.press("Enter");
  await menu
    .getByRole("menuitem", { name: "No lead", exact: true })
    .press("Enter");
  expect((await saved).status()).toBe(200);
  expect(patches).toEqual([{ leadId: null }]);
});

test("an arrow key in the project lead menu keeps focus when the people arrive", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const lead = await newReader(api, project);
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Plant the garden",
      leadTeamId: project.id,
      leadId: lead.user.id,
    },
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === `/api/v1/projects/${project.key}/members`,
    async (route) => {
      held.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  await openSignedIn(page, api, `/project/${outcome.id}`);
  const trigger = page.getByRole("button", {
    name: `Lead: ${lead.user.displayName}`,
  });
  const menu = page.getByRole("menu", { name: /^Lead:/ });
  await expect(trigger).toBeEnabled();
  await held.promise;
  await trigger.press("Enter");
  await expect(menu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const noLead = menu.getByRole("menuitem", { name: "No lead", exact: true });
  await expect(noLead).toBeFocused();
  release.resolve();
  await expect(
    menu.getByRole("menuitem", { name: lead.user.displayName }),
  ).toBeVisible();
  await expect(noLead).toBeFocused();
});

test("a pending create holds the title and description in place and a refusal makes them editable again", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    requested.resolve();
    await release.promise;
    await route.fulfill({ status: 503, body: "Unavailable" });
  });
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  const dialog = await openComposer(page);
  const title = dialog.getByRole("textbox", { name: "Title" });
  const description = dialog.getByRole("textbox", { name: "Description" });
  await title.fill("Prune the roses");
  await description.fill("Start with the west bed");
  const create = dialog.getByRole("button", { name: "Create task" });
  await expect(create).toBeEnabled();
  await page.keyboard.press("Control+Enter");
  await requested.promise;
  try {
    await expect(description).toBeFocused();
    await page.keyboard.type(" later");
    await expect.soft(description).toHaveText("Start with the west bed");
    await title.focus();
    await page.keyboard.type(" today");
    await expect.soft(title).toHaveValue("Prune the roses");
    await expect(title).toBeFocused();
  } finally {
    release.resolve();
  }
  await expect(create).toBeEnabled();
  await expect(title).toHaveValue("Prune the roses");
  await expect(description).toHaveText("Start with the west bed");
  await expect(title).toBeFocused();
  await expect(description).toBeEditable();
  await page.keyboard.press("End");
  await page.keyboard.type(" today");
  await expect(title).toHaveValue("Prune the roses today");
});

test("a pending create closes suggestions and keeps checklist edits out of the draft it retries", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const descriptions: string[] = [];
  await page.route("**/api/v1/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    descriptions.push(route.request().postDataJSON().description);
    requested.resolve();
    await release.promise;
    await route.fulfill({ status: 503, body: "Unavailable" });
  });
  await openSignedIn(page, reader.api, `/teams/${project.key}`);
  const dialog = await openComposer(page);
  await dialog.getByRole("textbox", { name: "Title" }).fill("Check the beds");
  const description = dialog.getByRole("textbox", { name: "Description" });
  const suggestions = dialog.getByRole("listbox", { name: "Commands" });
  await description.click();
  await page.keyboard.type("/check");
  await expect(
    suggestions.getByRole("option", { name: "Checklist" }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Check the roots");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(suggestions).toBeVisible();
  const checkbox = description.getByRole("checkbox", { name: "Done" });
  const create = dialog.getByRole("button", { name: "Create task" });
  await expect(create).toBeEnabled();
  await page.keyboard.press("Control+Enter");
  await requested.promise;
  try {
    await expect(description).toHaveAttribute("contenteditable", "false");
    await expect.soft(suggestions).toBeHidden();
    await checkbox.click();
    await expect.soft(checkbox).not.toBeChecked();
  } finally {
    release.resolve();
  }
  await expect(description).toBeEditable();
  await expect(checkbox).not.toBeChecked();
  await expect(create).toBeEnabled();
  await create.click();
  await expect
    .poll(() => descriptions)
    .toEqual(["- [ ] Check the roots\n\n/", "- [ ] Check the roots\n\n/"]);
});

test("due date edits and a clear queue behind a save, even with a priority change between dates", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  await installApiSession(page, reader.api);
  for (const [dueOn, changePriority] of [
    ["2028-03-03", false],
    [null, false],
    ["2028-03-03", true],
  ] as const) {
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title: "Water the beds",
        dueOn: "2028-03-01",
      },
    });
    const params = { ref: task.identifier };
    const saved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
      if (
        route.request().method() !== "PATCH" ||
        route.request().postDataJSON().dueOn !== "2028-03-02"
      )
        return route.fallback();
      const response = await fetchFromItsOwnAddress(route, page.context());
      expect(response.ok()).toBe(true);
      saved.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await page.goto(`/tasks/${task.identifier}`);
    const trigger = page.getByRole("button", { name: /^Due date:/ });
    const date = page.getByLabel("Due date", { exact: true });
    await trigger.press("Enter");
    await date.fill("2028-03-02");
    await date.press("Enter");
    await saved.promise;
    try {
      if (changePriority) {
        await page.getByRole("button", { name: /^Priority:/ }).press("Enter");
        await page.getByRole("menuitem", { name: "High", exact: true }).click();
      }
      if (dueOn === null) {
        await page
          .getByRole("button", { name: "Clear due date" })
          .press("Enter");
      } else {
        await trigger.press("Enter");
        await date.fill(dueOn);
        await date.press("Enter");
      }
    } finally {
      release.resolve();
    }
    await expect
      .soft(trigger)
      .toHaveText(dueOn === null ? "No due date" : /Mar 3/);
    await expect.soft(page.getByRole("alert")).toHaveCount(0);
    const stored = await api.request(getTaskRoute, { params, query: {} });
    expect.soft(stored.dueOn).toBe(dueOn);
    if (changePriority) expect(stored.priority).toBe(2);
  }
});

test("the due date keeps a newer date received while editing and explains why", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Order seedlings",
      dueOn: "2028-03-01",
    },
  });
  const params = { ref: task.identifier };
  await page.clock.install();
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  await page.getByRole("button", { name: /^Due date:/ }).press("Enter");
  const date = page.getByLabel("Due date", { exact: true });
  await date.fill("2028-03-02");
  await api.request(updateTaskRoute, {
    params,
    body: { dueOn: "2028-03-03", title: "Order seedlings and pots" },
  });
  await page.clock.fastForward(5_000);
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    "Order seedlings and pots",
  );
  await expect(date).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Due date:/ })).toHaveText(
    /Mar 3/,
  );
  await expect(page.getByRole("alert")).toContainText(
    "The due date changed while you were editing.",
  );
  expect((await api.request(getTaskRoute, { params, query: {} })).dueOn).toBe(
    "2028-03-03",
  );
});

test("handing back and delegating wait for the note editor", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const other = await newReader(api, project);
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Move the planters",
      assigneeId: reader.user.id,
      delegateId: other.user.id,
    },
  });
  await openSignedIn(page, reader.api);
  const path = `/tasks/${task.identifier}`;
  const patches: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") patches.push(request.postDataJSON());
  });
  const script = "**/assets/markdown-editor-*.js";
  for (const [trigger, submit, delegateId] of [
    ["Take back", "Take back", null],
    ["Delegate to…", "Delegate", other.user.id],
  ] as const) {
    const releaseEditor = Promise.withResolvers<void>();
    await page.route(script, async (route) => {
      await releaseEditor.promise;
      await route.fallback();
    });
    try {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await page
        .getByRole("button", { name: trigger, exact: true })
        .press("Enter");
      const dialog = page.getByRole("dialog", { name: trigger });
      const note = dialog.getByRole("textbox", { name: "Hand-off note" });
      if (delegateId !== null) {
        await dialog
          .getByRole("combobox", { name: "Delegate" })
          .selectOption(delegateId);
      }
      await expect(note).toHaveCount(0);
      await dialog
        .getByRole("button", { name: submit, exact: true })
        .press("Enter");
      releaseEditor.resolve();
      await expect(note).toBeEditable();
      await note.fill("Check the roots");
      await dialog
        .getByRole("button", { name: submit, exact: true })
        .press("Enter");
      await expect(dialog).toHaveCount(0);
      expect(patches.at(-1)).toEqual({
        delegateId,
        handoffNote: "Check the roots",
      });
    } finally {
      releaseEditor.resolve();
    }
  }
  expect(patches).toHaveLength(2);
});

test("the heading receives focus when the last task leaves My tasks or a filtered team list or board", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const todo = statuses.find(({ name }) => name === "Todo");
  if (!todo) throw new Error("The team needs a Todo status");
  const { task } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Raise the trellis",
      assigneeId: reader.user.id,
      statusId: todo.id,
    },
  });
  await openSignedIn(page, reader.api);
  const paths = [
    ["/my-tasks/assigned", "No open tasks assigned or delegated to you"],
    [
      `/teams/${project.key}?view=list&status=${todo.id}`,
      "No tasks match these filters",
    ],
    [
      `/teams/${project.key}?view=board&status=${todo.id}`,
      "No tasks match these filters",
    ],
  ] as const;
  for (const [path, empty] of paths) {
    await api.request(updateTaskRoute, {
      params: { ref: task.identifier },
      body: { statusId: todo.id },
    });
    await page.goto(path);
    await page.getByRole("button", { name: "Status: Todo" }).press("Enter");
    await page.getByRole("menuitem", { name: "Done" }).press("Enter");
    await expect(page.getByText(empty, { exact: true })).toBeVisible();
    await expect.soft(page.getByRole("heading", { level: 1 })).toBeFocused();
  }
});

test("new tasks from team settings and a team webhook start in that team", async ({
  page,
}) => {
  const { api, project: first } = await newTeam();
  const { project } = await newTeam();
  const webhook = await api.request(createWebhookRoute, {
    body: {
      resource: "team",
      teamId: project.id,
      url: `http://127.0.0.1:9/${project.key}`,
    },
  });
  await api.request(updateWebhookRoute, {
    params: { id: webhook.id },
    body: { disabledReason: "paused" },
  });
  await openSignedIn(page, api, `/teams/${first.key}`);
  const draft = await openComposer(page);
  await draft
    .getByRole("textbox", { name: "Title" })
    .fill("Check the seed trays");
  await draft.getByRole("button", { name: "Discard" }).click();
  const settings = `/teams/${project.key}/settings`;
  for (const path of [settings, `${settings}/webhooks/${webhook.id}`]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dialog = await openComposer(page);
    await expect
      .soft(dialog.getByRole("combobox", { name: "Team" }))
      .toHaveValue(project.id);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

test("the common menu fits a long name without spaces at 390 pixels", async ({
  page,
}) => {
  const { api, project } = await newTeam();
  const lead = await newReader(api, project, "W".repeat(100));
  const outcome = await api.request(createOutcomeRoute, {
    body: {
      name: "Weed the garden",
      leadTeamId: project.id,
      leadId: lead.user.id,
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, api, `/project/${outcome.id}`);
  await page.getByRole("button", { name: "Properties" }).click();
  await page.getByRole("button", { name: /^Lead:/ }).click();
  const menu = page.getByRole("menu", { name: /^Lead:/ });
  const item = menu.getByRole("menuitem", { name: lead.user.displayName });
  await expect(item).toHaveAttribute("aria-current", "true");
  const name = item.getByText(lead.user.displayName, { exact: true });
  await expect(name).toHaveCSS("text-overflow", "ellipsis");
  expect(
    await item.evaluate((node) => {
      const label = node.querySelector("span");
      const tick = getComputedStyle(node, "::after");
      return (
        label !== null &&
        label.scrollWidth > label.clientWidth &&
        tick.content.includes("✓") &&
        label.getBoundingClientRect().right + Number.parseFloat(tick.width) <=
          node.getBoundingClientRect().right
      );
    }),
  ).toBe(true);
  await expect
    .poll(() =>
      menu.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return (
          bounds.left >= 0 &&
          bounds.right <= innerWidth &&
          node.scrollWidth <= node.clientWidth
        );
      }),
    )
    .toBe(true);
});
