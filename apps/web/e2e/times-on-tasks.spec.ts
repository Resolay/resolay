import { randomBytes } from "node:crypto";
import {
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  getViewRoute,
  listStatusesRoute,
  listViewPreferencesRoute,
  type Task,
  updateTaskRoute,
} from "@resolay/schema";
import { reflowFaults } from "./acceptance/zoom.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const day = 24 * 60 * 60 * 1000;
const longName = "Alexandra Montgomery of the North Workshop";

async function seed(displayName = "Ben Reader") {
  const { api } = await workspace();
  const key = `T${randomBytes(3).toString("hex").toUpperCase()}`;
  const team = await api.request(createProjectRoute, {
    body: { key, name: `Harbor ${key}` },
  });
  const reader = await newReader(api, team, displayName);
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
  const move = (client: typeof api, { identifier }: Task, name: string) =>
    client.request(updateTaskRoute, {
      params: { ref: identifier },
      body: { statusId: status(name) },
    });
  return { api, key, team, reader, status, task, move };
}

const link = (page: Page, { identifier }: Task) =>
  page.getByRole("main").getByRole("link", { name: identifier });
const item = (page: Page, task: Task) =>
  page.getByRole("listitem").filter({
    has: page.getByRole("link", { name: task.identifier }),
  });

async function openDisplay(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Display options" }).click();
  return page.getByRole("menu", { name: "Display options" });
}

for (const width of [1280, 768, 390])
  test(`rows and cards show the time with the holder and in the status, also with long names, and the times move on without a reload at ${width} px`, async ({
    page,
  }) => {
    const { key, reader, status, task } = await seed(longName);
    const waiting = await task("Polish the brass on the harbor master's door", {
      assigneeId: reader.user.id,
      statusId: status("In Progress"),
    });
    const backlog = await task("Order new rope", {
      assigneeId: reader.user.id,
      statusId: status("Backlog"),
    });
    const nobody = await task("Sweep the quay", { statusId: status("Todo") });
    const closed = await task("Paint the bollards", {
      assigneeId: reader.user.id,
      statusId: status("Done"),
    });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
    await signIn(page, reader.credentials);
    for (const view of ["list", "board"]) {
      await page.goto(`/teams/${key}?view=${view}`);
      const words = (days: string) =>
        new RegExp(` Waits for ${longName}, ${days} In Progress for ${days}$`);
      await expect(link(page, waiting)).toHaveAccessibleDescription(
        words("[23] days"),
      );
      await expect(link(page, backlog)).toHaveAccessibleDescription(
        new RegExp(` With ${longName}, [23] days Backlog for [23] days$`),
      );
      await expect(link(page, nobody)).toHaveAccessibleDescription(
        /Unassigned Todo for [23] days$/,
      );
      await expect(link(page, closed)).toHaveAccessibleDescription(
        new RegExp(`${longName} Done for [23] days$`),
      );
      const held = item(page, waiting).getByTitle(
        /^Waits for .* since \w+ \d+, \d{4}/,
      );
      const crowded = width === 768 && view === "list";
      await expect
        .poll(async () => ((await held.boundingBox())?.width ?? 0) > 0)
        .toBe(!crowded);
      await expect(
        item(page, waiting).getByTitle(/^In Progress since /),
      ).toBeVisible();
      for (const each of [waiting, backlog, nobody, closed]) {
        const inside = await item(page, each).evaluate((row) => {
          const bounds = row.getBoundingClientRect();
          const times = [...row.querySelectorAll("[title*=' since ']")].map(
            (time) => time.getBoundingClientRect(),
          );
          const end = times.at(-1);
          const holder = row
            .querySelector("[id$=holder]")
            ?.getBoundingClientRect();
          return {
            count: times.length,
            fits: times.every(
              ({ left, right }) => left >= bounds.left && right <= bounds.right,
            ),
            apart: times.every(
              (time) =>
                !holder ||
                time.left >= holder.right ||
                time.top >= holder.bottom,
            ),
            named: (holder?.width ?? 0) > 20,
            gap: end ? bounds.right - end.right : null,
          };
        });
        const single = each === nobody || each === closed;
        expect(inside).toMatchObject({
          count: single ? 1 : 2,
          fits: true,
          apart: true,
          named: true,
        });
        expect(inside.gap).toBeLessThan(48);
      }
      await expectNoHorizontalScroll(page);
      const faults = await page.evaluate(reflowFaults);
      expect(
        faults["sideways overflow stays inside a region that scrolls"],
      ).toEqual([]);
    }
    const before = item(page, waiting).getByText("2 days", { exact: true });
    await expect(before).toHaveCount(2);
    await page.clock.fastForward(day);
    await expect(before).toHaveCount(0);
    await expect(
      item(page, waiting).getByText("3 days", { exact: true }),
    ).toHaveCount(2);
  });

test("Time in status orders a team's list and My tasks longest first, both times can be hidden, and the choices come back after a reload beside the ordering of before", async ({
  page,
}) => {
  const { key, reader, status, task, move } = await seed();
  const own = { assigneeId: reader.user.id, statusId: status("Backlog") };
  const moved = await task("Mend the net", { ...own, priority: 1 });
  const oldest = await task("Count the buoys", { ...own, priority: 4 });
  const newer = await task("Test the horn", { ...own, priority: 3 });
  await move(reader.api, oldest, "Todo");
  await move(reader.api, newer, "Todo");
  await move(reader.api, moved, "In Progress");
  await move(reader.api, moved, "Todo");
  await signIn(page, reader.credentials);
  const order = () =>
    page
      .getByRole("main")
      .locator("[data-row]")
      .evaluateAll((links) =>
        links.map((each) => each.getAttribute("href")?.split("/").at(-1)),
      );
  const ids = (tasks: Task[]) => tasks.map(({ identifier }) => identifier);
  for (const [path, viewType, project] of [
    [`/teams/${key}`, "allTasks", key],
    ["/my-tasks/assigned", "myTasks", undefined],
  ] as const) {
    await page.goto(path);
    await expect.poll(order).toEqual(ids([moved, newer, oldest]));
    const menu = await openDisplay(page);
    const inStatus = menu
      .getByRole("group", { name: "Ordering" })
      .getByRole("menuitemradio", { name: "Time in status" });
    await inStatus.click();
    await expect.poll(order).toEqual(ids([oldest, newer, moved]));
    for (const name of ["Time in status", "Time with holder"]) {
      const shown = menu.getByRole("menuitemcheckbox", { name });
      await expect(shown).toBeChecked();
      await shown.click();
    }
    await expect(
      page.getByRole("main").locator("[title*=' since ']"),
    ).toHaveCount(0);
    await expect
      .poll(async () => {
        const { data } = await reader.api.request(listViewPreferencesRoute, {
          query: { viewType, ...(project && { project }) } as never,
        });
        return data.map(({ preferences }) => preferences);
      })
      .toEqual([
        {
          viewOrdering: "priority",
          orderByTimeInStatus: true,
          fieldTimeInStatus: false,
          fieldTimeWithHolder: false,
        },
      ]);
    await page.reload();
    await expect.poll(order).toEqual(ids([oldest, newer, moved]));
    await openDisplay(page);
    await expect(inStatus).toBeChecked();
    await menu.getByRole("menuitemradio", { name: "Newest created" }).click();
    await expect.poll(order).toEqual(ids([newer, oldest, moved]));
    await page.keyboard.press("Escape");
  }
});

test("a saved view keeps Time in status and hides the times it is told to", async ({
  page,
}) => {
  const { key, team, reader, status, task, move } = await seed();
  const todo = { statusId: status("Todo") };
  const moved = await task("Mend the net", { ...todo, priority: 1 });
  const oldest = await task("Count the buoys", { ...todo, priority: 4 });
  await move(reader.api, moved, "In Progress");
  await move(reader.api, moved, "Todo");
  const view = await reader.api.request(createViewRoute, {
    body: { teamId: team.id, name: "Slow work" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${key}/views/${view.id}`);
  const links = page.getByRole("main").locator("[data-row]");
  await expect(links).toContainText([moved.title, oldest.title]);
  const menu = await openDisplay(page);
  await menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Time in status" })
    .click();
  await expect(links).toContainText([oldest.title, moved.title]);
  await menu
    .getByRole("menuitemcheckbox", { name: "Time with holder" })
    .click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(async () => {
      const params = { id: view.id };
      return (await reader.api.request(getViewRoute, { params })).display;
    })
    .toEqual({
      ...view.display,
      orderByTimeInStatus: true,
      fieldTimeWithHolder: false,
    });
  await page.reload();
  await expect(links).toContainText([oldest.title, moved.title]);
});

for (const width of [1280, 390])
  test(`the task page shows both times and the total for each status, also of a reopened task, at ${width} px`, async ({
    page,
  }) => {
    const { api, reader, status, task, move } = await seed(longName);
    const made = await task("Polish the brass", {
      assigneeId: reader.user.id,
      statusId: status("Todo"),
    });
    await move(api, made, "Done");
    await move(api, made, "Todo");
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${made.identifier}`);
    const main = page.getByRole("main");
    const inStatus = main.getByTitle(/^Todo since /);
    await expect(inStatus).toHaveText("for 2 daysTodo for 2 days");
    await expect(main.getByTitle(/^Waits for .* since /)).toHaveText(
      `for 2 daysWaits for ${longName}, 2 days`,
    );
    const section = page.getByRole("region", { name: "Time in status" });
    if (width === 390)
      await page.getByRole("button", { name: "Time in status" }).click();
    await expect(section.getByRole("listitem")).toHaveText([
      "Todo2 days",
      "Doneunder 1 min",
    ]);
    await expectNoHorizontalScroll(page);
    await move(api, made, "Done");
    await page.reload();
    await expect(main.getByTitle(/^Done since /)).toBeVisible();
    await expect(main.getByTitle(/^(Waits for|With) .* since /)).toHaveCount(0);
  });

test("an answer without the times shows the tasks and no time, also ordered by time in status", async ({
  page,
}) => {
  const { key, reader, status, task } = await seed();
  const made = await task("Mend the net", {
    assigneeId: reader.user.id,
    statusId: status("Todo"),
  });
  const without = ({ statusSince, holderSince, isWaiting, ...rest }: Task) =>
    rest;
  await page.route("**/api/v1/tasks?*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    await route.fulfill({
      response,
      json: { ...answer, data: answer.data.map(without) },
    });
  });
  await page.route(`**/api/v1/tasks/${made.identifier}?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: without(await response.json()) });
  });
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${key}`);
  const menu = await openDisplay(page);
  await menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Time in status" })
    .click();
  await page.keyboard.press("Escape");
  await expect(link(page, made)).toHaveAccessibleDescription(/ Ben Reader$/);
  const times = page.getByRole("main").getByTitle(/ since /);
  await expect(times).toHaveCount(0);
  await link(page, made).click();
  await expect(page.getByRole("heading", { name: made.title })).toBeVisible();
  await expect(times).toHaveCount(0);
});
