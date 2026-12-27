import {
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  listStatusesRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { nextChangeCheck } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll, resizeApp } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

async function seed() {
  const { api } = await workspace();
  const key = `F${uniqueSuffix().toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const reader = await newReader(api, team, "Ben Reader");
  const { data } = await api.request(listStatusesRoute, { params: { key } });
  const status = (name: string) => {
    const found = data.find((each) => each.name === name);
    if (!found) throw new Error(`No status ${name}`);
    return found.id;
  };
  const task = async (title: string, body: object = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, ...body },
      })
    ).task;
  const finish = async (
    t: Task,
    as: "Done" | "Canceled",
    client = reader.api,
  ) =>
    (
      await client.request(updateTaskRoute, {
        params: { ref: t.identifier },
        body: { statusId: status(as) },
      })
    ).task;
  return { api, key, team, reader, status, task, finish };
}

async function openDisplay(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Display options" }).click();
  return page.getByRole("menu", { name: "Display options" });
}

const identifiersOf = (scope: Locator) =>
  scope
    .locator("a[data-row]")
    .evaluateAll((links) =>
      links.map((a) => a.getAttribute("href")?.split("/").at(-1) ?? ""),
    );

const item = (page: Page, task: Task) =>
  page.getByRole("listitem").filter({
    has: page.getByRole("link", { name: task.identifier }),
  });

test("Recently finished orders team lists, boards and saved views newest first and shows the short finish time", async ({
  page,
}) => {
  const { api, key, reader, status, task, finish } = await seed();
  const shipped = await api.request(createStatusRoute, {
    params: { key },
    body: { name: "Shipped", type: "completed", color: "#26b5ce" },
  });
  const first = await task("Patch the hull", {
    statusId: status("Todo"),
    priority: 1,
  });
  const second = await task("Cancel old order", {
    statusId: status("Todo"),
    priority: 3,
  });
  const third = await task("Paint the railing", {
    statusId: status("Todo"),
    priority: 4,
  });
  const open = await task("Check the rigging", {
    statusId: status("Todo"),
    priority: 1,
  });

  const finishedFirst = await finish(first, "Done");
  const finishedSecond = await finish(second, "Canceled");
  const finishedThird = await finish(third, "Done");
  await page.clock.install();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${key}`);

  const menu = await openDisplay(page);
  await menu
    .getByRole("group", { name: "Grouping" })
    .getByRole("menuitemradio", { name: "No grouping" })
    .click();
  await menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Recently finished" })
    .click();
  await menu
    .getByRole("group", { name: "Display properties" })
    .getByRole("menuitemcheckbox", { name: "Time in status" })
    .click();
  await page.keyboard.press("Escape");

  const main = page.getByRole("main");
  const order = [third, second, first, open].map((task) => task.identifier);
  await expect.poll(() => identifiersOf(main)).toEqual(order);

  await expect(menu).toBeHidden();
  const movedFirst = (
    await reader.api.request(updateTaskRoute, {
      params: { ref: first.identifier },
      body: { statusId: shipped.id },
    })
  ).task;
  expect(movedFirst.statusSince).not.toBe(finishedFirst.completedAt);
  await nextChangeCheck(page);
  await expect(
    item(page, first).getByRole("button", { name: "Status: Shipped" }),
  ).toBeVisible();
  await expect.soft.poll(() => identifiersOf(main)).toEqual(order);

  await expect(
    item(page, third).locator(`time[datetime="${finishedThird.completedAt}"]`),
  ).toBeVisible();
  await expect(
    item(page, second).locator(`time[datetime="${finishedSecond.canceledAt}"]`),
  ).toBeVisible();
  await expect
    .soft(
      item(page, first).locator(
        `time[datetime="${finishedFirst.completedAt}"]`,
      ),
    )
    .toBeVisible();
  await expect(item(page, open).locator("time")).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  await resizeApp(page, { width: 1280, height: 844 });
  for (const selector of ["[id$=status] button", "[id$=holder]"]) {
    const [left, right] = await boxesOf(
      item(page, open).locator(selector),
      item(page, third).locator(selector),
    );
    expect
      .soft(left.x + left.width, `${selector} column`)
      .toBeCloseTo(right.x + right.width);
  }
  if (process.env.CAPTURE_DIR) {
    await page.screenshot({
      path: `${process.env.CAPTURE_DIR}/team-list-1280.png`,
      fullPage: true,
    });
  }

  for (const width of [768, 900]) {
    await resizeApp(page, { width, height: 844 });
    const time = item(page, third).locator(
      `time[datetime="${finishedThird.completedAt}"]`,
    );
    await expect(time).toBeVisible();
    expect
      .soft(
        await time.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const slot = element.parentElement?.getBoundingClientRect();
          return slot && box.left >= slot.left && box.right <= slot.right;
        }),
        `finish time fits at ${width} px`,
      )
      .toBe(true);
    await expectNoHorizontalScroll(page);
    if (width === 768 && process.env.CAPTURE_DIR) {
      await page.screenshot({
        path: `${process.env.CAPTURE_DIR}/team-list-768.png`,
        fullPage: true,
      });
    }
  }
  await resizeApp(page, { width: 1280, height: 844 });

  await page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name: "Board" })
    .click();
  const doneCol = main.getByRole("region", { name: /^Done/ });
  await expect.poll(() => identifiersOf(doneCol)).toEqual([third.identifier]);
  await expect(
    doneCol
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: third.identifier }) })
      .locator(`time[datetime="${finishedThird.completedAt}"]`),
  ).toBeVisible();

  await page
    .getByRole("group", { name: "Layout" })
    .getByRole("button", { name: "List" })
    .click();
  await page.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("menuitem", { name: "Status" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Done" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Shipped" }).click();
  await page.getByRole("menuitemcheckbox", { name: "Canceled" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Save view" }).click();
  const dialog = page.getByRole("dialog", { name: "Save view" });
  await dialog.getByLabel("Name").fill("Finished today");
  await dialog.getByRole("button", { name: "Save view" }).click();
  await expect(page).toHaveURL(new RegExp(`/teams/${key}/views/`));
  await expect
    .poll(() => identifiersOf(main))
    .toEqual([third.identifier, second.identifier, first.identifier]);
  await expect(
    item(page, third).locator(`time[datetime="${finishedThird.completedAt}"]`),
  ).toBeVisible();

  await page.reload();
  await expect
    .poll(() => identifiersOf(main))
    .toEqual([third.identifier, second.identifier, first.identifier]);
  await expect(
    item(page, third).locator(`time[datetime="${finishedThird.completedAt}"]`),
  ).toBeVisible();

  const viewMenu = await openDisplay(page);
  await viewMenu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Priority" })
    .click();
  await page.keyboard.press("Escape");
  await expect(item(page, third).locator("time")).toHaveCount(0);
});

test("Recently finished works in My tasks Created and at 390 px", async ({
  page,
}) => {
  const { team, reader, status, finish } = await seed();
  const mine = async (title: string) =>
    (
      await reader.api.request(createTaskRoute, {
        body: { projectId: team.id, title, statusId: status("Todo") },
      })
    ).task;

  const earlier = await mine("Earlier finish");
  const later = await mine("Later finish");
  const stillOpen = await mine("Still open");

  await finish(earlier, "Done");
  const finishedLater = await finish(later, "Done");

  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, reader.credentials);
  await page.goto("/my-tasks/created");

  const menu = await openDisplay(page);
  await menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Recently finished" })
    .click();
  await page.keyboard.press("Escape");

  const main = page.getByRole("main");
  await expect
    .poll(() => identifiersOf(main))
    .toEqual([later.identifier, earlier.identifier, stillOpen.identifier]);
  await expect(
    item(page, later).locator(`time[datetime="${finishedLater.completedAt}"]`),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
});
