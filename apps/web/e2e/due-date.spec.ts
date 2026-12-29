import {
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { changeCheckAnswered, returnToWindow } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { installApiSession, openSignedIn } from "./sign-in.ts";
import { expect, fetchFromItsOwnAddress, type Page, test } from "./test.ts";

test.use({ timezoneId: "Asia/Tokyo", locale: "en-US" });

async function team() {
  const { api } = await workspace();
  const key = `D${uniqueSuffix().toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Dates ${key}` },
  });
  const reader = await newReader(api, project);
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key },
  });
  const newTask = async (
    title: string,
    dueOn: string | null,
    status?: string,
  ) => {
    const statusId = statuses.find((each) => each.name === status)?.id;
    const { task } = await api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        dueOn,
        assigneeId: reader.user.id,
        ...(statusId === undefined ? {} : { statusId }),
      },
    });
    return task;
  };
  const stored = async (id: string) =>
    (await api.request(getTaskRoute, { params: { ref: id }, query: {} })).dueOn;
  const update = (id: string, body: { dueOn: string | null }) =>
    api.request(updateTaskRoute, { params: { ref: id }, body });
  return { api, project, reader, newTask, stored, update };
}

async function open(page: Page, path: string) {
  await page.clock.setFixedTime(new Date("2026-12-25T20:00:00Z"));
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
}

function patchesOf(page: Page): unknown[] {
  const bodies: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") bodies.push(request.postDataJSON());
  });
  return bodies;
}

const dueButton = (page: Page) =>
  page.getByRole("button", { name: /^Due date: / });

const dueInput = (page: Page) => page.getByLabel("Due date", { exact: true });

test("the due date is set, changed and cleared by keyboard, and nothing is saved until it is confirmed", async ({
  page,
  context,
}) => {
  const { api, reader, newTask, stored } = await team();
  const task = await newTask("Prune the pear tree", null);
  await installApiSession(page, reader.api);
  const ready = changeCheckAnswered(page);
  await open(page, `/tasks/${task.identifier}`);
  await ready;
  const patches = patchesOf(page);
  await expect(dueButton(page)).toHaveText("No due date");

  const refreshedTitle = "Prune the young pear tree";
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await context.route(
    (url) =>
      url.pathname === `/api/v1/tasks/${task.identifier}` &&
      url.searchParams.has("include"),
    async (route) => {
      const answer = await fetchFromItsOwnAddress(route, context);
      if (answer.ok() && (await answer.json()).title === refreshedTitle) {
        held.resolve();
        await release.promise;
      }
      await route.fulfill({ response: answer });
    },
  );
  try {
    await api.request(updateTaskRoute, {
      params: { ref: task.id },
      body: { title: refreshedTitle },
    });
    await returnToWindow(page);
    await held.promise;
    await dueButton(page).press("Enter");
    await expect(dueInput(page)).toBeFocused();
    await page.keyboard.type("0");
  } finally {
    release.resolve();
  }
  await expect(page.getByRole("textbox", { name: "Task title" })).toHaveValue(
    refreshedTitle,
  );
  await page.keyboard.type("115202");
  await expect(dueInput(page)).toHaveValue("0202-01-15");
  expect(patches).toEqual([]);
  await page.keyboard.type("7");
  await expect(dueInput(page)).toHaveValue("2027-01-15");
  expect(patches).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(dueButton(page)).toHaveText("Jan 15, 2027");
  await expect(dueButton(page)).toBeFocused();
  expect(patches).toEqual([{ dueOn: "2027-01-15" }]);

  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill("due date");
  await expect(
    menu.getByRole("option", { selected: true }),
  ).toHaveAccessibleName("Change due date…");
  await page.keyboard.press("Enter");
  await expect(dueInput(page)).toBeFocused();
  await page.keyboard.type("12312026");
  await page.keyboard.press("Escape");
  await expect(dueButton(page)).toHaveText("Jan 15, 2027");
  await expect(dueButton(page)).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(dueInput(page)).toBeFocused();
  await page.keyboard.type("12312026");
  await page.getByRole("heading", { name: "Activity" }).click();
  await expect(dueButton(page)).toHaveText("Dec 31");
  await expect.poll(() => stored(task.id)).toBe("2026-12-31");

  await page.getByRole("button", { name: "Clear due date" }).press("Enter");
  await expect(dueButton(page)).toHaveText("No due date");
  await expect(dueButton(page)).toBeFocused();
  await expect.poll(() => stored(task.id)).toBeNull();
  expect(patches).toEqual([
    { dueOn: "2027-01-15" },
    { dueOn: "2026-12-31" },
    { dueOn: null },
  ]);
});

test("a typed date is saved when a status or priority menu is opened", async ({
  page,
}) => {
  const { reader, newTask, stored } = await team();
  const task = await newTask("Turn the compost", null);
  await installApiSession(page, reader.api);
  await open(page, `/tasks/${task.identifier}`);

  for (const [menu, typed, day] of [
    [/^Status: /, "01152027", "2027-01-15"],
    [/^Priority: /, "02202027", "2027-02-20"],
  ] as const) {
    await dueButton(page).click();
    await expect(dueInput(page)).toBeFocused();
    await page.keyboard.type(typed);
    await page.getByRole("button", { name: menu }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await expect.poll(() => stored(task.id)).toBe(day);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a partly typed due date creates no task until it is completed", async ({
  page,
}) => {
  const { project, reader, newTask } = await team();
  await newTask("Sweep the path", null);
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  const dialog = page.getByRole("dialog", { name: "New task" });
  const date = dialog.getByLabel("Due date");
  const posts: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === createTaskRoute.path
    ) {
      posts.push(request.postDataJSON());
    }
  });

  await page.keyboard.press("c");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Paint the bench");
  await date.focus();
  await page.keyboard.type("0301");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "The due date is not complete.",
  );
  await expect(date).toBeFocused();
  expect(posts).toEqual([]);

  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.type("2027");
  await expect(date).toHaveValue("2027-03-01");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create task" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(dueButton(page)).toHaveText("Mar 1, 2027");
});

test("a refused due date keeps the saved one and says why", async ({
  page,
}) => {
  const { reader, newTask } = await team();
  const task = await newTask("Mow the meadow", "2027-02-01");
  await installApiSession(page, reader.api);
  await open(page, `/tasks/${task.identifier}`);
  await page.route(`**/api/v1/tasks/${task.identifier}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          json: {
            type: "urn:resolay:problem:forbidden",
            title: "Not allowed here",
            status: 403,
          },
        })
      : route.fallback(),
  );

  await dueButton(page).click();
  await dueInput(page).fill("2027-03-01");
  await dueInput(page).press("Enter");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(dueButton(page)).toHaveText("Feb 1, 2027");
});

test.describe("at 390 pixels by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the due date is set, changed and cleared", async ({ page }) => {
    const { reader, newTask, stored } = await team();
    const task = await newTask("Stack the firewood", null);
    await installApiSession(page, reader.api);
    await open(page, `/tasks/${task.identifier}`);
    await page.getByRole("button", { name: "Properties" }).tap();

    for (const [day, shown] of [
      ["2026-12-28", "Dec 28"],
      ["2027-01-04", "Jan 4, 2027"],
    ] as const) {
      await dueButton(page).tap();
      await dueInput(page).fill(day);
      await page.getByRole("heading", { name: "Activity" }).tap();
      await expect(dueButton(page)).toHaveText(shown);
      await expect.poll(() => stored(task.id)).toBe(day);
    }
    await expectNoHorizontalScroll(page);
    await page.getByRole("button", { name: "Clear due date" }).tap();
    await expect(dueButton(page)).toHaveText("No due date");
    await expect.poll(() => stored(task.id)).toBeNull();
  });
});

test.describe("the collapsed properties at 390 pixels", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  const toggle = (page: Page) =>
    page.getByRole("button", { name: /^Properties/ });

  test("show the due date as rows do, and only where there is one", async ({
    page,
  }) => {
    const { reader, newTask } = await team();
    const expected = [
      [await newTask("Overdue", "2026-12-25", "Todo"), "overdue Dec 25"],
      [await newTask("Soon", "2026-12-28", "Todo"), "due soon Dec 28"],
      [await newTask("Later", "2027-01-15", "Todo"), "due Jan 15, 2027"],
      [await newTask("Done", "2026-12-01", "Done"), "due Dec 1"],
    ] as const;
    const undated = await newTask("Undated", null, "Todo");
    await openSignedIn(page, reader.api);

    for (const [task, words] of expected) {
      await open(page, `/tasks/${task.identifier}`);
      await expect(toggle(page).locator("time").locator("xpath=..")).toHaveText(
        words,
      );
      await expect(toggle(page)).toHaveAccessibleName(
        new RegExp(`^Properties ?${words}$`),
      );
      await expectNoHorizontalScroll(page);
    }
    await open(page, `/tasks/${undated.identifier}`);
    await expect(toggle(page)).toHaveAccessibleName("Properties");
    await expect(toggle(page).locator("time")).toHaveCount(0);
  });

  test("follow a changed date by keyboard and leave it to the open section", async ({
    page,
  }) => {
    const { reader, newTask, update } = await team();
    const task = await newTask("Tie the vines", null, "Todo");
    await installApiSession(page, reader.api);
    await open(page, `/tasks/${task.identifier}`);
    const shown = toggle(page).locator("time");
    const followed = { timeout: 15_000 };
    await expect(shown).toHaveCount(0);

    await update(task.id, { dueOn: "2026-12-28" });
    await expect(shown.locator("xpath=..")).toHaveText(
      "due soon Dec 28",
      followed,
    );
    await update(task.id, { dueOn: "2026-12-20" });
    await expect(shown.locator("xpath=..")).toHaveText(
      "overdue Dec 20",
      followed,
    );

    await toggle(page).press("Enter");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await expect(shown).toHaveCount(0);
    await expect(dueButton(page)).toHaveText("Dec 20");
    await toggle(page).press("Enter");
    await expect(shown.locator("xpath=..")).toHaveText("overdue Dec 20");

    await update(task.id, { dueOn: null });
    await expect(shown).toHaveCount(0, followed);
  });
});

test("list, board and My tasks show the date only where there is one, and mark overdue and soon but not finished tasks", async ({
  page,
}) => {
  const { project, reader, newTask } = await team();
  const expected = [
    [await newTask("Overdue", "2026-12-25", "Todo"), "overdue Dec 25"],
    [await newTask("Today", "2026-12-26", "Todo"), "due soon Dec 26"],
    [await newTask("Week", "2027-01-02", "Todo"), "due soon Jan 2, 2027"],
    [await newTask("Later", "2027-01-03", "Todo"), "due Jan 3, 2027"],
    [await newTask("Done", "2026-12-01", "Done"), "due Dec 1"],
    [await newTask("Canceled", "2026-12-01", "Canceled"), "due Dec 1"],
  ] as const;
  const undated = await newTask("Undated", null, "Todo");
  await openSignedIn(page, reader.api);
  const row = (identifier: string) =>
    page
      .getByRole("main")
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: identifier }) });
  const shows = async (rows: typeof expected | (typeof expected)[number][]) => {
    for (const [task, words] of rows) {
      const time = row(task.identifier).locator("time");
      await expect(time.locator("xpath=..")).toHaveText(words);
      await expect(
        row(task.identifier).getByRole("link"),
      ).toHaveAccessibleDescription(new RegExp(words));
    }
    await expect(row(undated.identifier)).toBeVisible();
    await expect(row(undated.identifier).locator("time")).toHaveCount(0);
  };

  await open(page, `/teams/${project.key}`);
  await shows(expected);
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("menuitemradio", { name: "Board" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Board" })).toBeVisible();
  await shows(expected);
  await open(page, "/my-tasks/assigned");
  await shows(expected.slice(0, 4));
});

test("a new task takes the due date of the dialog, which its draft keeps", async ({
  page,
}) => {
  const { project, reader, newTask } = await team();
  await newTask("Sharpen the shears", null);
  await installApiSession(page, reader.api);
  await open(page, `/teams/${project.key}`);
  const dialog = page.getByRole("dialog", { name: "New task" });

  await page.keyboard.press("c");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Oil the gate");
  await dialog.getByLabel("Due date").fill("2027-03-01");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("c");
  await expect(dialog.getByLabel("Due date")).toHaveValue("2027-03-01");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(dueButton(page)).toHaveText("Mar 1, 2027");
});

test("a due date that fails validation shows the reason at its field", async ({
  page,
}) => {
  const { project, reader, newTask } = await team();
  const task = await newTask("Lime the lawn", "2027-02-01");
  await installApiSession(page, reader.api);
  await open(page, `/tasks/${task.identifier}`);
  const reason = "Enter a year from 0001 onward.";
  await page.route("**/api/v1/tasks**", (route) =>
    route.request().method() === "GET"
      ? route.fallback()
      : route.fulfill({
          status: 400,
          contentType: "application/problem+json",
          json: {
            type: "urn:resolay:problem:validation",
            title: "Validation failed",
            status: 400,
            errors: [{ in: "body", pointer: "/dueOn", detail: reason }],
          },
        }),
  );

  await dueButton(page).click();
  await dueInput(page).fill("2027-03-01");
  await dueInput(page).press("Enter");
  await expect(
    page.getByRole("region", { name: "Properties" }).getByText(reason),
  ).toBeVisible();
  await expect(dueButton(page)).toHaveText("Feb 1, 2027");

  await open(page, `/teams/${project.key}`);
  const dialog = page.getByRole("dialog", { name: "New task" });
  await page.keyboard.press("c");
  await dialog.getByRole("textbox", { name: "Title" }).fill("Rake the leaves");
  await dialog.getByLabel("Due date").fill("2027-03-01");
  await dialog.getByRole("button", { name: "Create task" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(reason);
  await expect(dialog.getByLabel("Due date")).toBeFocused();
});

test("Shift+D on a task opens the date for typing, saves on Enter and cancels on Escape", async ({
  page,
}) => {
  const { reader, newTask, stored } = await team();
  const task = await newTask("Water the seedlings", null);
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const origin = page.getByRole("button", { name: "Task actions" });
  await origin.focus();
  await page.keyboard.press("Shift+D");
  await expect(dueInput(page)).toBeFocused();
  await page.keyboard.type("12152032");
  await expect(dueInput(page)).toHaveValue("2032-12-15");
  await page.keyboard.press("Enter");
  await expect.poll(() => stored(task.id)).toBe("2032-12-15");

  await origin.focus();
  await page.keyboard.press("Shift+D");
  await expect(dueInput(page)).toBeFocused();
  await page.keyboard.type("11162033");
  await expect(dueInput(page)).toHaveValue("2033-11-16");
  await page.keyboard.press("Escape");
  await expect(origin).toBeFocused();
  await expect(dueInput(page)).toHaveCount(0);
  expect(await stored(task.id)).toBe("2032-12-15");

  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await menu.getByRole("combobox").fill("due date");
  await expect(
    menu.getByRole("option", { name: "Change due date…" }),
  ).toHaveAccessibleDescription("Shift+D");
});

for (const layout of ["list", "board"] as const) {
  test(`Shift+D edits a focused task and then the selection in a ${layout}`, async ({
    page,
  }) => {
    const { project, reader, newTask, stored } = await team();
    const first = await newTask("Trim the hedge", null);
    const second = await newTask("Sweep the steps", null);
    await openSignedIn(
      page,
      reader.api,
      `/teams/${project.key}?view=${layout}`,
    );
    const origin = page.getByRole("link", { name: first.identifier });
    await origin.focus();
    await page.keyboard.press("Shift+D");
    await expect(dueInput(page)).toBeFocused();
    await page.keyboard.type("12152032");
    await expect(dueInput(page)).toHaveValue("2032-12-15");
    await page.keyboard.press("Enter");
    await expect.poll(() => stored(first.id)).toBe("2032-12-15");
    expect(await stored(second.id)).toBeNull();

    await origin.focus();
    await page.keyboard.press("Control+a");
    await expect(page.getByText("2 selected")).toBeVisible();
    await page.keyboard.press("Shift+D");
    await expect(dueInput(page)).toBeFocused();
    await expect(dueInput(page)).toHaveAccessibleDescription("Mixed");
    await page.keyboard.type("11162033");
    await expect(dueInput(page)).toHaveValue("2033-11-16");
    await page.keyboard.press("Escape");
    await expect(origin).toBeFocused();
    await expect(page.getByText("2 selected")).toBeVisible();
    expect(await stored(first.id)).toBe("2032-12-15");
    expect(await stored(second.id)).toBeNull();

    await page.keyboard.press("Shift+D");
    await expect(dueInput(page)).toBeFocused();
    await page.keyboard.type("11162033");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => [await stored(first.id), await stored(second.id)])
      .toEqual(["2033-11-16", "2033-11-16"]);
  });
}

test("M moves to the comment draft and single-key shortcuts can be turned off", async ({
  page,
}) => {
  const { api, reader, newTask } = await team();
  const task = await newTask("Check the garden gate", null);
  await api.request(updateTaskRoute, {
    params: { ref: task.id },
    body: { description: "Check the hinges.\n\n".repeat(30) },
  });
  await openSignedIn(page, reader.api, `/tasks/${task.identifier}`);
  const origin = page.getByRole("button", { name: "Task actions" });
  const editor = page.getByRole("textbox", { name: "Comment", exact: true });
  await editor.fill("A draft to finish");
  await origin.focus();
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(editor).not.toBeInViewport();
  await page.keyboard.press("m");
  await expect(editor).toBeFocused();
  await expect(editor).toBeInViewport();
  await expect(editor).toHaveText("A draft to finish");
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+D");
  await expect(editor).toBeFocused();
  await expect(dueInput(page)).toHaveCount(0);

  await origin.focus();
  await page.keyboard.press("Control+k");
  const command = page.getByRole("dialog", { name: "Command menu" });
  await command.getByRole("combobox").fill("turn off single-key shortcuts");
  await page.keyboard.press("Enter");
  await expect(command).toHaveCount(0);
  await origin.focus();
  await page.keyboard.press("Shift+D");
  await page.keyboard.press("m");
  await expect(origin).toBeFocused();
  await expect(dueInput(page)).toHaveCount(0);
  await expect(editor).toHaveText("A draft to finishD");
});
