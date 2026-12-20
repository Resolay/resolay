import { randomBytes } from "node:crypto";
import {
  createCommentRoute,
  createTaskRoute,
  listStatusesRoute,
  type Project,
  type StatusType,
  updateTaskRoute,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

function suffix() {
  return randomBytes(3).toString("hex");
}

async function statusOfType(api: Client, project: Project, type: StatusType) {
  const { data } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  const status = data.find((candidate) => candidate.type === type);
  if (status === undefined) throw new Error(`No ${type} status`);
  return status;
}

function tabs(page: Page) {
  return page.getByRole("navigation", { name: "My tasks" });
}

function breadcrumb(page: Page) {
  return page
    .getByRole("heading", { name: "My tasks", level: 1 })
    .locator("xpath=..");
}

function rows(page: Page) {
  return page.getByRole("main").locator("[data-row]");
}

async function expectTab(page: Page, label: string, path: string) {
  await expect(page).toHaveURL(path);
  await expect(tabs(page).getByRole("link", { name: label })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(tabs(page).locator('[aria-current="page"]')).toHaveCount(1);
  await expect(breadcrumb(page)).toHaveText(`My tasks›${label}`);
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "My tasks" }),
  ).toHaveAttribute("aria-current", "page");
}

test("Assigned shows the open tasks the person holds as assignee or delegate under the Holder is me filter; removing it adds the tasks assigned to them that a delegate holds, and Back restores it", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const other = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const create = async (title: string, body: object) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: project.id, title, ...body },
      })
    ).task;
  const assigned = await create(`Mend the fence ${suffix()}`, {
    assigneeId: reader.user.id,
  });
  const delegated = await create(`Paint the shed ${suffix()}`, {
    assigneeId: other.user.id,
    delegateId: reader.user.id,
  });
  const handedOn = await create(`Oil the gate ${suffix()}`, {
    assigneeId: reader.user.id,
    delegateId: other.user.id,
  });
  const finished = await create(`Sweep the yard ${suffix()}`, {
    assigneeId: reader.user.id,
    statusId: done.id,
  });
  await signIn(page, reader.credentials);
  await expectTab(page, "Assigned", "/my-tasks/assigned");

  const chip = page.getByRole("group", { name: "Filters" });
  await expect(chip).toHaveText("Holder is me");
  const row = (identifier: string) =>
    page
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: identifier }) });
  await expect(row(assigned.identifier)).toContainText("Assignee");
  await expect(row(delegated.identifier)).toContainText("Delegate");
  await expect(row(handedOn.identifier)).toHaveCount(0);
  await expect(row(finished.identifier)).toHaveCount(0);

  await chip
    .getByRole("button", { name: "Remove filter Holder is me" })
    .click();
  await expect(page).toHaveURL("/my-tasks/assigned?holder=any");
  await expect(chip).toHaveCount(0);
  await expect(row(handedOn.identifier)).toContainText("Assignee");
  await expect(row(assigned.identifier)).toContainText("Assignee");
  await expect(row(delegated.identifier)).toContainText("Delegate");
  await expect(row(finished.identifier)).toHaveCount(0);
  await expect(
    tabs(page).getByRole("link", { name: "Assigned" }),
  ).toHaveAttribute("aria-current", "page");

  await page.goBack();
  await expect(page).toHaveURL("/my-tasks/assigned");
  await expect(chip).toHaveText("Holder is me");
  await expect(row(handedOn.identifier)).toHaveCount(0);
  await expect(row(delegated.identifier)).toBeVisible();
});

test("Created lists the tasks the person created, newest first and without groups, completed ones included", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const titles = [
    `Draft the agenda ${suffix()}`,
    `Book the room ${suffix()}`,
    `Send the invites ${suffix()}`,
  ];
  for (const title of titles) {
    await reader.api.request(createTaskRoute, {
      body: { projectId: project.id, title },
    });
  }
  const [first] = titles;
  const { task: firstTask } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: `${first} again` },
  });
  await reader.api.request(updateTaskRoute, {
    params: { ref: firstTask.identifier },
    body: { statusId: done.id },
  });
  const { task: notMine } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Clean the oven ${suffix()}` },
  });
  await signIn(page, reader.credentials);

  await tabs(page).getByRole("link", { name: "Created" }).click();
  await expectTab(page, "Created", "/my-tasks/created");
  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page)).toContainText([
    `${first} again`,
    titles[2] ?? "",
    titles[1] ?? "",
    titles[0] ?? "",
  ]);
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: notMine.identifier }),
  ).toHaveCount(0);
});

test("Subscribed lists an open task once the person subscribes on its page, grouped by status type, and drops it once they unsubscribe", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const started = await statusOfType(api, project, "started");
  const title = `Tune the piano ${suffix()}`;
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title, statusId: started.id },
  });
  await signIn(page, reader.credentials);

  await tabs(page).getByRole("link", { name: "Subscribed" }).click();
  await expectTab(page, "Subscribed", "/my-tasks/subscribed");
  await expect(
    page.getByText("No open tasks you're subscribed to"),
  ).toBeVisible();

  await page.goto(`/tasks/${task.identifier}`);
  await page.getByRole("button", { name: "Subscribe", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unsubscribe" })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "My tasks" })
    .click();
  await tabs(page).getByRole("link", { name: "Subscribed" }).click();
  const group = page.getByRole("region", { name: "In Progress", exact: true });
  await expect(
    group.getByRole("link", { name: task.identifier }),
  ).toContainText(title);

  await group.getByRole("link", { name: task.identifier }).click();
  await page.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(
    page.getByRole("button", { name: "Subscribe", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expectTab(page, "Subscribed", "/my-tasks/subscribed");
  await expect(page.getByRole("link", { name: task.identifier })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("No open tasks you're subscribed to"),
  ).toBeVisible();
});

test("Activity groups the tasks the person created, commented on or holds a changed status of under the date of their latest action, newest first, completed ones included", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  const done = await statusOfType(api, project, "completed");
  const { task: created } = await reader.api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Plan the route ${suffix()}` },
  });
  const { task: commented } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Pack the snacks ${suffix()}` },
  });
  const { task: held } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: `Fill the tank ${suffix()}`,
      assigneeId: reader.user.id,
    },
  });
  const { task: untouched } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: `Wash the car ${suffix()}` },
  });
  await reader.api.request(createCommentRoute, {
    params: { ref: commented.identifier },
    body: { body: "I'll bring apples." },
  });
  await api.request(updateTaskRoute, {
    params: { ref: held.identifier },
    body: { statusId: done.id },
  });
  await signIn(page, reader.credentials);

  await tabs(page).getByRole("link", { name: "Activity" }).click();
  await expectTab(page, "Activity", "/my-tasks/activity");
  const today = await page.evaluate<string>(
    `new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date())`,
  );
  const group = page.getByRole("region", { name: today });
  await expect(group.getByRole("heading", { name: today })).toBeVisible();
  await expect(group.getByRole("listitem")).toContainText([
    held.identifier,
    commented.identifier,
    created.identifier,
  ]);
  await expect(
    group
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: held.identifier }) }),
  ).toContainText("Assignee");
  await expect(
    page.getByRole("link", { name: untouched.identifier }),
  ).toHaveCount(0);
});

test("the tabs are links in tab order: Tab and Shift+Tab move between them, Enter opens each as the current page, and each empty tab says what it lists", async ({
  page,
}) => {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  await expectTab(page, "Assigned", "/my-tasks/assigned");
  await expect(page.getByText("No open tasks you hold")).toBeVisible();

  await tabs(page).getByRole("link", { name: "Assigned" }).focus();
  const steps = [
    ["Created", "/my-tasks/created", "No tasks you created"],
    [
      "Subscribed",
      "/my-tasks/subscribed",
      "No open tasks you're subscribed to",
    ],
    ["Activity", "/my-tasks/activity", "No activity of yours yet"],
  ] as const;
  for (const [label, path, empty] of steps) {
    await page.keyboard.press("Tab");
    await expect(tabs(page).getByRole("link", { name: label })).toBeFocused();
    await page.keyboard.press("Enter");
    await expectTab(page, label, path);
    await expect(page.getByText(empty)).toBeVisible();
    await expect(tabs(page).getByRole("link", { name: label })).toBeFocused();
  }
  for (let press = 0; press < 3; press++) {
    await page.keyboard.press("Shift+Tab");
  }
  await expect(
    tabs(page).getByRole("link", { name: "Assigned" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expectTab(page, "Assigned", "/my-tasks/assigned");

  await page
    .getByRole("button", { name: "Remove filter Holder is me" })
    .click();
  await expect(
    page.getByText("No open tasks assigned or delegated to you"),
  ).toBeVisible();
});
