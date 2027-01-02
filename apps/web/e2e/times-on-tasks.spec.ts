import {
  createLabelRoute,
  createProjectRoute,
  createStatusRoute,
  createTaskRoute,
  createViewRoute,
  getViewRoute,
  listStatusesRoute,
  listViewPreferencesRoute,
  type Task,
  updateTaskRoute,
  updateUserRoute,
} from "@resolay/schema";
import { reflowFaults } from "./acceptance/zoom.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf, expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, type Locator, type Page, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const day = 24 * 60 * 60 * 1000;
const longName = "Alexandra Montgomery of the North Workshop";
const start = "\\w+day, \\w+ \\d+(,| at) \\d+:\\d\\d [AP]M";

async function seed(displayName = "Ben Reader") {
  const { api } = await workspace();
  const key = `T${uniqueSuffix().toUpperCase()}`;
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
    await installApiSession(page, reader.api);
    for (const view of ["list", "board"]) {
      await page.goto(`/teams/${key}?view=${view}`);
      const described = (task: Task, status: string, holder: string) =>
        expect(link(page, task)).toHaveAccessibleDescription(
          new RegExp(
            `^Priority: No priority Status: ${status} (${status} )?In this status since ${start} ${holder}$`,
          ),
        );
      await described(
        waiting,
        "In Progress",
        `Held since ${start}\\. Waits for ${longName} ${longName}`,
      );
      await described(backlog, "Backlog", `Held since ${start} ${longName}`);
      await described(nobody, "Todo", "Unassigned");
      await described(closed, "Done", longName);
      const held = item(page, waiting).getByTitle(
        new RegExp(
          `^With ${longName} since ${start}\\. Waits for ${longName}$`,
        ),
      );
      const inStatus = item(page, waiting).getByTitle(
        new RegExp(`^In Progress since ${start}$`),
      );
      const narrow = width === 768 && view === "list";
      for (const time of narrow ? [held, inStatus] : [inStatus])
        await expect
          .poll(async () => ((await time.boundingBox())?.width ?? 0) > 0)
          .toBe(!narrow);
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
                time.top >= holder.bottom ||
                time.bottom <= holder.top,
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
  await openSignedIn(page, reader.api);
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
          orderByRecentlyFinished: false,
          ...(project && { orderManually: false }),
          orderReversed: false,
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
    body: { teamId: team.id, name: "Slow work", shared: true },
  });
  await openSignedIn(page, reader.api, `/teams/${key}/views/${view.id}`);
  const links = page.getByRole("main").locator("[data-row]");
  await expect(links).toContainText([moved.title, oldest.title]);
  const menu = await openDisplay(page);
  const inStatus = menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Time in status" });
  await inStatus.click();
  await expect(links).toContainText([oldest.title, moved.title]);
  await menu.getByRole("menuitemradio", { name: "Newest created" }).click();
  await inStatus.click();
  await menu
    .getByRole("menuitemcheckbox", { name: "Time with holder" })
    .click();
  await menu.getByRole("menuitem", { name: "Save for everyone" }).click();
  await expect
    .poll(async () => {
      const params = { id: view.id };
      return (await reader.api.request(getViewRoute, { params })).display;
    })
    .toEqual({
      ...view.display,
      orderByTimeInStatus: true,
      fieldTimeWithHolder: false,
      viewOrdering: "dateCreated",
    });
  await page.reload();
  await expect(links).toContainText([oldest.title, moved.title]);
  await openDisplay(page);
  const reset = menu.getByRole("menuitem", { name: "Reset to the view" });
  await menu.getByRole("menuitemradio", { name: "Newest created" }).click();
  await expect(reset).toBeEnabled();
  await inStatus.click();
  await expect(inStatus).toBeChecked();
  await expect(reset).toBeDisabled();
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
    await page.route("**/timeline*", async (route) => {
      const response = await route.fetch();
      const { data } = await response.json();
      const [first] = data;
      first.change.createdAt = new Date(
        Date.parse(first.change.createdAt) - 3 * day,
      ).toISOString();
      await route.fulfill({ response, json: { data } });
    });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install({ time: Date.now() + 2 * day + 60_000 });
    await openSignedIn(page, reader.api, `/tasks/${made.identifier}`);
    const main = page.getByRole("main");
    const inStatus = main.getByTitle(/^Todo since /);
    await expect(inStatus).toHaveText("for 2 days");
    await expect(main.getByTitle(/^With .* since /)).toHaveText(
      `for 2 daysWaits for ${longName}`,
    );
    const section = page.getByRole("region", { name: "Time in status" });
    if (width === 390)
      await page.getByRole("button", { name: "Time in status" }).click();
    await expect(section.getByRole("listitem")).toHaveText([
      "Todo5 days",
      "Doneunder 1 min",
    ]);
    await expectNoHorizontalScroll(page);
    await move(api, made, "Done");
    await page.reload();
    await expect(main.getByTitle(/^Done since /)).toBeVisible();
    await expect(main.getByTitle(/^With .* since /)).toHaveCount(0);
  });

test("a task without its times comes after a task with them, and only the times that are known show", async ({
  page,
}) => {
  const { key, reader, status, task } = await seed();
  const own = { assigneeId: reader.user.id, statusId: status("Todo") };
  const untimed = await task("Mend the net", { ...own, priority: 1 });
  const timed = await task("Count the buoys", { ...own, priority: 4 });
  const without = (each: Task) => {
    const { statusSince, holderSince, isWaiting, ...rest } = each;
    return each.id === untimed.id ? rest : each;
  };
  await page.route("**/api/v1/tasks?*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    await route.fulfill({
      response,
      json: { ...answer, data: answer.data.map(without) },
    });
  });
  await page.route(`**/api/v1/tasks/${untimed.identifier}?*`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: without(await response.json()) });
  });
  await openSignedIn(page, reader.api, `/teams/${key}`);
  const links = page.getByRole("main").locator("[data-row]");
  await expect(links).toContainText([untimed.title, timed.title]);
  const menu = await openDisplay(page);
  await menu
    .getByRole("group", { name: "Ordering" })
    .getByRole("menuitemradio", { name: "Time in status" })
    .click();
  await page.keyboard.press("Escape");
  await expect(links).toContainText([timed.title, untimed.title]);
  await expect(link(page, untimed)).toHaveAccessibleDescription(/ Ben Reader$/);
  await expect(item(page, timed).getByTitle(/ since /)).toHaveCount(2);
  await expect(item(page, untimed).getByTitle(/ since /)).toHaveCount(0);
  await link(page, untimed).click();
  await expect(
    page.getByRole("heading", { name: untimed.title }),
  ).toBeVisible();
  await expect(page.getByRole("main").getByTitle(/ since /)).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Time in status" }).getByRole("listitem"),
  ).toHaveText(["Todounder 1 min"]);
});

test("the name of the holder, Peek, a long status and the lower line of a card keep their room beside the times", async ({
  page,
}, testInfo) => {
  const { api, key, team, reader, task } = await seed(longName);
  const label = await api.request(createLabelRoute, {
    body: { projectId: team.id, name: "Workshop", color: "#3445a6" },
  });
  const long = await api.request(createStatusRoute, {
    params: { key },
    body: {
      name: "Waiting for the harbor master to look at it again",
      type: "started",
      color: "#3445a6",
    },
  });
  const blocker = await task("Order new rope");
  const made = await task("Polish the brass on the harbor master's door", {
    assigneeId: reader.user.id,
    statusId: long.id,
    labelIds: [label.id],
    dueOn: `${new Date(Date.now() + 45 * day).getUTCFullYear() + 1}-12-31`,
    blockedBy: [blocker.id],
    pullRequests: [{ url: "https://github.com/example/harbor/pull/1" }],
  });
  const other = await newReader(api, team, "Morgan Vale of the Workshop");
  const left = await task("Sweep the quay", {
    assigneeId: other.user.id,
    labelIds: [label.id],
  });
  await api.request(updateUserRoute, {
    params: { id: other.user.id },
    body: { deactivated: true },
  });
  await page.clock.install({ time: Date.now() + 45 * day });
  await openSignedIn(page, reader.api);
  const nameWidths = () =>
    Promise.all(
      [made, left].map((each) =>
        item(page, each)
          .locator("[id$=holder]")
          .evaluate((holder) => holder.getBoundingClientRect().width),
      ),
    );
  for (const width of [390, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/teams/${key}?view=list`);
    await expect(item(page, left)).toContainText("(suspended)");
    await expect(
      item(page, left).getByTitle(label.name, { exact: true }).last(),
    ).toBeAttached();
    const shot = (name: string) =>
      page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`) });
    await shot("list");
    const beside = await nameWidths();
    if (width === 768) {
      const peek = item(page, made).getByRole("button", { name: /^Peek/ });
      await item(page, made).hover();
      await expect(peek).toBeVisible();
    }
    if (width === 768 || width === 1024)
      expect(
        await item(page, made).evaluate((row) => {
          const peek = [...row.querySelectorAll("button")].find((button) =>
            button.getAttribute("aria-label")?.startsWith("Peek"),
          );
          const eye = peek?.getBoundingClientRect();
          const times = [...row.querySelectorAll("[title*=' since ']")];
          return (
            eye !== undefined &&
            times.every((time) => {
              const box = time.getBoundingClientRect();
              return box.width === 0 || box.right <= eye.left;
            })
          );
        }),
      ).toBe(true);
    await page.addStyleTag({
      content: "main li [title*=' since '] { display: none !important }",
    });
    const alone = await nameWidths();
    if (width < 1024) expect(beside).toEqual(alone);
    await page.goto(`/teams/${key}?view=board`);
    await expect(item(page, made)).toBeVisible();
    await item(page, made).scrollIntoViewIfNeeded();
    await shot("board");
    expect(
      await item(page, made).evaluate((card) => {
        const { right } = card.getBoundingClientRect();
        return [...card.querySelectorAll("*")].every(
          (part) => part.getBoundingClientRect().right <= right,
        );
      }),
    ).toBe(true);
    await page.goto(`/tasks/${made.identifier}`);
    const time = page.getByRole("main").getByTitle(/^Waiting for .* since /);
    await expect(time).toBeVisible();
    await shot("task");
    const name = page
      .getByRole("button", { name: `Status: ${long.name}` })
      .getByText(long.name);
    const [text, since] = await boxesOf(name, time);
    if (!text || !since) throw new Error("Both show");
    expect(
      text.x + text.width <= since.x || text.y + text.height <= since.y,
    ).toBe(true);
    await expectNoHorizontalScroll(page);
  }
});
