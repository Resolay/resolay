import AxeBuilder from "@axe-core/playwright";
import {
  archiveTaskRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
  type Task,
  type TaskSummary,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import {
  answered,
  changeCheckAnswered,
  nextChangeCheck,
  stopFollowingChanges,
} from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn, signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";
import { setWorkerOffline } from "./worker-network.ts";

const command = "Add related task…";
const taskPath = (task: Task) => `/tasks/${task.identifier}`;
const actions = (page: Page) =>
  page.getByRole("button", { name: "Task actions" });
const picker = (page: Page) =>
  page.getByRole("combobox", { name: "Add related task" });
const relationsSection = (page: Page) =>
  page.getByRole("region", { name: "Relations" });
const relatedList = (page: Page) =>
  relationsSection(page).getByRole("list", { name: "Related", exact: true });
const undo = (page: Page) =>
  page.getByRole("button", { name: "Undo", exact: true });

async function tabTo(page: Page, target: Locator) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await target.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

async function setup(subject = `signal${uniqueSuffix()}`) {
  const { api } = await workspace();
  const team = (name: string) =>
    api.request(createProjectRoute, {
      body: {
        name,
        key: `R${uniqueSuffix().toUpperCase()}`,
        visibility: "private",
      },
    });
  const project = await team("Relations");
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const statusId = (type: string) => {
    const found = statuses.find((s) => s.type === type);
    if (!found) throw new Error(`No ${type} status`);
    return found.id;
  };
  const add = async (
    title: string,
    projectId = project.id,
    extra: { statusId?: string } = {},
  ) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId, title, ...extra },
      })
    ).task;
  const first = await add(`Build the ${subject}`);
  const second = await add(`Review the ${subject}`, project.id, {
    statusId: statusId("completed"),
  });
  const stored = (task: Task) =>
    api.request(getTaskRoute, { params: { ref: task.id } });
  const change = (task: Pick<Task, "id">, body: UpdateTask) =>
    api.request(updateTaskRoute, { params: { ref: task.id }, body });
  return { api, project, reader, first, second, team, add, stored, change };
}

test("by keyboard alone a related task is added, shown on both tasks, excluded from the picker, removed, and undone both ways", async ({
  page,
}) => {
  const subject = `bridge${uniqueSuffix()}`;
  const { reader, first, second, stored } = await setup(subject);
  await openSignedIn(page, reader.api, taskPath(first));
  await expect(actions(page)).toBeVisible();
  await expect(relatedList(page)).toHaveCount(0);

  await tabTo(page, actions(page));
  await page.keyboard.press("Enter");
  const menuItem = page.getByRole("menuitem", { name: command });
  await expect(menuItem).toBeVisible();
  await menuItem.focus();
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.insertText(subject);
  await expect(
    page.getByRole("option", { name: `${second.identifier} ${second.title}` }),
  ).toBeVisible();
  await expect(
    page.getByRole("option", { name: first.identifier }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(actions(page)).toBeFocused();

  await page.keyboard.press("Control+k");
  await expect(
    page.getByRole("combobox", { name: "Command menu" }),
  ).toBeFocused();
  await page.keyboard.insertText("add related");
  await expect(page.getByRole("option", { name: command })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.insertText(second.identifier);
  await expect(
    page.getByRole("option", { name: `${second.identifier} ${second.title}` }),
  ).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");

  const link = relatedList(page).getByRole("link", { name: second.identifier });
  await expect(link).toHaveAccessibleName(
    `Finished ${second.identifier} ${second.title} Unassigned`,
  );
  await expect(link.locator("[data-status-type=completed]")).toBeVisible();
  await expect(link.getByText(second.title)).toHaveCSS(
    "text-decoration-line",
    "line-through",
  );
  await expect(actions(page)).toBeFocused();
  await expect(
    page.getByRole("status").filter({
      hasText: `Related ${first.identifier} and ${second.identifier}`,
    }),
  ).toBeVisible();

  await page.keyboard.press("Control+k");
  await page.keyboard.insertText("add related");
  await expect(page.getByRole("option", { name: command })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Enter");
  await expect(picker(page)).toBeFocused();
  await page.keyboard.insertText(second.identifier);
  await expect(
    page.getByRole("option", { name: second.identifier }),
  ).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText(
    "No results",
  );
  await page.keyboard.press("Escape");

  const axe = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(axe.violations).toEqual([]);

  await link.click();
  await expect(page).toHaveURL(taskPath(second));
  await expect(
    relatedList(page).getByRole("link", { name: first.identifier }),
  ).toHaveAccessibleName(`Open ${first.identifier} ${first.title} Unassigned`);

  await page.goBack();
  await expect(page).toHaveURL(taskPath(first));
  await expect(link).toBeVisible();

  await page.keyboard.press("Control+z");
  await expect(relatedList(page)).toHaveCount(0);
  expect((await stored(first)).related).toEqual([]);

  await actions(page).click();
  await page.getByRole("menuitem", { name: command }).click();
  await picker(page).fill(second.identifier);
  await page.getByRole("option", { name: second.identifier }).click();
  await expect(link).toBeVisible();

  const removeButton = relatedList(page).getByRole("button", {
    name: `Remove ${second.identifier}`,
  });
  await tabTo(page, removeButton);
  await page.keyboard.press("Enter");
  await expect(relatedList(page)).toHaveCount(0);
  await expect(relationsSection(page)).toBeFocused();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: `Removed relation to ${second.identifier}` }),
  ).toBeVisible();
  expect((await stored(first)).related).toEqual([]);

  await undo(page).click();
  await expect(link).toBeVisible();
  expect((await stored(first)).related?.map(({ id }) => id)).toEqual([
    second.id,
  ]);
});

test("when another person removes a related link, focus stays near it without scrolling or taking focus back", async ({
  page,
}) => {
  const { reader, first, second, add, change, stored } = await setup();
  const tasks = [
    second,
    await add("Plan"),
    await add("Make"),
    await add("Review"),
  ];
  await change(first, {
    description: Array.from({ length: 60 }, (_, i) => `Step ${i}`).join("\n\n"),
    related: tasks.map(({ id }) => id),
  });
  const [earliest, middle, last, other] = (await stored(first)).related ?? [];
  if (!earliest || !middle || !last || !other) throw new Error("Missing link");
  await page.clock.install();
  const following = changeCheckAnswered(page);
  await openSignedIn(page, reader.api, taskPath(first));
  const section = relationsSection(page);
  const link = ({ identifier }: TaskSummary) =>
    relatedList(page).getByRole("link", { name: identifier });
  const remove = async (task: TaskSummary) => {
    await change(task, {
      removeRelated: [first.identifier],
      title: `Finished ${task.title}`,
    });
    await nextChangeCheck(page);
    await expect(link(task)).toHaveCount(0, { timeout: 15_000 });
  };
  await expect(link(other)).toBeVisible();
  await following;
  await link(other).focus();
  const blocker = section.getByRole("button", { name: "Add blocker" });
  await blocker.focus();
  await remove(other);
  await expect(blocker).toBeFocused();

  await expect(
    page.getByRole("textbox", { name: "Description" }),
  ).toContainText("Step 59");
  await link(middle).focus();
  await page.evaluate(() => scrollTo(0, innerHeight));
  await expect(page.locator("[data-task-context]")).toBeVisible();
  await expect(section).not.toBeInViewport();
  await expect(link(middle)).toBeFocused();
  const position = () => page.evaluate(() => [scrollX, scrollY]);
  const before = await position();
  await remove(middle);
  await expect(link(last)).toBeFocused();
  expect(await position()).toEqual(before);
  await remove(last);
  await expect(link(earliest)).toBeFocused();
  expect(await position()).toEqual(before);
  await remove(earliest);
  await expect(section).toBeFocused();
  expect(await position()).toEqual(before);
  await expect(page).toHaveURL(taskPath(first));
  await page.keyboard.press("Tab");
  await expect(
    section.getByRole("button", { name: "Add sub-task" }),
  ).toBeFocused();
});

test("refusals from an archived task or lost team access explain why and refresh to what is true", async ({
  page,
}) => {
  const { api, reader, first, second, team, add, change } = await setup();
  const privateTeam = await team("Restricted");
  await api.request(setProjectMemberRoute, {
    params: { key: privateTeam.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const cross = await add("Cross-team work", privateTeam.id);
  await change(first, { related: [cross.identifier] });

  await stopFollowingChanges(page);
  await openSignedIn(page, reader.api, taskPath(first));
  await expect(
    relatedList(page).getByRole("link", { name: cross.identifier }),
  ).toBeVisible();

  await actions(page).click();
  await page.getByRole("menuitem", { name: command }).click();
  await picker(page).fill(second.identifier);
  await expect(
    page.getByRole("option", { name: second.identifier }),
  ).toBeVisible();
  await api.request(archiveTaskRoute, { params: { ref: second.id } });
  const archiveRefusal = answered(
    page,
    "PATCH",
    new RegExp(`/api/v1${taskPath(first)}$`),
  );
  await page.getByRole("option", { name: second.identifier }).click();
  expect((await archiveRefusal).status()).toBe(422);
  await expect(page.getByRole("alert")).toContainText("The task is archived");
  await expect(
    relatedList(page).getByRole("link", { name: second.identifier }),
  ).toHaveCount(0);

  await api.request(removeProjectMemberRoute, {
    params: { key: privateTeam.key, actorId: reader.user.id },
  });
  const accessRefusal = answered(
    page,
    "PATCH",
    new RegExp(`/api/v1${taskPath(first)}$`),
  );
  await relatedList(page)
    .getByRole("button", { name: `Remove ${cross.identifier}` })
    .click();
  expect((await accessRefusal).status()).toBe(404);
  await expect(relationsSection(page).getByRole("alert")).toContainText(
    "Not found",
  );
  await expect(relatedList(page)).toHaveCount(0);
});

test("offline shows saved links with actions disabled, and an archived task shows its links without actions", async ({
  page,
  context,
}) => {
  const { api, reader, first, second, change } = await setup();
  await change(first, { related: [second.identifier] });

  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await signIn(page, reader.credentials);
  await page.goto(taskPath(first));
  await expect(
    relatedList(page).getByRole("link", { name: second.identifier }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (path) => {
        const cache = await caches.open("resolay-api-2");
        const answer = await cache.match(
          `/api/v1${path}?include=graph%2CpullRequests`,
        );
        return (await answer?.json())?.related?.length;
      }, taskPath(first)),
    )
    .toBe(1);

  await setWorkerOffline(context, true);
  await page.reload();
  await expect(
    relatedList(page).getByRole("link", { name: second.identifier }),
  ).toBeVisible();
  await expect(
    relatedList(page).getByRole("button", {
      name: `Remove ${second.identifier}`,
    }),
  ).toBeDisabled();
  await actions(page).click();
  await expect(page.getByRole("menuitem", { name: command })).toBeDisabled();
  await page.keyboard.press("Escape");
  await setWorkerOffline(context, false);

  await api.request(archiveTaskRoute, { params: { ref: first.id } });
  await page.reload();
  await expect(
    relatedList(page).getByRole("link", { name: second.identifier }),
  ).toBeVisible();
  await expect(
    relatedList(page).getByRole("button", {
      name: `Remove ${second.identifier}`,
    }),
  ).toHaveCount(0);
  await actions(page).click();
  await expect(page.getByRole("menuitem", { name: command })).toHaveCount(0);
});

test.describe("at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("related links wrap without horizontal scroll and meet 44 px touch targets", async ({
    page,
  }) => {
    const { reader, first, add, project } = await setup();
    const long = await add(
      `Related ${"WithoutAnyBreak".repeat(6)}`,
      project.id,
    );
    await installApiSession(page, reader.api);
    await page.goto(taskPath(first));
    await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
      first.title,
    );

    await actions(page).tap();
    await page.getByRole("menuitem", { name: command }).tap();
    await picker(page).fill(long.identifier);
    await page.getByRole("option", { name: long.identifier }).tap();

    const link = relatedList(page).getByRole("link", { name: long.identifier });
    const remove = relatedList(page).getByRole("button", {
      name: `Remove ${long.identifier}`,
    });
    await expect(link).toBeVisible();
    await expect(remove).toBeInViewport({ ratio: 1 });
    await expectNoHorizontalScroll(page);

    const [linkBox, removeBox] = await boxesOf(link, remove);
    expect(linkBox.height).toBeGreaterThanOrEqual(44);
    expect(removeBox.width).toBeGreaterThanOrEqual(44);
    expect(removeBox.height).toBeGreaterThanOrEqual(44);

    const axe = await new AxeBuilder({ page })
      .withRules(["target-size"])
      .analyze();
    expect(axe.violations).toEqual([]);

    await remove.tap();
    await expect(relatedList(page)).toHaveCount(0);
  });
});
