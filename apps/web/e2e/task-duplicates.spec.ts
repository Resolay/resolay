import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  problemType,
  type StatusType,
  type Task,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { answered, stopFollowingChanges } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

async function tasks(state: StatusType = "unstarted", subject = "delivery") {
  const { api } = await workspace();
  const team = (name: string) =>
    api.request(createProjectRoute, {
      body: {
        name,
        key: `D${uniqueSuffix().toUpperCase()}`,
        visibility: "private",
      },
    });
  const project = await team("Delivery");
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusId = statuses.find(({ type }) => type === state)?.id;
  if (!statusId) throw new Error(`No ${state} status`);
  const add = async (title: string, projectId = project.id, copy = false) =>
    (
      await api.request(createTaskRoute, {
        body: {
          projectId,
          title,
          ...(copy && {
            statusId,
            description: "Review the delivery details.",
          }),
        },
      })
    ).task;
  const original = await add(`Plan the ${subject}`);
  const copy = await add(`Check the ${subject}`, project.id, true);
  const stored = () => api.request(getTaskRoute, { params: { ref: copy.id } });
  const change = (body: UpdateTask) =>
    api.request(updateTaskRoute, { params: { ref: copy.id }, body });
  return { project, reader, original, copy, stored, change, team, add };
}

const command = "Mark as duplicate of…";
const taskPath = (task: Task) => `/tasks/${task.identifier}`;
const actions = (page: Page) =>
  page.getByRole("button", { name: "Task actions" });
const picker = (page: Page) =>
  page.getByRole("combobox", { name: "Mark as duplicate of" });
const mark = (page: Page) =>
  page.getByRole("button", { name: "Mark as duplicate", exact: true });
const undo = (page: Page) =>
  page.getByRole("button", { name: "Undo", exact: true });
const remove = (page: Page) =>
  page.getByRole("button", { name: "Remove duplicate" });
const badge = (original: Task) => `Duplicate of ${original.identifier}`;
const originalLink = (page: Page, original: Task) =>
  page.getByRole("link", { name: badge(original), exact: true });
const row = (page: Page, task: Task) =>
  page.locator(`a[data-row][href="${taskPath(task)}"]`);
const confirmation = (page: Page, copy: Task, original: Task) =>
  page.getByRole("dialog", {
    name: `Mark ${copy.identifier} as a duplicate of ${original.identifier}?`,
  });

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await target.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

async function chooseOriginal(page: Page, original: Task) {
  await actions(page).click();
  await page.getByRole("menuitem", { name: command }).click();
  await picker(page).fill(original.identifier);
  await page
    .getByRole("option", { name: `${original.identifier} ${original.title}` })
    .click();
}

function nextPatch(page: Page, task: Task) {
  return answered(page, "PATCH", new RegExp(`/api/v1${taskPath(task)}$`));
}

test("at 390 pixels the keyboard confirms a duplicate and undoes it from the copy", async ({
  page,
}, run) => {
  const subject = `delivery${uniqueSuffix()}`;
  const { reader, copy, original, stored } = await tasks("unstarted", subject);
  await page.setViewportSize({ width: 390, height: 844 });
  await openSignedIn(page, reader.api, taskPath(copy));
  await tabTo(page, actions(page));
  await page.keyboard.press("Enter");
  await page.keyboard.press("m");
  await expect(page.getByRole("menuitem", { name: command })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions(page)).toBeFocused();

  await page.keyboard.press("Control+k");
  const search = page.getByRole("combobox", { name: "Command menu" });
  await expect(search).toBeFocused();
  await page.keyboard.insertText(command.slice(0, -1));
  await expect(page.getByRole("option", { name: command })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.insertText(subject);
  const hit = page.getByRole("option", {
    name: `${original.identifier} ${original.title}`,
  });
  const otherHit = page.getByRole("option", {
    name: `${copy.identifier} ${copy.title}`,
  });
  await expect(hit).toBeVisible();
  await expect(otherHit).toBeVisible();
  await expect(
    hit.or(otherHit).and(page.getByRole("option", { selected: true })),
  ).toBeVisible();
  if ((await hit.getAttribute("aria-selected")) === "true") {
    await page.keyboard.press("ArrowDown");
    await expect(otherHit).toHaveAttribute("aria-selected", "true");
  }
  await page.keyboard.press("ArrowUp");
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  const question = confirmation(page, copy, original);
  await expect(question).toHaveAccessibleDescription(
    "This cancels the task and can unblock other tasks.",
  );
  const back = question.getByRole("button", { name: "Go back" });
  const [backBox, markBox] = await boxesOf(back, mark(page));
  expect(markBox.y).toBeGreaterThanOrEqual(backBox.y + backBox.height);
  await page.screenshot({
    path: run.outputPath("duplicate-confirmation-390.png"),
  });
  await tabTo(page, back);
  await page.keyboard.press("Enter");
  await expect(actions(page)).toBeFocused();
  expect((await stored()).duplicateOf).toBeNull();

  await page.keyboard.press("Enter");
  await page.keyboard.press("m");
  await expect(page.getByRole("menuitem", { name: command })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.insertText(original.identifier);
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await tabTo(page, mark(page));
  await page.keyboard.press("Enter");
  const link = originalLink(page, original);
  await expect(link).toHaveAttribute("href", taskPath(original));
  await expect(actions(page)).toBeFocused();
  await expect(undo(page)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: run.outputPath("duplicate-task-390.png") });

  const marked = await stored();
  expect(marked.canceledAt).not.toBeNull();
  const patch = nextPatch(page, copy);
  await page.keyboard.press("Control+z");
  const request = (await patch).request();
  expect(request.postDataJSON()).toEqual({ duplicateOf: null });
  expect(request.headers()["if-match"]).toBe(`"${marked.version}"`);
  await expect(link).toBeHidden();
  expect((await stored()).statusId).toBe(copy.statusId);
});

test("a completed copy can be marked, removed and reopened, and stale Undo reports the refusal", async ({
  page,
}, run) => {
  const { reader, copy, original, stored, change } = await tasks("completed");
  await page.setViewportSize({ width: 1280, height: 900 });
  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api, taskPath(copy));
  await chooseOriginal(page, original);
  await expect(confirmation(page, copy, original)).toHaveAccessibleDescription(
    "This cancels the completed task.",
  );
  await page.screenshot({
    path: run.outputPath("duplicate-confirmation-1280.png"),
  });
  await mark(page).click();
  await expect(originalLink(page, original)).toBeVisible();
  await expect(undo(page)).toBeVisible();
  await page.screenshot({ path: run.outputPath("duplicate-task-1280.png") });
  await change({ title: "Check the revised delivery" });

  const patch = nextPatch(page, copy);
  await undo(page).click();
  expect((await patch).status()).toBe(412);
  await expect(
    page.getByRole("status").filter({ hasText: "Not taken back." }),
  ).toContainText("Someone changed it in the meantime.");
  await expect(originalLink(page, original)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    "Check the revised delivery",
  );
  await remove(page).click();
  await expect(originalLink(page, original)).toBeHidden();
  expect((await stored()).statusId).toBe(copy.statusId);

  await chooseOriginal(page, original);
  await mark(page).click();
  await expect(originalLink(page, original)).toBeVisible();
  await page.getByRole("button", { name: "Status: Canceled" }).click();
  await page.getByRole("menuitem", { name: "Todo", exact: true }).click();
  await expect(originalLink(page, original)).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Status: Todo" }),
  ).toBeVisible();
  expect((await stored()).duplicateOf).toBeNull();
});

test("marking and undoing an already canceled copy updates both pages and search without a status change", async ({
  page,
}) => {
  const { project, reader, copy, original, stored } = await tasks("canceled");
  await stopFollowingChanges(page);
  const list = `/teams/${project.key}`;
  const teamLink = page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: project.name });
  await openSignedIn(page, reader.api, list);
  await expect(row(page, copy)).not.toContainText(badge(original));
  await row(page, original).click();
  const duplicates = page.getByRole("list", { name: "Duplicates" });
  await expect(duplicates).toBeHidden();
  await page.goBack();
  await row(page, copy).click();
  await chooseOriginal(page, original);
  await expect(confirmation(page, copy, original)).toBeVisible();

  const patch = nextPatch(page, copy);
  await mark(page).click();
  expect(await (await patch).json()).toMatchObject({
    task: { version: copy.version },
    change: null,
  });
  await expect(originalLink(page, original)).toBeVisible();
  await originalLink(page, original).click();
  const copyLink = duplicates.getByRole("link", { name: copy.identifier });
  await expect(copyLink).toBeVisible();
  await copyLink.click();
  await teamLink.click();
  const listedCopy = row(page, copy);
  await expect(listedCopy).toContainText(badge(original));
  await expect(listedCopy.getByText(copy.title)).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(row(page, original)).not.toContainText("Duplicate of");
  await page.getByRole("link", { name: "Active", exact: true }).click();
  await expect(listedCopy).toBeHidden();
  await page.keyboard.press("Control+k");
  await page
    .getByRole("combobox", { name: "Command menu" })
    .fill(copy.identifier);
  const found = page.getByRole("option").filter({ hasText: badge(original) });
  await expect(found).toContainText(copy.title);
  await found.click();
  await undo(page).click();
  await expect(originalLink(page, original)).toBeHidden();
  expect(await stored()).toMatchObject({
    version: copy.version,
    duplicateOf: null,
  });
  await teamLink.click();
  await expect(listedCopy).not.toContainText(badge(original));
  await row(page, original).click();
  await expect(duplicates).toBeHidden();
});

test("choosing a different original keeps the existing duplicate link", async ({
  page,
}) => {
  const { reader, copy, original, add, stored } = await tasks();
  const other = await add("Schedule the pickup");
  await openSignedIn(page, reader.api, taskPath(copy));
  await chooseOriginal(page, original);
  await mark(page).click();
  await expect(originalLink(page, original)).toBeVisible();
  await expect(undo(page)).toBeVisible();

  await chooseOriginal(page, other);
  const patch = nextPatch(page, copy);
  await mark(page).click();
  const refusal = await patch;
  expect(refusal.status()).toBe(422);
  expect(await refusal.json()).toMatchObject({
    type: problemType("invalid-duplicate"),
  });
  await expect(originalLink(page, original)).toBeVisible();
  expect((await stored()).duplicateOf).toBe(original.identifier);

  await undo(page).click();
  await expect(originalLink(page, original)).toBeHidden();
  expect(await stored()).toMatchObject({
    duplicateOf: null,
    statusId: copy.statusId,
  });
});

test("saving a duplicate keeps its visible link offline and omits a private original for other readers", async ({
  page,
  context,
}) => {
  const { reader, copy, original, change, team, add } = await tasks("canceled");
  const hiddenTeam = await team("Private delivery");
  const hidden = await add("Private delivery plan", hiddenTeam.id);
  await change({ duplicateOf: hidden.identifier });
  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await signIn(page, reader.credentials);
  await page.goto(taskPath(copy));
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    copy.title,
  );
  await expect(page.getByText("Duplicate of")).toBeHidden();
  await expect(remove(page)).toBeHidden();

  await change({ duplicateOf: null });
  await chooseOriginal(page, original);
  await mark(page).click();
  await expect(originalLink(page, original)).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (path) => {
        const cache = await caches.open("resolay-api-2");
        const answer = await cache.match(
          `/api/v1${path}?include=graph%2CpullRequests`,
        );
        return (await answer?.json())?.duplicateOf;
      }, taskPath(copy)),
    )
    .toBe(original.identifier);
  await setWorkerOffline(context, true);
  await expect(remove(page)).toBeDisabled();
  await expect(undo(page)).toBeDisabled();
  await page.reload();
  await expect(originalLink(page, original)).toBeVisible();
  await expect(remove(page)).toBeDisabled();
  await actions(page).click();
  await expect(page.getByRole("menuitem", { name: command })).toBeDisabled();
  await setWorkerOffline(context, false);
});
