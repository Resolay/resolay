import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import {
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  createViewPreferencesRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateProjectRoute,
} from "@resolay/schema";
import { withDatabase } from "./acceptance/world.ts";
import { stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { passphrases } from "./passphrases.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

test.use({ timezoneId: "Asia/Tokyo", locale: "en-US" });

async function seedTeam() {
  const { api } = await workspace();
  const key = `F${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Filters ${key}` },
  });
  const reader = await newReader(api, project);
  const colleague = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const statusOf = (name: string) => {
    const found = statuses.find((s) => s.name === name);
    if (!found) throw new Error(`Missing status ${name}`);
    return found;
  };
  const bug = await api.request(createLabelRoute, {
    body: { name: "Bug", color: "#cc2222", projectId: project.id },
  });
  const docs = await api.request(createLabelRoute, {
    body: { name: "Docs", color: "#2266cc", projectId: project.id },
  });
  const add = async (opts: {
    title: string;
    status: string;
    assigneeId?: string | null;
    priority?: number;
    labelIds?: string[];
    dueOn?: string | null;
  }) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          title: opts.title,
          statusId: statusOf(opts.status).id,
          assigneeId: opts.assigneeId ?? null,
          priority: opts.priority ?? 0,
          labelIds: opts.labelIds ?? [],
          dueOn: opts.dueOn ?? null,
        },
      })
    ).task;

  const overdue = await add({
    title: "Fix intake valve",
    status: "Todo",
    assigneeId: reader.user.id,
    priority: 1,
    labelIds: [bug.id],
    dueOn: "2026-12-25",
  });
  const soon = await add({
    title: "Draft field notes",
    status: "In Progress",
    assigneeId: colleague.user.id,
    priority: 2,
    labelIds: [docs.id],
    dueOn: "2026-12-30",
  });
  const undated = await add({
    title: "Check spare seals",
    status: "Todo",
    assigneeId: null,
    priority: 0,
    labelIds: [],
    dueOn: null,
  });
  const doneOld = await add({
    title: "Log autumn run",
    status: "Done",
    assigneeId: reader.user.id,
    priority: 3,
    labelIds: [bug.id],
    dueOn: "2026-12-01",
  });
  return {
    project,
    reader,
    colleague,
    bug,
    docs,
    tasks: { overdue, soon, undated, doneOld },
  };
}

async function open(page: Page, path: string) {
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

const rowsOf = (page: Page) => page.getByRole("main").getByRole("listitem");
const activeFilters = (page: Page) =>
  page.getByRole("region", { name: "Active filters" });

test("menu filters by status, assignee, priority, labels, and due date without extra task requests", async ({
  page,
}) => {
  const { project, reader, colleague } = await seedTeam();
  await stopFollowingChanges(page);
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  await expect(rowsOf(page)).toHaveCount(4);

  const taskRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/v1/tasks")) taskRequests.push(req.url());
  });

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toContainText([
    "Status",
    "Assignee",
    "Holder",
    "Priority",
    "Labels",
    "Project",
    "Due date",
    "Updated",
    "Pull request",
    "Text",
  ]);

  await menu.getByRole("menuitem", { name: "Assignee" }).hover();
  const assigneeSub = page.getByRole("menu").last();
  await expect(assigneeSub.getByRole("menuitemcheckbox").nth(0)).toHaveText(
    "Me",
  );
  await expect(assigneeSub.getByRole("menuitemcheckbox").nth(1)).toHaveText(
    "Unassigned",
  );
  await expect(assigneeSub.getByRole("menuitemcheckbox").nth(2)).toHaveText(
    reader.user.displayName,
  );
  await assigneeSub
    .getByRole("menuitemcheckbox", { name: reader.user.displayName })
    .click();
  await assigneeSub
    .getByRole("menuitemcheckbox", { name: colleague.user.displayName })
    .click();

  await expect(rowsOf(page)).toHaveCount(3);
  await expect(page.locator("main header")).toContainText("3");
  await expect(activeFilters(page)).toContainText(
    `Assignee is ${reader.user.displayName}, ${colleague.user.displayName}`,
  );

  await menu.getByRole("menuitem", { name: "Labels" }).hover();
  const labelSub = page.getByRole("menu").last();
  await expect(labelSub.getByRole("menuitemcheckbox").nth(0)).toHaveText(
    "No label",
  );
  await labelSub.getByRole("menuitemcheckbox", { name: "Bug" }).click();
  await expect(rowsOf(page)).toHaveCount(2);

  await menu.getByRole("menuitem", { name: "Due date" }).hover();
  const dueSub = page.getByRole("menu").last();
  await expect(dueSub.getByRole("menuitemcheckbox")).toHaveText([
    "Overdue",
    "Next 7 days",
    "No due date",
  ]);
  await dueSub.getByRole("menuitemcheckbox", { name: "Overdue" }).click();
  await page.keyboard.press("Escape");

  await expect(rowsOf(page)).toHaveCount(1);
  await expect(rowsOf(page).first()).toContainText("Fix intake valve");
  await expect(page.locator("main header")).toContainText("1");
  expect(taskRequests).toEqual([]);

  await activeFilters(page)
    .getByRole("button", { name: "Remove Assignee filter" })
    .click();
  await expect(activeFilters(page)).not.toContainText("Assignee is");
  await expect(activeFilters(page)).toContainText("Labels is Bug");

  await activeFilters(page)
    .getByRole("button", { name: "Clear filters" })
    .click();
  await expect(activeFilters(page)).toHaveCount(0);
  await expect(rowsOf(page)).toHaveCount(4);
});

test("F opens the filter menu, stays quiet while typing, and turns off with single-key shortcuts", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);

  await page.keyboard.press("f");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Command menu" });
  await dialog.getByRole("combobox").fill("turn off single-key");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);

  await page.keyboard.press("f");
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("Back restores the whole list immediately during a pointer hold", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}?priority=1,2`);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Priority" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "High" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Filter", exact: true }),
  ).toBeFocused();
  await expect(rowsOf(page)).toHaveCount(1);
  await page.keyboard.press("j");
  await expect(page.locator("main a[data-row]")).toBeFocused();
  await page.locator("main a[data-row]").hover();
  await page.goBack();
  await expect(activeFilters(page)).toContainText("High");
  expect(await rowsOf(page).count()).toBe(2);
});

test("address keeps filters across reload, back, colleague link, layout switch, and clears on other tabs", async ({
  browser,
  page,
}) => {
  const { project, reader, colleague } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Priority" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Urgent" }).click();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\?priority=1$/);
  await expect(rowsOf(page)).toHaveCount(1);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Labels" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Bug" }).click();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/priority=1.*label=|label=.*priority=1/);
  const sharedUrl = page.url();

  await page.reload();
  await expect(rowsOf(page)).toHaveCount(1);
  await expect(activeFilters(page)).toContainText("Priority is Urgent");
  await expect(activeFilters(page)).toContainText("Labels is Bug");

  await page.goBack();
  await expect(page).toHaveURL(/\?priority=1$/);
  await expect(activeFilters(page)).not.toContainText("Labels is");

  const other = await browser.newContext();
  const colleaguePage = await other.newPage();
  await installApiSession(colleaguePage, colleague.api);
  await open(colleaguePage, sharedUrl);
  await expect(rowsOf(colleaguePage)).toHaveCount(1);
  await expect(activeFilters(colleaguePage)).toContainText(
    "Priority is Urgent",
  );
  await other.close();

  await open(
    page,
    `/teams/${project.key}?view=board&priority=1,99,bad&due=overdue,bogus&extra=1`,
  );
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  await expect(activeFilters(page)).toContainText("Priority is Urgent");
  await expect(activeFilters(page)).toContainText("Due date is Overdue");
  await expect(rowsOf(page)).toHaveCount(1);

  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.getByRole("region", { name: "Board" })).toHaveCount(0);
  await expect(activeFilters(page)).toContainText("Priority is Urgent");
  await expect(activeFilters(page)).toContainText("Due date is Overdue");

  await page.getByRole("link", { name: "Active", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/teams/${project.key}/active$`));
  await expect(
    page.getByText("Check spare seals", { exact: true }),
  ).toBeVisible();
  await expect(activeFilters(page)).toHaveCount(0);
});

test("no matching tasks shows the filter empty state and offers Clear filters on list and board", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}?priority=4`);

  await expect(page.getByText("No tasks match these filters")).toBeVisible();
  await expect(
    page
      .locator("[data-task-rows]")
      .getByRole("button", { name: "New task", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("main")
    .getByRole("button", { name: "Clear filters" })
    .last()
    .click();
  await expect(rowsOf(page)).toHaveCount(4);

  await open(page, `/teams/${project.key}?view=board&priority=4`);
  await expect(page.getByText("No tasks match these filters")).toBeVisible();
});

test("gone status, assignee, and label values still show as removable chips", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  await openSignedIn(page, reader.api);
  const goneStatus = randomUUID();
  const goneActor = randomUUID();
  const goneLabel = randomUUID();
  await open(
    page,
    `/teams/${project.key}?status=${goneStatus}&assignee=${goneActor}&label=${goneLabel}`,
  );

  await expect(activeFilters(page)).toContainText("Status is Unknown status");
  await expect(activeFilters(page)).toContainText(
    "Assignee is A former member",
  );
  await expect(activeFilters(page)).toContainText("Labels is Unknown label");

  await activeFilters(page)
    .getByRole("button", { name: "Remove Status filter" })
    .click();
  await activeFilters(page)
    .getByRole("button", { name: "Remove Assignee filter" })
    .click();
  await activeFilters(page)
    .getByRole("button", { name: "Remove Labels filter" })
    .click();
  await expect(activeFilters(page)).toHaveCount(0);
  await expect(rowsOf(page)).toHaveCount(4);
});

test("keyboard-only filtering opens the menu with F, toggles a filter, and removes its chip", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);

  await page.keyboard.press("f");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Priority" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Urgent" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");

  await expect(activeFilters(page)).toContainText("Priority is Urgent");
  await expect(rowsOf(page)).toHaveCount(1);

  const remove = activeFilters(page).getByRole("button", {
    name: "Remove Priority filter",
  });
  await remove.focus();
  await page.keyboard.press("Enter");
  await expect(activeFilters(page)).toHaveCount(0);
  await expect(rowsOf(page)).toHaveCount(4);
  await expect(
    page.getByRole("button", { name: "Filter", exact: true }),
  ).toBeFocused();

  await open(page, `/teams/${project.key}?priority=4`);
  const clearEmpty = page
    .getByRole("main")
    .getByRole("button", { name: "Clear filters" })
    .last();
  await clearEmpty.focus();
  await page.keyboard.press("Enter");
  await expect(rowsOf(page)).toHaveCount(4);
  await expect(
    page.getByRole("button", { name: "Filter", exact: true }),
  ).toBeFocused();
});

test.describe("when labels fail to load", () => {
  test.use({ serviceWorkers: "block" });

  test("team page still opens, offers No label, shows ellipsis on label chips, and loads labels on reconnect", async ({
    page,
  }) => {
    const { project, reader, bug } = await seedTeam();
    await openSignedIn(page, reader.api);
    let fail = true;
    let attempts = 0;
    await page.route(/\/api\/v1\/labels/, (route) => {
      if (fail) {
        attempts += 1;
        return route.fulfill({ status: 400, body: "Unavailable" });
      }
      return route.continue();
    });
    await open(page, `/teams/${project.key}?label=${bug.id}`);

    await expect(rowsOf(page)).toHaveCount(2);
    await expect.poll(() => attempts).toBeGreaterThan(0);
    await expect(activeFilters(page)).toContainText("Labels is …");
    await expect(activeFilters(page)).not.toContainText("Unknown label");

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Labels" }).hover();
    await expect(
      page.getByRole("menu").last().getByRole("menuitemcheckbox"),
    ).toHaveText(["No label"]);
    await page.keyboard.press("Escape");

    fail = false;
    await setWorkerOffline(page.context(), true);
    await setWorkerOffline(page.context(), false);

    await expect(activeFilters(page)).toContainText("Labels is Bug");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Labels" }).hover();
    await expect(
      page.getByRole("menu").last().getByRole("menuitemcheckbox"),
    ).toHaveText(["No label", "Bug", "Docs"]);
  });
});

test("assignee menu includes non-member assignees on team tasks and disambiguates duplicate names with handles", async ({
  page,
}) => {
  const { api } = await workspace();
  const key = `P${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Public ${key}`, visibility: "public" },
  });
  const reader = await newReader(api, project);
  const s1 = uniqueSuffix();
  const s2 = uniqueSuffix();
  const samMember = await joinByInvite(api, {
    email: `sam-${s1}@example.test`,
    handle: `sam-${s1}`,
    displayName: "Sam Lee",
    password: passphrases.reader,
    role: "member",
  });
  const samOutsider = await joinByInvite(api, {
    email: `sam-${s2}@example.test`,
    handle: `sam-${s2}`,
    displayName: "Sam Lee",
    password: passphrases.reader,
    role: "member",
  });
  await api.request(setProjectMemberRoute, {
    params: { key, actorId: samMember.id },
    body: { role: "member" },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const todo = statuses.find((s) => s.name === "Todo");
  if (!todo) throw new Error("Missing Todo status");
  const todoId = todo.id;
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Member task",
      statusId: todoId,
      assigneeId: samMember.id,
    },
  });
  await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Outsider task",
      statusId: todoId,
      assigneeId: samOutsider.id,
    },
  });

  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Assignee" }).hover();
  const menu = page.getByRole("menu").last();
  await expect(menu.getByRole("menuitemcheckbox")).toContainText([
    "Unassigned",
    reader.user.displayName,
    `Sam Lee @${samMember.handle}`,
    `Sam Lee @${samOutsider.handle}`,
  ]);
  await menu
    .getByRole("menuitemcheckbox", { name: `Sam Lee @${samOutsider.handle}` })
    .click();
  await page.keyboard.press("Escape");

  await expect(rowsOf(page)).toHaveCount(1);
  await expect(rowsOf(page).first()).toContainText("Outsider task");
  await expect(activeFilters(page)).toContainText(
    `Assignee is Sam Lee @${samOutsider.handle}`,
  );
  await api.request(updateProjectRoute, {
    params: { key },
    body: { visibility: "private" },
  });
});

test("selected assignee with no remaining team task stays in the Assignee menu so it can be unchecked alone", async ({
  page,
}) => {
  const { project, reader } = await seedTeam();
  const { api } = await workspace();
  const suffix = uniqueSuffix();
  const outsider = await joinByInvite(api, {
    email: `outsider-${suffix}@example.test`,
    handle: `outsider-${suffix}`,
    displayName: `Outsider ${suffix}`,
    password: passphrases.reader,
    role: "member",
  });

  await installApiSession(page, reader.api);
  await open(
    page,
    `/teams/${project.key}?assignee=${reader.user.id},${outsider.id}`,
  );
  await expect(activeFilters(page)).toContainText(
    `Assignee is ${reader.user.displayName}, ${outsider.displayName}`,
  );

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Assignee" }).hover();
  const menu = page.getByRole("menu").last();
  const outsiderItem = menu.getByRole("menuitemcheckbox", {
    name: outsider.displayName,
  });
  await expect(outsiderItem).toHaveAttribute("aria-checked", "true");
  await outsiderItem.click();
  await page.keyboard.press("Escape");

  await expect(activeFilters(page)).toContainText(
    `Assignee is ${reader.user.displayName}`,
  );
  await expect(activeFilters(page)).not.toContainText(outsider.displayName);
});

test.describe("at 390 pixels by touch", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("filters tasks and clears without horizontal scroll", async ({
    page,
  }) => {
    const { project, reader } = await seedTeam();
    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);
    expect(
      await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
    ).toBe(true);

    await page.getByRole("button", { name: "Filter", exact: true }).tap();
    await page.getByRole("menuitem", { name: "Priority" }).tap();
    await page.getByRole("menuitemcheckbox", { name: "Urgent" }).tap();
    await page.keyboard.press("Escape");

    await expect(activeFilters(page)).toContainText("Priority is Urgent");
    await expect(rowsOf(page)).toHaveCount(1);
    await expectNoHorizontalScroll(page);

    for (const name of [
      "Priority is, switch to is not",
      "Remove Priority filter",
    ]) {
      const button = activeFilters(page).getByRole("button", { name });
      const box = await button.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(24);
      expect(box?.height).toBeGreaterThanOrEqual(24);
    }

    await activeFilters(page)
      .getByRole("button", { name: "Priority is, switch to is not" })
      .tap();
    await expect(activeFilters(page)).toContainText("Priority is not Urgent");
    await expect(rowsOf(page)).toHaveCount(3);
    await expectNoHorizontalScroll(page);

    await activeFilters(page)
      .getByRole("button", { name: "Remove Priority filter" })
      .tap();
    await expect(activeFilters(page)).toHaveCount(0);
  });

  test("sets two conditions by touch in one menu and returns focus to the condition", async ({
    page,
  }) => {
    const { project, reader, tasks } = await seedTeam();
    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);
    const trigger = page.getByRole("button", { name: "Filter", exact: true });
    const conditions = page.getByRole("menu", { name: "Filter", exact: true });
    const status = conditions.getByRole("menuitem", { name: "Status" });

    await trigger.tap();
    const initial = await conditions.boundingBox();
    await status.tap();
    const statuses = page.getByRole("menu", { name: "Status", exact: true });
    await expect(conditions).toBeHidden();
    await expect(statuses).toBeInViewport({ ratio: 1 });
    const current = await statuses.boundingBox();
    expect(current?.x).toBe(initial?.x);
    expect(current?.y).toBe(initial?.y);
    const todo = statuses.getByRole("menuitemcheckbox", { name: "Todo" });
    await todo.tap();
    await expect(todo).toBeChecked();
    await statuses.getByRole("menuitem", { name: "Status" }).tap();
    await expect(status).toBeFocused();
    await conditions.getByRole("menuitem", { name: "Priority" }).tap();
    const priorities = page.getByRole("menu", {
      name: "Priority",
      exact: true,
    });
    const high = priorities.getByRole("menuitemcheckbox", { name: "High" });
    await high.tap();
    await expect(high).toBeChecked();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("status") === tasks.overdue.statusId &&
        url.searchParams.get("priority") === "2",
    );
    await page.keyboard.press("Escape");
    await expect(priorities).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("full label names stay visible and the back entry stays in sight while scrolling", async ({
    page,
  }) => {
    const { project, reader } = await seedTeam();
    const { api } = await workspace();
    const longLabels = [
      "International Freight Reconciliation · Chilled",
      "International Freight Reconciliation · Frozen",
    ];
    for (const name of [
      ...longLabels,
      ...Array.from({ length: 14 }, (_, i) => `Shipment label ${i + 1}`),
    ]) {
      await api.request(createLabelRoute, {
        body: { name, color: "#8050b0", projectId: project.id },
      });
    }
    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);
    await page
      .getByRole("button", { name: "Filter", exact: true })
      .press("Enter");
    await page.keyboard.press("l");
    await expect(page.getByRole("menuitem", { name: "Labels" })).toBeFocused();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu", { name: "Labels", exact: true });
    const back = menu.getByRole("menuitem", { name: "Labels" });
    for (const name of longLabels) {
      const row = menu.getByRole("menuitemcheckbox", { name, exact: true });
      await expect(row).toBeInViewport({ ratio: 1 });
      expect(
        await row.getByText(name, { exact: true }).evaluate((label) => {
          const range = document.createRange();
          range.selectNodeContents(label);
          const row = label.closest('[role="menuitemcheckbox"]');
          const lines = [...range.getClientRects()];
          return (
            row !== null &&
            lines.length > 0 &&
            [label, row].every((element) => {
              const box = element.getBoundingClientRect();
              return lines.every(
                (line) =>
                  line.left >= box.left &&
                  line.right <= box.right &&
                  line.top >= box.top &&
                  line.bottom <= box.bottom,
              );
            })
          );
        }),
      ).toBe(true);
    }
    await expect(back).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(
      menu.getByRole("menuitemcheckbox", { name: "No label" }),
    ).toBeFocused();
    const { violations } = await new AxeBuilder({ page })
      .setLegacyMode()
      .include('[role="menu"]')
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(violations.map(({ id }) => id)).toEqual([]);
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitemcheckbox").last()).toBeFocused();
    await expect
      .poll(() => menu.evaluate((item) => item.scrollTop))
      .toBeGreaterThan(0);
    await expect(back).toBeInViewport({ ratio: 1 });
    await back.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Labels" })).toBeFocused();
  });

  test("Assignee values with a 60-letter name stay inside the viewport and select by touch", async ({
    page,
  }) => {
    const { project, reader } = await seedTeam();
    const { api } = await workspace();
    const suffix = uniqueSuffix();
    const longName =
      "AlexandriaBartholomewConstellationMontgomeryVanderbiltABCDEF";
    const member = await joinByInvite(api, {
      email: `long-${suffix}@example.test`,
      handle: `long-${suffix}`,
      displayName: longName,
      password: passphrases.reader,
      role: "member",
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: member.id },
      body: { role: "member" },
    });

    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);
    expect(
      await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
    ).toBe(true);

    await page.getByRole("button", { name: "Filter", exact: true }).tap();
    await page.getByRole("menuitem", { name: "Assignee" }).tap();
    const sub = page.getByRole("menu", { name: "Assignee" });
    await expect(sub).toBeVisible();
    const box = await sub.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);

    await sub.getByRole("menuitemcheckbox", { name: longName }).tap();
    await page.keyboard.press("Escape");
    await expect(activeFilters(page)).toContainText(`Assignee is ${longName}`);
    await expectNoHorizontalScroll(page);
  });
});

test.describe("at 390 pixels with a mouse", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("hover and click in the middle of Assignee open the submenu inside the viewport", async ({
    page,
  }) => {
    const { project, reader } = await seedTeam();
    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);
    expect(
      await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
    ).toBe(false);

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    const assignee = page.getByRole("menuitem", { name: "Assignee" });
    await assignee.hover();
    const sub = page.getByRole("menu", { name: "Assignee" });
    await expect(sub).toBeVisible();
    await assignee.click();
    await expect(sub).toBeVisible();
    const box = await sub.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);

    await sub
      .getByRole("menuitemcheckbox", { name: reader.user.displayName })
      .click();
    await page.keyboard.press("Escape");
    await expect(activeFilters(page)).toContainText(
      `Assignee is ${reader.user.displayName}`,
    );
  });
});

test.describe("at 768 pixels with a mouse", () => {
  test.use({ viewport: { width: 768, height: 844 } });

  test("Assignee submenu with a 60-letter name stays inside the viewport", async ({
    page,
  }) => {
    const { project, reader } = await seedTeam();
    const { api } = await workspace();
    const suffix = uniqueSuffix();
    const longName =
      "AlexandriaBartholomewConstellationMontgomeryVanderbiltABCDEF";
    const member = await joinByInvite(api, {
      email: `wide-${suffix}@example.test`,
      handle: `wide-${suffix}`,
      displayName: longName,
      password: passphrases.reader,
      role: "member",
    });
    await api.request(setProjectMemberRoute, {
      params: { key: project.key, actorId: member.id },
      body: { role: "member" },
    });

    await installApiSession(page, reader.api);
    await open(page, `/teams/${project.key}`);

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Assignee" }).hover();
    const sub = page.getByRole("menu", { name: "Assignee" });
    await expect(sub).toBeVisible();
    const box = await sub.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(768);
  });
});

test("switching a chip operator between is and is not updates tasks, status announcement, address, and board", async ({
  browser,
  page,
}) => {
  const { project, reader, colleague } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  await expect(page.locator("main header span[role=status]")).toHaveCount(0);
  await expect(activeFilters(page)).toHaveCount(0);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("menuitem", { name: "Priority" }).hover();
  await page.getByRole("menuitemcheckbox", { name: "Urgent" }).click();
  await page.keyboard.press("Escape");

  const status = activeFilters(page).getByRole("status");
  await expect(status).toHaveText("1 task");
  const op = activeFilters(page).getByRole("button", {
    name: "Priority is, switch to is not",
  });
  await op.focus();
  await page.keyboard.press("Enter");

  const flipped = activeFilters(page).getByRole("button", {
    name: "Priority is not, switch to is",
  });
  await expect(flipped).toBeFocused();
  await expect(activeFilters(page)).toContainText("Priority is not Urgent");
  await expect(rowsOf(page)).toHaveCount(3);
  await expect(status).toHaveText("3 tasks");
  await expect(page).toHaveURL(/\?priority=(!|%21)1$/);

  await page.keyboard.press("Tab");
  await expect(
    activeFilters(page).getByRole("button", { name: "Remove Priority filter" }),
  ).toBeFocused();

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const filterMenu = page.getByRole("menu");
  await expect(filterMenu.getByRole("menuitem")).toContainText([
    "Status",
    "Assignee",
    "Holder",
    "Priority is not",
    "Labels",
    "Project",
    "Due date",
    "Updated",
    "Pull request",
    "Text",
  ]);
  await filterMenu.getByRole("menuitem", { name: "Priority is not" }).hover();
  await expect(
    page.getByRole("menu", { name: "Priority is not" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  const sharedUrl = page.url();
  await page.reload();
  await expect(activeFilters(page)).toContainText("Priority is not Urgent");
  await expect(rowsOf(page)).toHaveCount(3);

  await page.goBack();
  await expect(activeFilters(page)).toContainText("Priority is Urgent");
  await expect(rowsOf(page)).toHaveCount(1);

  const other = await browser.newContext();
  const colleaguePage = await other.newPage();
  await installApiSession(colleaguePage, colleague.api);
  await open(colleaguePage, sharedUrl);
  await expect(activeFilters(colleaguePage)).toContainText(
    "Priority is not Urgent",
  );
  await expect(rowsOf(colleaguePage)).toHaveCount(3);
  await other.close();

  await open(page, `/teams/${project.key}?view=board&priority=!1&due=!bad`);
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  await expect(activeFilters(page)).toContainText("Priority is not Urgent");
  await expect(activeFilters(page)).not.toContainText("Due date");
  await expect(rowsOf(page)).toHaveCount(3);

  await page.getByRole("button", { name: "New task", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "New task in Todo" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
});

for (const width of [1280, 390]) {
  test(`Updated and reversed ordering work by keyboard at ${width} px and survive saving as a view`, async ({
    page,
  }) => {
    const { project, reader, tasks } = await seedTeam();
    await reader.api.request(createViewPreferencesRoute, {
      body: {
        type: "user",
        viewType: "allTasks",
        project: project.key,
        preferences: {
          viewOrdering: "dateUpdated",
          viewOrderingDirection: "asc",
        },
      },
    });
    const now = Date.now();
    await withDatabase(async (database) => {
      for (const [task, days] of [
        [tasks.overdue, 75],
        [tasks.undated, 65],
      ] as const) {
        await database.query("UPDATE task SET updated_at = $1 WHERE id = $2", [
          new Date(now - days * 86_400_000),
          task.id,
        ]);
      }
    });
    await page.setViewportSize({ width, height: 844 });
    await stopFollowingChanges(page);
    await installApiSession(page, reader.api);
    await page.goto(`/teams/${project.key}`);
    const titles = () =>
      rowsOf(page).getByRole("link", {
        name: new RegExp(`${project.key}-\\d+`),
      });
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await expect(filter).toBeVisible();
    await expect(
      titles().filter({ hasText: tasks.undated.title }),
    ).toBeVisible();
    const taskReads: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/tasks")
        taskReads.push(request.url());
    });
    await page.keyboard.press("f");
    const updated = page.getByRole("menuitem", {
      name: "Updated",
      exact: true,
    });
    await page.keyboard.press("u");
    await expect(updated).toBeFocused();
    await page.keyboard.press("ArrowRight");
    const choices = page
      .getByRole("menu", { name: "Updated" })
      .getByRole("menuitemcheckbox");
    await expect(choices).toHaveText([
      "In the last 7 days",
      "More than 30 days ago",
      "More than 60 days ago",
      "More than 90 days ago",
    ]);
    const longestWindow = choices.getByText("More than 60 days ago", {
      exact: true,
    });
    await expect
      .poll(() =>
        longestWindow.evaluate(
          (text) =>
            text.scrollWidth <= text.clientWidth &&
            text.scrollHeight <= text.clientHeight,
        ),
      )
      .toBe(true);
    await page.keyboard.press("Enter");
    await expect(activeFilters(page)).toContainText(
      "Updated is In the last 7 days",
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(
      choices.filter({ hasText: "In the last 7 days" }),
    ).toHaveAttribute("aria-checked", "false");
    await expect(
      choices.filter({ hasText: "More than 60 days ago" }),
    ).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\?updated=older60$/);
    await expect(activeFilters(page).getByRole("status")).toHaveText("2 tasks");

    const display = page.getByRole("button", { name: "Display options" });
    const menu = page.getByRole("menu", { name: "Display options" });
    await display.click();
    await expect(
      menu.getByRole("menuitemradio", { name: "Recently updated" }),
    ).toHaveAttribute("aria-checked", "true");
    await expect(titles()).toHaveText([
      tasks.undated.title,
      tasks.overdue.title,
    ]);
    const reverse = menu.getByRole("menuitem", { name: "Oldest first" });
    await reverse.focus();
    await page.keyboard.press("Enter");
    await expect(display).toBeFocused();
    await expect(titles()).toHaveText([
      tasks.overdue.title,
      tasks.undated.title,
    ]);
    expect(taskReads).toEqual([]);
    await expectNoHorizontalScroll(page);

    await page.getByRole("button", { name: "Save view" }).click();
    const dialog = page.getByRole("dialog", { name: "Save view" });
    await dialog.getByRole("textbox", { name: "Name" }).fill("Older work");
    await dialog
      .getByRole("button", { name: "Save view", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Older work", exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(activeFilters(page)).toContainText(
      "Updated is More than 60 days ago",
    );
    await expect(titles()).toHaveText([
      tasks.overdue.title,
      tasks.undated.title,
    ]);

    await display.click();
    await menu.getByRole("menuitemradio", { name: "Manual" }).click();
    const ungroup = menu.getByRole("menuitem", {
      name: "No grouping",
      exact: true,
    });
    await expect(ungroup).toHaveAccessibleDescription(
      "Manual order applies within each group.",
    );
    await expect(
      menu.getByRole("menuitem", { name: /^(Oldest|Newest) first$/ }),
    ).toHaveCount(0);
    await ungroup.focus();
    await page.keyboard.press("Enter");
    await display.click();
    await expect(
      menu.getByRole("menuitemradio", { name: "No grouping" }),
    ).toHaveAttribute("aria-checked", "true");
  });
}

test("Me, chosen by keyboard, shows each reader of the address their own tasks", async ({
  browser,
  page,
}) => {
  const { project, reader, colleague } = await seedTeam();
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  await expect(rowsOf(page)).toHaveCount(4);

  await page.keyboard.press("f");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Assignee" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("menuitemcheckbox", { name: "Me", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\?assignee=me$/);
  await expect(activeFilters(page)).toContainText("Assignee is Me");
  await expect(rowsOf(page)).toHaveCount(2);

  await page.reload();
  await expect(activeFilters(page)).toContainText("Assignee is Me");
  await expect(rowsOf(page)).toHaveCount(2);

  const other = await browser.newContext();
  const colleaguePage = await other.newPage();
  await installApiSession(colleaguePage, colleague.api);
  await open(colleaguePage, page.url());
  await expect(activeFilters(colleaguePage)).toContainText("Assignee is Me");
  await expect(rowsOf(colleaguePage)).toHaveCount(1);
  await expect(rowsOf(colleaguePage)).toContainText("Draft field notes");
  await colleaguePage
    .getByRole("button", { name: "New task", exact: true })
    .click();
  await expect(
    colleaguePage.getByRole("dialog").getByRole("button", {
      name: `Assignee: ${colleague.user.displayName}`,
    }),
  ).toBeVisible();
  await other.close();
});
