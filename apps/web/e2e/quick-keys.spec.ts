import { randomBytes } from "node:crypto";
import {
  createLabelRoute,
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  listTasksRoute,
} from "@resolay/schema";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Locator,
  type Page,
  test,
} from "./test.ts";

test.use({ locale: "en-US", serviceWorkers: "block" });

const rounds = Array.from({ length: 20 }, (_, index) => index);

async function createTeam() {
  const { api } = await workspace();
  const key = `Q${randomBytes(3).toString("hex").toUpperCase()}`;
  const project = await api.request(createProjectRoute, {
    body: { key, name: `Quick ${key}` },
  });
  const labels = [];
  for (const name of ["Alpha", "QA", "Support"])
    labels.push(
      await api.request(createLabelRoute, {
        body: { name, color: "#2266cc", projectId: project.id },
      }),
    );
  const reader = await newReader(api, project, "Rita Reader");
  const colleague = await newReader(api, project, "Cora Colleague");
  return { api, project, labels, reader, colleague };
}

let shared: ReturnType<typeof createTeam> | undefined;

function sharedTeam() {
  shared ??= createTeam();
  return shared;
}

async function slowDown(page: Page) {
  test.slow();
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: 6 });
}

const atOnce = (page: Page, keys: string[]) =>
  Promise.all(keys.map((key) => page.keyboard.press(key)));

async function openComposer(page: Page) {
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New task" });
  await expect(dialog.getByRole("textbox", { name: "Title" })).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: "Create task" }),
  ).toBeEnabled();
  return dialog;
}

for (const [field, next] of [
  ["Status", "Priority"],
  ["Priority", "Assignee"],
  ["Assignee", "Delegate"],
  ["Labels", "Due date"],
] as const) {
  test(`escape in the ${field} menu and tab at once lead to ${next}`, async ({
    page,
  }) => {
    const { project, reader } = await sharedTeam();
    await signIn(page, reader.credentials);
    await page.goto(`/teams/${project.key}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dialog = await openComposer(page);
    const chip = dialog.getByRole("button", { name: new RegExp(`^${field}`) });
    const following =
      next === "Due date" || next === "Delegate"
        ? dialog.getByLabel(next)
        : dialog.getByRole("button", { name: new RegExp(`^${next}`) });
    await slowDown(page);
    for (const round of rounds) {
      await chip.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu")).toBeVisible();
      await atOnce(page, ["Escape", "Tab"]);
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(following, `round ${round}`).toBeFocused();
      await expect(dialog).toBeVisible();
    }
  });
}

for (const [field, name] of [
  ["Status", "In Progress"],
  ["Priority", "High"],
  ["Assignee", "Cora Colleague"],
  ["Labels", "QA"],
] as const) {
  test(`the ${field} menu of a task started in a filtered list opens at ${name}`, async ({
    page,
  }) => {
    const { api, project, labels, reader, colleague } = await sharedTeam();
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: project.key },
    });
    const status = statuses.find((each) => each.name === "In Progress");
    await signIn(page, reader.credentials);
    await page.goto(
      `/teams/${project.key}?assignee=${colleague.user.id}&status=${status?.id}&priority=2&label=${labels[1]?.id}`,
    );
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dialog = await openComposer(page);
    const chip = dialog.getByRole("button", { name: `${field}: ${name}` });
    await expect(chip).toBeVisible();
    await slowDown(page);
    for (const round of rounds) {
      await chip.focus();
      if (field === "Labels") {
        await page.keyboard.press("Enter");
        await expect(
          page.getByRole("menuitemcheckbox", { name }),
          `round ${round}`,
        ).toBeFocused();
        await page.keyboard.press("Escape");
      } else await atOnce(page, ["Enter", "Enter"]);
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(chip, `round ${round}`).toBeFocused();
    }
  });
}

test("an arrow that directly follows F moves in the filter menu", async ({
  page,
}) => {
  const { project, reader } = await sharedTeam();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await slowDown(page);
  for (const round of rounds) {
    await atOnce(page, ["f", "ArrowDown"]);
    await expect(
      page.getByRole("menuitem", { name: "Assignee" }),
      `round ${round}`,
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("fifteen tasks in a row by keyboard keep their labels and dates", async ({
  page,
}) => {
  const { api, project, labels, reader } = await sharedTeam();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await slowDown(page);
  for (let count = 1; count <= 15; count++) {
    const dialog = await openComposer(page);
    await page.keyboard.type(`Pack box ${count}`);
    await atOnce(page, Array(6).fill("Tab"));
    await expect(dialog.getByRole("button", { name: "Labels" })).toBeFocused();
    await atOnce(page, ["Enter", "Enter", "Escape", "Tab"]);
    await page.keyboard.type("12292026");
    await page.keyboard.press("Control+Enter");
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("main").getByText(`Pack box ${count}`, { exact: true }),
    ).toBeVisible();
  }
  const { data } = await api.request(listTasksRoute, {
    query: { project: project.key, limit: 50 },
  });
  expect(
    data.map(({ title, labelIds, dueOn }) => ({ title, labelIds, dueOn })),
  ).toEqual(
    expect.arrayContaining(
      Array.from({ length: 15 }, (_, index) => ({
        title: `Pack box ${index + 1}`,
        labelIds: [labels[0]?.id],
        dueOn: "2026-12-29",
      })),
    ),
  );
});

test("sub-tasks take labels and a due date by keyboard, and the next one starts without them", async ({
  page,
}) => {
  const { api, project, labels, reader } = await sharedTeam();
  const { task: parent } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Prepare pickup" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${parent.identifier}`);
  await page.getByRole("button", { name: "Add sub-task" }).click();
  const title = page.getByRole("textbox", { name: "Sub-task title" });
  const date = page.getByLabel("Sub-task due date");
  const chip = page
    .getByRole("region", { name: "Relations" })
    .getByRole("button", { name: /^Labels/ });
  await expect(title).toBeFocused();
  await slowDown(page);
  await page.keyboard.type("Plain");
  await page.keyboard.press("Enter");
  for (const round of rounds.slice(0, 15)) {
    await expect(title).toHaveValue("");
    await expect(title).toBeFocused();
    await expect(chip).toHaveText("Labels");
    await expect(date).toHaveValue("");
    await page.keyboard.type(`Check box ${round}`);
    await atOnce(page, ["Tab", "Enter", "Enter", "Escape", "Tab"]);
    await expect(date).toBeFocused();
    await page.keyboard.type("12292026");
    await page.keyboard.press("Enter");
  }
  await expect(
    page.getByRole("list", { name: "Sub-tasks" }).getByRole("link"),
  ).toHaveCount(16);
  const { data } = await api.request(listTasksRoute, {
    query: { parent: parent.identifier, sort: "createdAt", limit: 50 },
  });
  expect(
    data.map(({ title, labelIds, dueOn }) => ({ title, labelIds, dueOn })),
  ).toEqual([
    { title: "Plain", labelIds: [], dueOn: null },
    ...rounds.slice(0, 15).map((round) => ({
      title: `Check box ${round}`,
      labelIds: [labels[0]?.id],
      dueOn: "2026-12-29",
    })),
  ]);
  await page.keyboard.type("Half a date");
  await date.focus();
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await expect(date).toBeFocused();
  await expect(title).toHaveValue("Half a date");
});

for (const field of ["Status", "Assignee"] as const) {
  test(`two arrows and enter at once choose the third entry of the ${field} menu`, async ({
    page,
  }) => {
    const { api, project, reader } = await sharedTeam();
    const { data: statuses } = await api.request(listStatusesRoute, {
      params: { key: project.key },
    });
    const first = statuses.toSorted((a, b) => a.position - b.position)[0];
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Sort mail", statusId: first?.id },
    });
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const chip = page.getByRole("button", { name: new RegExp(`^${field}: `) });
    const menu = page.getByRole("menu");
    await chip.press("Enter");
    const names = await menu.getByRole("menuitem").allTextContents();
    await page.keyboard.press("Escape");
    await expect(chip).toBeFocused();
    await slowDown(page);
    for (const round of rounds) {
      const down = round % 2 === 0;
      const arrow = down ? "ArrowDown" : "ArrowUp";
      await page.keyboard.press("Enter");
      await expect(
        menu.getByRole("menuitem", {
          name: names[down ? 0 : 2] ?? "",
          exact: true,
        }),
      ).toBeFocused();
      await atOnce(page, [arrow, arrow, "Enter"]);
      await expect(menu).toHaveCount(0);
      await expect(chip, `round ${round}`).toHaveAccessibleName(
        `${field}: ${names[down ? 2 : 0]}`,
      );
      await expect(chip).toBeFocused();
    }
  });
}

for (const [where, first, middle, last] of [
  ["Labels menu of a task", "Alpha", "QA", "Support"],
  ["Priority submenu of the filter", "Urgent", "High", "Medium"],
] as const) {
  test(`two arrows and enter at once switch the third entry of the ${where}`, async ({
    page,
  }) => {
    const { api, project, reader } = await sharedTeam();
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Sort mail" },
    });
    await signIn(page, reader.credentials);
    const onTask = first === "Alpha";
    await page.goto(
      onTask ? `/tasks/${task.identifier}` : `/teams/${project.key}`,
    );
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    if (onTask)
      await page.getByRole("button", { name: /^Labels: / }).press("Enter");
    else {
      await page.keyboard.press("f");
      await page
        .getByRole("menuitem", { name: "Priority" })
        .press("ArrowRight");
    }
    const entry = (name: string) =>
      page.getByRole("menuitemcheckbox", { name, exact: true });
    await expect(entry(first)).toBeFocused();
    await slowDown(page);
    for (const round of rounds) {
      const down = round % 2 === 0;
      const arrow = down ? "ArrowDown" : "ArrowUp";
      const target = entry(down ? last : first);
      await atOnce(page, [arrow, arrow, "Enter"]);
      await expect(target, `round ${round}`).toBeFocused();
      await expect(target, `round ${round}`).toBeChecked({
        checked: round % 4 < 2,
      });
      await expect(entry(middle)).not.toBeChecked();
    }
    const end = page.getByRole("menuitemcheckbox").last();
    await expect(entry(first)).toBeFocused();
    await atOnce(page, ["End", "Enter"]);
    await expect(end).toBeFocused();
    await expect(end).toBeChecked();
    await expect(entry(first)).not.toBeChecked();
    await atOnce(page, ["Home", "Enter"]);
    await expect(entry(first)).toBeFocused();
    await expect(entry(first)).toBeChecked();
    await expect(end).toBeChecked();
  });
}

test("arrows and enter at once choose a person below the filter field", async ({
  page,
}) => {
  const { api, project, reader } = await sharedTeam();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Sort mail" },
  });
  await page.route(
    `**/api/v1/projects/${project.key}/members?*`,
    async (route) => {
      const answer = await fetchFromItsOwnAddress(route, page.context());
      const { data, nextCursor } = await answer.json();
      const more = Array.from({ length: 55 }, (_, index) => ({
        ...data[0],
        actor: {
          ...data[0].actor,
          id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          handle: `person-${index + 1}`,
          displayName: `Zoe ${index + 1}`,
        },
      }));
      await route.fulfill({ json: { data: [...data, ...more], nextCursor } });
    },
  );
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const chip = page.getByRole("button", { name: /^Assignee: / });
  const menu = page.getByRole("menu");
  const field = menu.getByRole("searchbox", { name: "Filter people" });
  await chip.press("Enter");
  await expect(field).toBeFocused();
  const names = await menu.getByRole("menuitem").allTextContents();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(chip).toBeFocused();
  await slowDown(page);
  for (const round of rounds) {
    const arrows = 3 + (round % 2);
    await page.keyboard.press("Enter");
    await expect(field).toBeFocused();
    await atOnce(page, [...Array(arrows).fill("ArrowDown"), "Enter"]);
    await expect(menu).toHaveCount(0);
    await expect(chip, `round ${round}`).toHaveAccessibleName(
      `Assignee: ${names[arrows - 1]}`,
    );
    await expect(chip).toBeFocused();
  }
});

test("Enter opens a saved picker while its timeline is still loading", async ({
  page,
}) => {
  const { api, project, reader } = await sharedTeam();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Sort mail" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const chip = page.getByRole("button", { name: /^Priority: / });
  await expect(chip).toBeVisible();
  const release = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const path = `/api/v1/tasks/${task.identifier}`;
  await page.route(`**${path}/timeline`, async (route) => {
    reading.resolve();
    await release.promise;
    await route.fallback();
  });
  const versions: (string | undefined)[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === path
    )
      versions.push(request.headers()["if-match"]);
  });
  const choose = (name: string) =>
    page.getByRole("menuitem", { name, exact: true }).press("Enter");
  try {
    await chip.press("Enter");
    await choose("Low");
    await reading.promise;
    await expect(chip).toHaveAccessibleName("Priority: Low");
    await expect(chip).toBeFocused();
    await page.keyboard.press("Enter");
    await choose("High");
    await expect(chip).toHaveAccessibleName("Priority: High");
    expect(versions).toEqual([`"${task.version}"`, `"${task.version + 1}"`]);
  } finally {
    release.resolve();
  }
});

for (const [field, names] of [
  ["Priority", ["Low", "No priority", "Urgent"]],
  ["Status", ["In Progress", "Done", "Todo"]],
] as const) {
  test(`a typed name and enter at once choose that entry of the ${field} menu`, async ({
    page,
  }) => {
    const { api, project, reader } = await sharedTeam();
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Sort mail" },
    });
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${task.identifier}`);
    const chip = page.getByRole("button", { name: new RegExp(`^${field}: `) });
    const menu = page.getByRole("menu");
    await chip.focus();
    await slowDown(page);
    for (const round of rounds) {
      const name = names[round % 3] ?? "";
      await page.keyboard.press("Enter");
      await expect(menu.locator(":focus")).toHaveCount(1);
      await atOnce(page, [...name, "Enter"]);
      await expect(menu).toHaveCount(0);
      await expect(chip, `round ${round}`).toHaveAccessibleName(
        `${field}: ${name}`,
      );
      await expect(chip).toBeFocused();
    }
  });
}

async function clickBeside(page: Page, chip: Locator, field: Locator) {
  const box = await field.boundingBox();
  if (!box) throw new Error("The field has no box");
  await chip.press("Enter");
  await expect(
    page.locator('[role^="menuitem"]:focus, [role="menu"]:focus'),
  ).toHaveCount(1);
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(chip).toBeFocused();
}

test("a click outside a menu of New task gives the focus back to its button", async ({
  page,
}) => {
  const { project, reader } = await sharedTeam();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const dialog = await openComposer(page);
  await clickBeside(
    page,
    dialog.getByRole("button", { name: /^Priority/ }),
    dialog.getByRole("textbox", { name: "Title" }),
  );
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: /^Assignee/ })).toBeFocused();
});

test("a click outside the labels menu of a sub-task gives the focus back to its button", async ({
  page,
}) => {
  const { api, project, reader } = await sharedTeam();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Sort mail" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Add sub-task" }).click();
  await clickBeside(
    page,
    page
      .getByRole("region", { name: "Relations" })
      .getByRole("button", { name: /^Labels/ }),
    page.getByRole("textbox", { name: "Sub-task title" }),
  );
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Sub-task due date")).toBeFocused();
});

test("enter without a title keeps the label and the date of a sub-task, and closes empty fields", async ({
  page,
}) => {
  const { api, project, reader } = await sharedTeam();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Sort mail" },
  });
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${task.identifier}`);
  const add = page.getByRole("button", { name: "Add sub-task" });
  await add.click();
  const title = page.getByRole("textbox", { name: "Sub-task title" });
  const date = page.getByLabel("Sub-task due date");
  const chip = page
    .getByRole("region", { name: "Relations" })
    .getByRole("button", { name: /^Labels/ });
  await expect(title).toBeFocused();
  await date.fill("2026-12-29");
  await date.press("Enter");
  await expect(title).toBeFocused();
  await expect(date).toHaveValue("2026-12-29");
  await date.fill("");
  await chip.press("Enter");
  await page.getByRole("menuitemcheckbox", { name: "QA" }).press("Enter");
  await page.keyboard.press("Escape");
  await expect(chip).toBeFocused();
  await date.press("Enter");
  await expect(title).toBeFocused();
  await expect(chip).toHaveText("QA");
  await chip.press("Enter");
  await page.getByRole("menuitemcheckbox", { name: "QA" }).press("Enter");
  await page.keyboard.press("Escape");
  await expect(chip).toHaveText("Labels");
  await date.focus();
  await page.keyboard.type("12");
  await page.keyboard.press("Enter");
  await expect(date).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(title).toHaveCount(0);
  await add.click();
  await title.press("Enter");
  await expect(title).toHaveCount(0);
  await expect(add).toBeFocused();
});
