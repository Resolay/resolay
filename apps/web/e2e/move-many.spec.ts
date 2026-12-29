import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ serviceWorkers: "block" });

async function setup() {
  const { api } = await workspace();
  const suffix = uniqueSuffix().toUpperCase();
  const team = (prefix: string, name: string) =>
    api.request(createProjectRoute, {
      body: { key: prefix + suffix, name, visibility: "private" },
    });
  const source = await team("S", "Survey");
  const target = await team("T", "Transit");
  const reader = await newReader(api, source);
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const create = async (title: string, fields: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: source.id, title, ...fields },
      })
    ).task;
  const read = (ref: Task["id"] | Task["identifier"]) =>
    api.request(getTaskRoute, { params: { ref }, query: {} });
  return { api, source, target, reader, create, read };
}

const rows = (page: Page) => page.locator("main a[data-row]");
const row = (page: Page, task: Task) =>
  page.locator(`main a[data-row][href="/tasks/${task.identifier}"]`);
const button = (page: Page) =>
  page.getByRole("button", { name: "Move to team…", exact: true });
const dialog = (page: Page) => page.getByRole("dialog", { name: /^Move / });
const notice = (page: Page) =>
  page.getByRole("status").filter({ hasText: /^Moved / });

async function moveViaBar(page: Page, target: string) {
  await button(page).click();
  await dialog(page).getByLabel("Team").selectOption(target);
  await dialog(page).getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog(page)).toBeHidden();
}

async function moveViaCommand(page: Page) {
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command menu" });
  await expect(palette.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("Move to team");
  await expect(
    palette.getByRole("option", { selected: true }),
  ).toHaveAccessibleName("Move to team…");
  await page.keyboard.press("Enter");
}

for (const [width, layout] of [
  [1280, "list"],
  [390, "board"],
] as const) {
  test(`moving from a team at ${width} pixels leaves focus on the next ${layout} row, then the heading`, async ({
    page,
  }, info) => {
    const { api, source, target, reader, create, read } = await setup();
    const mate = await newReader(api, source, "Source member");
    const label = await api.request(createLabelRoute, {
      body: { name: "Ready", color: "#aa5500", projectId: source.id },
    });
    const project = await api.request(createOutcomeRoute, {
      body: { name: "Sea trials", leadTeamId: source.id },
    });
    const first = await create("Check the beacon", {
      priority: 1,
      labelIds: [label.id],
      outcomeId: project.id,
      assigneeId: mate.user.id,
    });
    const second = await create("Mark the channel", { priority: 2 });
    const remaining = await create("Repair the buoy", { priority: 4 });
    await page.setViewportSize({ width, height: 844 });
    await openSignedIn(page, reader.api, `/teams/${source.key}?view=${layout}`);
    await expect(row(page, first)).toBeVisible();
    await page.keyboard.press("j");
    await expect(row(page, first)).toBeFocused();
    await page.keyboard.press("x");
    await page.keyboard.press("ArrowDown");
    await expect(row(page, second)).toBeFocused();
    await page.keyboard.press("x");
    await expect(button(page)).toBeEnabled();

    const fits = await button(page).evaluate((move) => {
      const bar = move.parentElement;
      if (!bar) throw new Error("Missing selection bar");
      const height = bar.getBoundingClientRect().height;
      const line = move.getBoundingClientRect().height;
      move.style.display = "none";
      const withoutMove = bar.getBoundingClientRect().height;
      move.style.removeProperty("display");
      const bounds = bar.getBoundingClientRect();
      const buttonsFit = [...bar.querySelectorAll("button")]
        .filter((button) => button.getClientRects().length > 0)
        .every((button) => {
          const box = button.getBoundingClientRect();
          return (
            box.left >= 0 &&
            box.right <= innerWidth &&
            box.top >= bounds.top &&
            box.bottom <= bounds.bottom
          );
        });
      return buttonsFit && height <= withoutMove + line;
    });
    expect(fits).toBe(true);
    await page.screenshot({ path: info.outputPath("selection-bar.png") });
    await moveViaCommand(page);
    const team = dialog(page).getByLabel("Team");
    await expect(team).toBeFocused();
    const index = await team
      .locator("option")
      .evaluateAll(
        (options, id) =>
          options.findIndex(
            (option) => (option as HTMLOptionElement).value === id,
          ),
        target.id,
      );
    for (let step = 0; step < index; step++)
      await page.keyboard.press("ArrowDown");
    await expect(team).toHaveValue(target.id);
    await expect(dialog(page)).toHaveAccessibleName("Move 2 tasks");
    await expect(dialog(page)).toContainText("old identifiers still open them");
    await expect(dialog(page)).toContainText(
      "Labels from the old teams come off",
    );
    await expect(dialog(page)).toContainText("leave their project");
    await expect(dialog(page)).toContainText(
      "outside the new team are cleared",
    );
    await expect(dialog(page)).not.toContainText("Sub-tasks");
    await page.screenshot({ path: info.outputPath("move-dialog.png") });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(
      dialog(page).getByRole("button", { name: "Move", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
    await expect(dialog(page)).toBeHidden();
    await expect(rows(page)).toHaveText([/Repair the buoy/]);
    await expect(row(page, remaining)).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Undo", exact: true }),
    ).toHaveCount(0);
    for (const task of [first, second])
      expect((await read(task.identifier)).projectId).toBe(target.id);

    await page.keyboard.press("x");
    await moveViaCommand(page);
    await expect(dialog(page).getByLabel("Team")).toBeFocused();
    for (let step = 0; step < index; step++)
      await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(rows(page)).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: source.name, exact: true }),
    ).toBeFocused();
  });
}

test("a selection from two teams keeps its selection and skips tasks in the destination", async ({
  page,
}) => {
  const { target, reader, create, read } = await setup();
  const assigneeId = reader.user.id;
  const first = await create("Repair the weather station", { assigneeId });
  const second = await create("Align the telescope", { assigneeId });
  const there = await create("Log the readings", {
    assigneeId,
    projectId: target.id,
  });
  await openSignedIn(page, reader.api, "/my-tasks/assigned");
  await row(page, first).press("Control+a");
  await page.getByRole("button", { name: "Priority", exact: true }).click();
  await page.getByRole("menuitem", { name: "Urgent", exact: true }).click();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();
  const thereBeforeMove = await read(there.id);
  await moveViaBar(page, target.id);
  await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
  expect(await undo.count()).toBe(0);
  const selected = page.locator("main li[data-selected]");
  await expect(selected).toHaveCount(3);
  for (const task of [first, second]) {
    const moved = await read(task.id);
    expect(moved.identifier).not.toBe(task.identifier);
    await expect(row(page, moved)).toHaveAccessibleDescription(/^Selected/);
    await expect(row(page, task)).toHaveCount(0);
  }
  expect((await read(there.id)).version).toBe(thereBeforeMove.version);
  await expect(row(page, there)).toHaveAccessibleDescription(/^Selected/);
});

test("a refusal leaves only the refused task selected and it can be moved on retry", async ({
  page,
}) => {
  const { api, source, target, reader, create, read } = await setup();
  const assigneeId = reader.user.id;
  const first = await create("Check the mast", { priority: 1, assigneeId });
  const refused = await create("Rig the sail", { priority: 2, assigneeId });
  const last = await create("Stow the ropes", { priority: 3, assigneeId });
  await openSignedIn(page, reader.api);
  await stopFollowingChanges(page);
  await page.goto("/my-tasks/assigned");
  await expect(row(page, refused)).toBeVisible();
  await row(page, first).press("Control+a");
  await api.request(updateTaskRoute, {
    params: { ref: refused.id },
    body: { title: "Rig the spare sail" },
  });
  await moveViaBar(page, target.id);
  await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
  await expect(page.getByRole("alert")).toContainText(refused.identifier);
  await expect(page.getByRole("alert")).toContainText(
    "changed since the list loaded",
  );
  await expect(row(page, refused)).toHaveAccessibleDescription(/^Selected/);
  await expect(row(page, refused)).toContainText("Rig the spare sail");
  for (const task of [first, last]) {
    const moved = await read(task.id);
    expect(moved.projectId).toBe(target.id);
    await expect(row(page, moved)).toBeVisible();
    await expect(row(page, moved)).not.toHaveAccessibleDescription(/^Selected/);
  }
  expect((await read(refused.id)).projectId).toBe(source.id);
  await moveViaBar(page, target.id);
  await expect(notice(page)).toHaveText("Moved 1 task to Transit.");
  expect((await read(refused.id)).projectId).toBe(target.id);
});

for (const childFirst of [false, true]) {
  test(`a selected sub-task goes with its parent when selected ${childFirst ? "first" : "second"}`, async ({
    page,
  }) => {
    const { source, target, reader, create, read } = await setup();
    const parent = await create("Prepare the dock", {
      priority: childFirst ? 3 : 1,
    });
    const child = await create("Inspect the pilings", {
      parentId: parent.id,
      priority: childFirst ? 1 : 3,
    });
    await openSignedIn(page, reader.api, `/teams/${source.key}?view=list`);
    const first = childFirst ? child : parent;
    const second = childFirst ? parent : child;
    await expect(rows(page).first()).toHaveAttribute(
      "href",
      `/tasks/${first.identifier}`,
    );
    await row(page, first).press("x");
    await row(page, second).press("x");
    const patches: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH")
        patches.push(new URL(request.url()).pathname);
    });
    await button(page).click();
    await dialog(page).getByLabel("Team").selectOption(target.id);
    await expect(dialog(page)).toContainText(
      "Active sub-tasks move with their parent",
    );
    await dialog(page)
      .getByRole("button", { name: "Move", exact: true })
      .click();
    await expect(dialog(page)).toBeHidden();
    await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(patches).toEqual([`/api/v1/tasks/${parent.identifier}`]);
    const movedParent = await read(parent.id);
    const movedChild = await read(child.id);
    expect(movedChild.projectId).toBe(target.id);
    expect(movedChild.parentId).toBe(movedParent.id);
    expect(movedChild.number).toBe(movedParent.number + 1);
    expect(movedChild.version).toBe(child.version + 1);
  });
}

test("a selected grandchild follows its selected root through an unselected parent", async ({
  page,
}) => {
  const { source, target, reader, create, read } = await setup();
  const root = await create("Prepare the dock", { priority: 4 });
  const parent = await create("Inspect the pilings", { parentId: root.id });
  const child = await create("Check the mooring", {
    parentId: parent.id,
    priority: 1,
  });
  await openSignedIn(page, reader.api, `/teams/${source.key}?view=list`);
  await row(page, child).press("x");
  await row(page, root).press("x");
  await moveViaBar(page, target.id);
  await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const movedRoot = await read(root.id);
  const movedParent = await read(parent.id);
  const movedChild = await read(child.id);
  expect(movedParent.projectId).toBe(target.id);
  expect(movedChild.projectId).toBe(target.id);
  expect(movedParent.number).toBe(movedRoot.number + 1);
  expect(movedChild.number).toBe(movedRoot.number + 2);
});

test("a lost move answer is confirmed with the same version and request key", async ({
  page,
}) => {
  const { source, target, reader, create, read } = await setup();
  const first = await create("Check the winch");
  await create("Inspect the chain");
  await openSignedIn(page, reader.api, `/teams/${source.key}`);
  await row(page, first).press("Control+a");
  const sent: [string | undefined, string | undefined][] = [];
  await page.route(`**/api/v1/tasks/${first.identifier}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const headers = route.request().headers();
    sent.push([headers["idempotency-key"], headers["if-match"]]);
    if (sent.length !== 1) return route.fallback();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort("failed");
  });
  await moveViaBar(page, target.id);
  await expect(notice(page)).toHaveText("Moved 2 tasks to Transit.");
  expect(sent).toHaveLength(2);
  expect(sent[0]?.[0]).toBeTruthy();
  expect(sent[0]?.[1]).toBe(`"${first.version}"`);
  expect(sent[1]).toEqual(sent[0]);
  expect((await read(first.id)).version).toBe(first.version + 1);
});

test("offline selection cannot move from the bar or command menu", async ({
  page,
  context,
}) => {
  const { source, reader, create } = await setup();
  const task = await create("Check the tide");
  await openSignedIn(page, reader.api, `/teams/${source.key}`);
  await row(page, task).press("x");
  await expect(button(page)).toBeEnabled();
  await setWorkerOffline(context, true);
  await expect(button(page)).toBeDisabled();
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command menu" });
  await palette.getByRole("combobox").fill("Move to team");
  await expect(
    palette.getByRole("option", { name: "Move to team…" }),
  ).toHaveCount(0);
});
