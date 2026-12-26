import { randomBytes } from "node:crypto";
import {
  createLabelRoute,
  createOutcomeRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { propertyChip } from "./property-chips.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", viewport: { width: 1280, height: 600 } });

async function team() {
  const { api } = await workspace();
  const tag = randomBytes(3).toString("hex").toUpperCase();
  const project = await api.request(createProjectRoute, {
    body: { key: `O${tag}`, name: `Orchard ${tag}` },
  });
  const me = await newReader(api, project, `Zora ${tag}`);
  const other = await newReader(api, project, `Milo ${tag}`);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = (name: string) => {
    const found = statuses.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found;
  };
  const newTask = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...body },
      })
    ).task;
  const newTasks = async (count: number, body: object = {}) => {
    const made: Task[] = [];
    for (let i = 1; i <= count; i++)
      made.push(await newTask(`Tree ${i}`, body));
    return made;
  };
  return { api, project, me, other, status, newTask, newTasks };
}

const linkOf = (page: Page, task: Task) =>
  page.getByRole("main").getByRole("link", { name: task.identifier });
const itemOf = (page: Page, task: Task) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: task.identifier }) });
const scrolled = (page: Page) => page.evaluate(() => scrollY);
const composer = (page: Page) => page.getByRole("dialog", { name: "New task" });

test("F far down a list shows the filter menu, and Esc goes back to the same place", async ({
  page,
}) => {
  const { project, me, newTasks } = await team();
  const tasks = await newTasks(30);
  await signIn(page, me.credentials);
  await page.goto(`/teams/${project.key}`);
  const rows = page.locator("main [data-row]");
  await expect(rows).toHaveCount(tasks.length);
  const row = rows.nth(25);
  for (const focused of [true, false]) {
    if (focused) await row.focus();
    else await row.evaluate((link) => link.blur());
    await page.evaluate(() => scrollTo(0, 700));
    const before = await scrolled(page);
    expect(before).toBeGreaterThan(400);
    await page.keyboard.press("f");
    await expect(page.getByRole("button", { name: "Filter" })).toBeInViewport({
      ratio: 1,
    });
    const status = page.getByRole("menuitem", { name: "Status" });
    await expect(status).toBeFocused();
    await expect(status).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    if (focused) await expect(row).toBeFocused();
    await expect.poll(() => scrolled(page)).toBe(before);
  }
  await page.keyboard.press("f");
  await expect(page.getByRole("menuitem", { name: "Status" })).toBeFocused();
  const shown = await scrolled(page);
  expect(shown).toBeLessThan(200);
  await page.mouse.click(20, 580);
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await scrolled(page)).toBe(shown);
});

for (const layout of ["list", "board"] as const)
  test(`a change by key keeps the moved task of a ${layout} in view, and a change by mouse or by someone else does not move the page`, async ({
    page,
  }) => {
    const { api, project, me, status, newTask, newTasks } = await team();
    await newTasks(24, { statusId: status("Todo").id });
    const [first, second, third] = [
      await newTask("Prune the apple"),
      await newTask("Prune the pear"),
      await newTask("Prune the plum"),
    ];
    for (const task of [first, second, third])
      await api.request(updateTaskRoute, {
        params: { ref: task.id },
        body: { priority: 1 },
      });
    await signIn(page, me.credentials);
    await page.goto(`/teams/${project.key}?view=${layout}`);
    const section = (name: string) =>
      page.getByRole("region", { name, exact: true });
    const inGroup = (task: Task, name: string) =>
      section(name).locator(`a[href="/tasks/${task.identifier}"]`);
    await expect(inGroup(first, "Backlog")).toBeVisible();

    await linkOf(page, first).focus();
    await page.keyboard.press("s");
    await page.keyboard.type("Done");
    await expect(page.locator('[role="menuitem"]:focus')).toHaveText("Done");
    await page.keyboard.press("Enter");
    await expect(inGroup(first, "Done")).toBeFocused();
    await expect(itemOf(page, first)).toBeInViewport({ ratio: 1 });

    const board = page.getByRole("region", { name: "Board" });
    const top = async () => {
      await page.evaluate(() => scrollTo(0, 0));
      if (layout === "board") await board.evaluate((it) => it.scrollTo(0, 0));
    };
    const place = async () => [
      await scrolled(page),
      layout === "board" ? await board.evaluate((it) => it.scrollLeft) : 0,
    ];
    await top();
    await linkOf(page, second).focus();
    await itemOf(page, second)
      .getByRole("button", { name: /^Status:/ })
      .click();
    await page.getByRole("menuitem", { name: "Done", exact: true }).click();
    await expect(inGroup(second, "Done")).toBeFocused();
    expect(await place()).toEqual([0, 0]);

    await linkOf(page, third).focus();
    await page.keyboard.press("p");
    await page.keyboard.press("Escape");
    await top();
    await api.request(updateTaskRoute, {
      params: { ref: third.id },
      body: { statusId: status("Done").id },
    });
    await expect(inGroup(third, "Done")).toBeFocused();
    expect(await place()).toEqual([0, 0]);
  });

test("lists, boards and project pages say who a task is delegated to", async ({
  page,
}) => {
  const { api, project, me, other, newTask } = await team();
  const outcome = await api.request(createOutcomeRoute, {
    body: { name: "Harvest", leadTeamId: project.id },
  });
  const own = { assigneeId: me.user.id, outcomeId: outcome.id };
  const handed = await newTask("Pick", { ...own, delegateId: other.user.id });
  const kept = await newTask("Sort", own);
  await signIn(page, me.credentials);
  for (const path of [
    `/teams/${project.key}?assignee=${me.user.id}`,
    `/teams/${project.key}?view=board&assignee=${me.user.id}`,
    `/project/${outcome.id}`,
  ]) {
    await page.goto(path);
    const words = `Delegated to ${other.user.displayName}`;
    await expect(itemOf(page, handed).getByText(words)).toBeVisible();
    await expect(linkOf(page, handed)).toHaveAccessibleDescription(
      new RegExp(`${words}$`),
    );
    await expect(itemOf(page, kept)).toContainText(me.user.displayName);
    await expect(itemOf(page, kept)).not.toContainText("Delegated");
  }
});

test("New task from a filtered view shows and saves the filter values, leaves no draft behind, and keeps a typed draft as it is", async ({
  page,
}) => {
  const { api, project, me, status } = await team();
  const label = await api.request(createLabelRoute, {
    body: { projectId: project.id, name: "Bug", color: "#cc2222" },
  });
  await signIn(page, me.credentials);
  const dialog = composer(page);
  const chips = (names: string[]) =>
    Promise.all(
      (["Status", "Priority", "Assignee"] as const).map((name, i) =>
        expect(propertyChip(dialog, name)).toHaveAccessibleName(
          `${name}: ${names[i]}`,
        ),
      ),
    );
  const labels = dialog.getByRole("button", { name: /^Labels/ });
  const filtered = `/teams/${project.key}?status=${status("Todo").id}&priority=1&assignee=${me.user.id}&label=${label.id}`;
  const heading = page.getByRole("heading", { level: 1 });

  await page.goto(filtered);
  await expect(heading).toBeVisible();
  await page.keyboard.press("c");
  await chips(["Todo", "Urgent", me.user.displayName]);
  await expect(labels).toHaveAccessibleName("Labels: Bug");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page).toHaveURL(new RegExp(`/teams/${project.key}$`));
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await chips(["Default (Backlog)", "No priority", "No assignee"]);
  await expect(labels).toHaveAccessibleName("Labels");
  await dialog.getByLabel("Title").fill("Fix the ladder");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.goBack();
  await expect(page).toHaveURL(/label=/);
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Title")).toHaveValue("Fix the ladder");
  await chips(["Default (Backlog)", "No priority", "No assignee"]);
  await expect(labels).toHaveAccessibleName("Labels");
  await dialog.getByRole("button", { name: "Discard" }).click();

  await page.keyboard.press("c");
  await dialog.getByLabel("Title").fill("Fix the gate");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Fix the gate" }),
  ).toBeVisible();
});

test("the command menu moves a task to another team", async ({ page }) => {
  const { api, me, newTask } = await team();
  const tag = randomBytes(3).toString("hex").toUpperCase();
  const target = await api.request(createProjectRoute, {
    body: { key: `T${tag}`, name: `Press ${tag}` },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: target.key, actorId: me.user.id },
    body: { role: "member" },
  });
  const task = await newTask("Move the crates");
  await signIn(page, me.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const offered = page.getByRole("option", { name: "Move to team…" });
  const search = async () => {
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.keyboard.type("move to team");
  };
  await search();
  await expect(offered).toBeVisible();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: `Move ${task.identifier}` });
  await expect(dialog.getByLabel("Team")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.route(/\/api\/v1\/projects(\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.data = body.data.filter(
      ({ id }: { id: string }) => id === task.projectId,
    );
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await search();
  await expect(page.getByText("No results")).toBeVisible();
  await expect(offered).toHaveCount(0);
});

test("a long delegate wraps on the task page, with Hand back below it", async ({
  page,
}) => {
  const { api, project, me, newTask } = await team();
  const long = await newReader(api, project, "Bartholomew ".repeat(6).trim());
  const short = await newReader(api, project, "Bo");
  await signIn(page, me.credentials);
  for (const [person, below] of [
    [long, true],
    [short, false],
  ] as const) {
    const task = await newTask("Mend the press", {
      assigneeId: me.user.id,
      delegateId: person.user.id,
    });
    await page.goto(`/tasks/${task.identifier}`);
    const row = page.locator('[data-property="Delegate"]');
    const name = row.getByText(person.user.displayName, { exact: true });
    await expect(name).toBeVisible();
    expect(await name.evaluate((it) => it.scrollWidth <= it.clientWidth)).toBe(
      true,
    );
    const words = await name.boundingBox();
    const back = await row
      .getByRole("button", { name: "Hand back" })
      .boundingBox();
    if (!words || !back) throw new Error("The delegate is not shown");
    expect(back.y >= words.y + words.height).toBe(below);
  }
});
