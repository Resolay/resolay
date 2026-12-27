import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
  listStatusesRoute,
  meRoute,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const owner = await api.request(meRoute);
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `D${suffix}`, name: `Fleet ${suffix}`, visibility: "private" },
  });
  const me = await newReader(api, project, `Mira ${suffix}`);
  const mate = await newReader(api, project, `Milo ${suffix}`);
  const agent = await api.request(createAgentRoute, {
    body: {
      displayName: `Atlas ${suffix}`,
      handle: `atlas-${suffix.toLowerCase()}`,
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: project.key, actorId: agent.id },
    body: { role: "member" },
  });
  const newTask = async (title: string, fields: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          title,
          assigneeId: me.user.id,
          ...fields,
        },
      })
    ).task;
  const stored = (tasks: Task[]) =>
    Promise.all(
      tasks.map(({ id }) =>
        api.request(getTaskRoute, { params: { ref: id }, query: {} }),
      ),
    );
  const notesOf = async (task: Task) => {
    const { data } = await api.request(getTaskTimelineRoute, {
      params: { ref: task.id },
    });
    return data.flatMap((item) =>
      item.kind === "change" && item.handoff ? [item.handoff.body] : [],
    );
  };
  return {
    api,
    owner,
    suffix,
    project,
    me,
    mate,
    agent,
    newTask,
    stored,
    notesOf,
  };
}

const links = (page: Page) => page.locator("main a[data-row]");
const linkOf = (page: Page, task: Task) =>
  page.getByRole("link", { name: task.identifier });
const bar = (page: Page) =>
  page
    .locator("main div")
    .filter({ has: page.getByRole("button", { name: "Clear selection" }) })
    .last();
const notice = (page: Page) =>
  page.getByRole("status").filter({ hasText: /^Changed delegate / });

async function selectAll(page: Page, count: number) {
  await expect(links(page)).toHaveCount(count);
  await links(page).first().focus();
  await page.keyboard.press("Control+a");
  await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
    `${count} selected`,
  );
}

test("selected tasks in a list and on a board delegate with one note from the bar, the command menu and D, skip tasks already with that recipient, notify a person, and undo", async ({
  page,
}) => {
  const { owner, project, me, mate, agent, newTask, stored, notesOf } =
    await setup();
  const already = await newTask("Calibrate compass", { delegateId: agent.id });
  const second = await newTask("Check radar");
  const third = await newTask("Trim ballast");

  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(links(page)).toHaveCount(3);

  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await help.getByRole("searchbox", { name: "Find a shortcut" }).fill("d");
  const shortcut = help
    .getByRole("listitem")
    .filter({ hasText: "Delegate task" });
  await expect(shortcut).toContainText(
    "Task page, focused task or selected tasks",
  );
  await expect(shortcut.locator("kbd")).toHaveText(["D"]);
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);

  await selectAll(page, 3);
  const trigger = bar(page).getByRole("button", { name: "Delegate to…" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  const select = dialog.getByLabel("Delegate");
  await expect(select.locator("option")).toHaveText([
    "Choose a person or agent",
    owner.displayName,
    mate.user.displayName,
    `${agent.displayName} · agent of ${owner.displayName}`,
  ]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  const patched: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") patched.push(request.url());
  });

  await linkOf(page, second).focus();
  await page.keyboard.press("Control+k");
  const commands = page.getByRole("dialog", { name: "Command menu" });
  await commands.getByRole("combobox").fill("Delegate to…");
  await expect(commands.getByRole("option", { selected: true })).toHaveText(
    "Delegate to…",
  );
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await select.selectOption(agent.id);
  await dialog.getByLabel("Hand-off note").fill("Check the batch logs.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText("Changed delegate of 2 tasks");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
    "3 selected",
  );
  expect(patched.some((url) => url.endsWith(`/${already.identifier}`))).toBe(
    false,
  );
  expect(
    (await stored([already, second, third])).map((t) => t.delegateId),
  ).toEqual([agent.id, agent.id, agent.id]);
  expect(await notesOf(already)).toEqual([]);
  expect(await notesOf(second)).toEqual(["Check the batch logs."]);
  expect(await notesOf(third)).toEqual(["Check the batch logs."]);

  await page.keyboard.press("Control+z");
  await expect(notice(page)).toHaveCount(0);
  expect(
    (await stored([already, second, third])).map((t) => t.delegateId),
  ).toEqual([agent.id, null, null]);

  await page.goto(`/teams/${project.key}?view=board`);
  await expect(links(page)).toHaveCount(3);
  await linkOf(page, second).press("x");
  await linkOf(page, third).press("x");
  await page.keyboard.press("d");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Delegate").selectOption(mate.user.id);
  const note = dialog.getByRole("textbox", { name: "Hand-off note" });
  await note.click();
  await page.keyboard.type("Board hand-off.");
  await page.keyboard.press("Control+Enter");
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText("Changed delegate of 2 tasks");
  expect((await stored([second, third])).map((t) => t.delegateId)).toEqual([
    mate.user.id,
    mate.user.id,
  ]);
  await expect
    .poll(
      async () =>
        (await mate.api.requestAll(listNotificationsRoute, { query: {} }))
          .length,
    )
    .toBe(2);
});

test("tasks that changed meanwhile or that the recipient may not have stay selected with one message, keep the draft note, and undo skips a task changed since", async ({
  page,
}) => {
  const { suffix, me, mate, agent, newTask, stored } = await setup();
  const other = await me.api.request(createProjectRoute, {
    body: {
      key: `E${suffix}`,
      name: `Harbor ${suffix}`,
      visibility: "private",
    },
  });
  const clean = await newTask("Clean filter");
  const stale = await newTask("Replace gasket");
  const { task: forbidden } = await me.api.request(createTaskRoute, {
    body: {
      projectId: other.id,
      title: "Private chart",
      assigneeId: me.user.id,
    },
  });

  await signIn(page, me.credentials);
  await stopFollowingChanges(page);
  await page.goto("/my-tasks/assigned");
  await selectAll(page, 3);

  await mate.api.request(updateTaskRoute, {
    params: { ref: stale.id },
    body: { delegateId: mate.user.id },
  });

  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await dialog.getByLabel("Hand-off note").fill("Inspect the pump.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const alert = page.getByRole("alert");
  await expect(alert).toContainText("2 of 3 tasks not changed (");
  await expect(alert).toContainText(stale.identifier);
  await expect(alert).toContainText(forbidden.identifier);
  await expect(alert).toContainText("changed since the list loaded");
  await expect(alert).toContainText("must be an active member of the team");
  await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
    "2 selected",
  );
  await expect(page.locator("main li[data-selected]")).toHaveCount(2);
  await expect(linkOf(page, stale)).toHaveAccessibleDescription(/^Selected/);
  await expect(linkOf(page, forbidden)).toHaveAccessibleDescription(
    /^Selected/,
  );
  expect(
    (await stored([clean, stale, forbidden])).map((t) => t.delegateId),
  ).toEqual([agent.id, mate.user.id, null]);

  await page.keyboard.press("d");
  await expect(dialog.getByLabel("Hand-off note")).toContainText(
    "Inspect the pump.",
  );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await mate.api.request(updateTaskRoute, {
    params: { ref: clean.id },
    body: { delegateId: mate.user.id },
  });
  await page.keyboard.press("Control+z");
  await expect(notice(page)).toContainText(
    `Changed delegate of ${clean.identifier}. Not taken back. Someone changed it in the meantime.`,
  );
  expect((await stored([clean]))[0]?.delegateId).toBe(mate.user.id);
});

test("a delegation whose answer is lost repeats with the same idempotency key without delegating twice", async ({
  page,
  context,
}) => {
  const { project, me, agent, newTask, stored, notesOf } = await setup();
  const first = await newTask("Sound tank");
  const second = await newTask("Log pressure");

  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await selectAll(page, 2);

  const keys: (string | undefined)[] = [];
  await page.route(`**/api/v1/tasks/${second.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length > 1) return route.fallback();
    const response = await fetchFromItsOwnAddress(route, context);
    expect(response.status()).toBe(200);
    await route.abort();
  });

  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await dialog.getByLabel("Hand-off note").fill("Send once.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect(notice(page)).toContainText("Changed delegate of 2 tasks");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect((await stored([first, second])).map((t) => t.delegateId)).toEqual([
    agent.id,
    agent.id,
  ]);
  expect(await notesOf(second)).toEqual(["Send once."]);
});

test("a queued delegation after a status write does not overwrite a teammate's holder change", async ({
  page,
}) => {
  const { api, project, me, mate, agent, newTask, stored, notesOf } =
    await setup();
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const first = await newTask("Align gyro");
  await newTask("Check the bearing");
  const nextStatus = statuses.find((s) => s.id !== first.statusId);
  if (!nextStatus) throw new Error("Missing second status");

  await signIn(page, me.credentials);
  await stopFollowingChanges(page);
  await page.goto(`/teams/${project.key}`);
  await selectAll(page, 2);

  const patches: [string | undefined, unknown][] = [];
  let markHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/v1/tasks/${first.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patches.push([
      route.request().headers()["if-match"],
      route.request().postDataJSON(),
    ]);
    if (patches.length === 1) {
      markHeld();
      await released;
    }
    return route.fallback();
  });

  await page.keyboard.press("s");
  await page.getByRole("menuitem", { name: nextStatus.name }).click();
  await held;

  await mate.api.request(updateTaskRoute, {
    params: { ref: first.id },
    body: { delegateId: mate.user.id },
  });

  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await dialog.getByLabel("Hand-off note").fill("Do not overwrite.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  release();
  await expect(page.getByRole("alert")).toContainText(
    "changed since the list loaded",
  );
  expect(patches).toEqual([
    ['"1"', { statusId: nextStatus.id }],
    ['"2"', { statusId: nextStatus.id }],
    ['"1"', { delegateId: agent.id, handoffNote: "Do not overwrite." }],
  ]);
  const [after] = await stored([first]);
  expect(after?.statusId).toBe(nextStatus.id);
  expect(after?.delegateId).toBe(mate.user.id);
  expect(await notesOf(first)).toEqual([]);
});

test("delegating to someone who is already a task's assignee leaves its delegate and posts no note there", async ({
  page,
}) => {
  const { project, me, mate, agent, newTask, stored, notesOf } = await setup();
  const delegated = await newTask("Watch sonar", {
    assigneeId: mate.user.id,
    delegateId: agent.id,
  });
  const open = await newTask("Check helm");

  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await selectAll(page, 2);

  const patched: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") patched.push(request.url());
  });

  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(mate.user.id);
  await dialog.getByLabel("Hand-off note").fill("Take the helm.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText(
    `Changed delegate of ${open.identifier}`,
  );
  expect(patched.some((url) => url.endsWith(`/${delegated.identifier}`))).toBe(
    false,
  );
  expect(
    (await stored([delegated, open])).map((t) => [t.assigneeId, t.delegateId]),
  ).toEqual([
    [mate.user.id, agent.id],
    [me.user.id, mate.user.id],
  ]);
  expect(await notesOf(delegated)).toEqual([]);
  expect(await notesOf(open)).toEqual(["Take the helm."]);
});

for (const selected of [false, true]) {
  test(`a ${selected ? "selected" : "focused"} task keeps its hand-off form read-only and refuses a newer hand-off`, async ({
    page,
  }) => {
    const { project, me, mate, agent, newTask, stored, notesOf } =
      await setup();
    const task = await newTask("Mark the chart", { delegateId: mate.user.id });
    await signIn(page, me.credentials);
    await stopFollowingChanges(page);
    await page.goto(`/teams/${project.key}`);
    if (selected) await selectAll(page, 1);
    await linkOf(page, task).press("d");
    const dialog = page.getByRole("dialog", { name: "Delegate to…" });
    const recipient = dialog.getByLabel("Delegate");
    const note = dialog.getByLabel("Hand-off note");
    await recipient.selectOption(agent.id);
    await note.fill("Check the chart.");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/v1/tasks/${task.identifier}`, async (route) => {
      if (route.request().method() === "PATCH") await gate;
      return route.fallback();
    });
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(note).toHaveAttribute("contenteditable", "false");
    await expect(recipient).toBeDisabled();
    for (const delegateId of [null, mate.user.id])
      await mate.api.request(updateTaskRoute, {
        params: { ref: task.id },
        body: { delegateId },
      });
    release();
    await expect(dialog.getByRole("alert")).toContainText(
      "changed since this page loaded",
    );
    await expect(recipient).toBeEnabled();
    await expect(note).toHaveText("Check the chart.");
    expect((await stored([task]))[0]?.delegateId).toBe(mate.user.id);
    expect(await notesOf(task)).toEqual([]);

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await linkOf(page, task).press("d");
    await expect(note).toHaveText("Check the chart.");
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notice(page)).toContainText(
      `Changed delegate of ${task.identifier}`,
    );
    expect((await stored([task]))[0]?.delegateId).toBe(agent.id);
    expect(await notesOf(task)).toEqual(["Check the chart."]);
    await notice(page).getByRole("button", { name: "Undo" }).click();
    await expect
      .poll(async () => (await stored([task]))[0]?.delegateId)
      .toBe(mate.user.id);
    expect(await notesOf(task)).toEqual(["Check the chart."]);
  });
}

test("a canceled selection draft does not carry into another selection and a refused draft belongs only to the refused tasks", async ({
  page,
}) => {
  const { api, suffix, me, mate, agent, newTask } = await setup();
  const publicTeam = await api.request(createProjectRoute, {
    body: {
      key: `P${suffix}`,
      name: `Open ${suffix}`,
      visibility: "public",
    },
  });
  const privOne = await newTask("Seal hatch");
  const privTwo = await newTask("Test pump");
  const { task: pubTask } = await api.request(createTaskRoute, {
    body: {
      projectId: publicTeam.id,
      title: "Public beacon",
      assigneeId: me.user.id,
    },
  });

  await signIn(page, me.credentials);
  await stopFollowingChanges(page);
  await page.goto("/my-tasks/assigned");
  await expect(links(page)).toHaveCount(3);

  await linkOf(page, privOne).press("x");
  await linkOf(page, privTwo).press("x");
  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await dialog.getByLabel("Delegate").selectOption(mate.user.id);
  await dialog.getByLabel("Hand-off note").fill("Private launch note.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("Escape");
  await linkOf(page, pubTask).press("x");
  await page.keyboard.press("d");
  await expect(dialog.getByLabel("Delegate")).toHaveValue("");
  await expect(dialog.getByLabel("Hand-off note")).toHaveText("");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("Escape");
  await mate.api.request(updateTaskRoute, {
    params: { ref: privTwo.id },
    body: { delegateId: mate.user.id },
  });
  await linkOf(page, privOne).press("x");
  await linkOf(page, privTwo).press("x");
  await page.keyboard.press("d");
  await dialog.getByLabel("Delegate").selectOption(agent.id);
  await dialog.getByLabel("Hand-off note").fill("Retry refused only.");
  await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText(privTwo.identifier);
  await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
    "1 selected",
  );

  await linkOf(page, pubTask).press("x");
  await page.keyboard.press("d");
  await expect(dialog.getByLabel("Delegate")).toHaveValue("");
  await expect(dialog.getByLabel("Hand-off note")).toHaveText("");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});

test("Delegate offers only recipients who can change at least one selected task", async ({
  page,
}) => {
  const { owner, suffix, project, me, mate, agent, newTask } = await setup();
  const soloTeam = await me.api.request(createProjectRoute, {
    body: {
      key: `S${suffix}`,
      name: `Solo ${suffix}`,
      visibility: "private",
    },
  });
  await newTask("Held by Atlas one", {
    assigneeId: mate.user.id,
    delegateId: agent.id,
  });
  const mineWithAtlas = await newTask("Held by Atlas two", {
    assigneeId: me.user.id,
    delegateId: agent.id,
  });
  const { task: soloTask } = await me.api.request(createTaskRoute, {
    body: {
      projectId: soloTeam.id,
      title: "Solo chart",
      assigneeId: me.user.id,
    },
  });

  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await selectAll(page, 2);
  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await expect(dialog.getByLabel("Delegate").locator("option")).toHaveText([
    "Choose a person or agent",
    me.user.displayName,
    owner.displayName,
    mate.user.displayName,
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.goto("/my-tasks/assigned");
  await expect(links(page)).toHaveCount(2);
  await linkOf(page, mineWithAtlas).press("x");
  await linkOf(page, soloTask).press("x");
  await page.keyboard.press("d");
  await expect(dialog.getByLabel("Delegate").locator("option")).toHaveText([
    "Choose a person or agent",
    owner.displayName,
    mate.user.displayName,
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a queued delegation keeps its note if all tasks already have its recipient", async ({
  page,
}) => {
  const { project, me, agent, newTask, notesOf } = await setup();
  const first = await newTask("Fit oars");
  const second = await newTask("Check rudder");
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  await selectAll(page, 2);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/tasks/*", async (route) => {
    if (route.request().method() === "PATCH") await gate;
    return route.fallback();
  });
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  for (const note of ["Use the spare oars.", "Check the rudder first."]) {
    await page.keyboard.press("d");
    await dialog.getByLabel("Delegate").selectOption(agent.id);
    await dialog.getByLabel("Hand-off note").fill(note);
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  release();
  await expect(page.getByRole("alert")).toContainText(
    "The selected tasks already have this recipient.",
  );
  await page.keyboard.press("d");
  await expect(dialog.getByLabel("Hand-off note")).toHaveText(
    "Check the rudder first.",
  );
  expect(await notesOf(first)).toEqual(["Use the spare oars."]);
  expect(await notesOf(second)).toEqual(["Use the spare oars."]);
});

for (const cancel of [true, false]) {
  test(`a late delegation answer keeps a later dialog ${cancel ? "closed" : "open"}`, async ({
    page,
  }) => {
    const { project, me, mate, agent, newTask } = await setup();
    const first = await newTask("Rig sail");
    await newTask("Stow line");

    await signIn(page, me.credentials);
    await stopFollowingChanges(page);
    await page.goto(`/teams/${project.key}`);
    await selectAll(page, 2);

    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/v1/tasks/${first.identifier}`, async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      markHeld();
      await gate;
      return route.fallback();
    });

    const dialog = page.getByRole("dialog", { name: "Delegate to…" });
    await page.keyboard.press("d");
    await dialog.getByLabel("Delegate").selectOption(agent.id);
    await dialog.getByLabel("Hand-off note").fill("Rigging check.");
    await dialog.getByRole("button", { name: "Delegate", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await held;

    await mate.api.request(updateTaskRoute, {
      params: { ref: first.id },
      body: { delegateId: mate.user.id },
    });
    await page.keyboard.press("d");
    await expect(dialog).toBeVisible();
    if (cancel) await dialog.getByRole("button", { name: "Cancel" }).click();

    release();
    await expect(page.locator("main li[data-selected]")).toHaveCount(1);
    await expect(dialog).toHaveCount(cancel ? 0 : 1);
    await expect(
      page.getByRole("alert", { includeHidden: true }),
    ).toContainText("changed since the list loaded");
  });
}

test("selecting tasks across teams reads team members only when Delegate or Assignee opens", async ({
  page,
}) => {
  const { suffix, me, agent, newTask } = await setup();
  const other = await me.api.request(createProjectRoute, {
    body: {
      key: `M${suffix}`,
      name: `Marsh ${suffix}`,
      visibility: "private",
    },
  });
  const first = await newTask("First marsh");
  const { task: second } = await me.api.request(createTaskRoute, {
    body: {
      projectId: other.id,
      title: "Second marsh",
      assigneeId: me.user.id,
    },
  });

  const memberReads: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      /\/api\/v1\/projects\/[^/]+\/members\b/.test(request.url())
    )
      memberReads.push(request.url());
  });

  await signIn(page, me.credentials);
  await page.goto("/my-tasks/assigned");
  await expect(links(page)).toHaveCount(2);
  memberReads.length = 0;

  const select = async () => {
    for (const task of [first, second])
      await page
        .getByRole("checkbox", { name: `Select ${task.identifier}` })
        .press("Space");
    await expect(bar(page).locator("[aria-live=polite]")).toHaveText(
      "2 selected",
    );
  };
  await select();
  await bar(page).getByRole("button", { name: "Priority" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(memberReads).toEqual([]);

  await page.keyboard.press("d");
  const dialog = page.getByRole("dialog", { name: "Delegate to…" });
  await expect(dialog.getByLabel("Delegate")).toBeVisible();
  expect(memberReads).toHaveLength(2);
  await expect(dialog.getByLabel("Delegate")).toContainText(agent.displayName);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(links(page)).toHaveCount(2);
  memberReads.length = 0;
  await select();
  await bar(page).getByRole("button", { name: "Assignee" }).click();
  await expect(
    page.getByRole("menuitem", { name: "No assignee" }),
  ).toBeVisible();
  expect(memberReads).toHaveLength(2);
});
