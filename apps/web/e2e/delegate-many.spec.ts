import { randomBytes } from "node:crypto";
import {
  createAgentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  getTaskTimelineRoute,
  listNotificationsRoute,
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
