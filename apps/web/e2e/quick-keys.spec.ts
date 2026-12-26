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
import { expect, type Page, test } from "./test.ts";

test.use({ locale: "en-US", serviceWorkers: "block" });

const rounds = Array.from({ length: 20 }, (_, index) => index);

async function newTeam() {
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

async function slowDown(page: Page) {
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
  ["Assignee", "Labels"],
  ["Labels", "Due date"],
] as const) {
  test(`escape in the ${field} menu and tab at once lead to ${next}`, async ({
    page,
  }) => {
    const { project, reader } = await newTeam();
    await signIn(page, reader.credentials);
    await page.goto(`/teams/${project.key}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const dialog = await openComposer(page);
    const chip = dialog.getByRole("button", { name: new RegExp(`^${field}`) });
    const following =
      next === "Due date"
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
    const { api, project, labels, reader, colleague } = await newTeam();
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
  const { project, reader } = await newTeam();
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
  test.slow();
  const { api, project, labels, reader } = await newTeam();
  await signIn(page, reader.credentials);
  await page.goto(`/teams/${project.key}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await slowDown(page);
  for (let count = 1; count <= 15; count++) {
    const dialog = await openComposer(page);
    await page.keyboard.type(`Pack box ${count}`);
    await atOnce(page, Array(5).fill("Tab"));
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
  test.slow();
  const { api, project, labels, reader } = await newTeam();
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
