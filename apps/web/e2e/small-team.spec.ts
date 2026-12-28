import {
  createProjectRoute,
  createTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { returnToWindow, signedInApi } from "./api.ts";
import { uniqueSuffix } from "./instance.ts";
import { boxesOf } from "./layout.ts";
import { joinByInvite, newReader, workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block" });

async function team(
  name: string,
  visibility: "public" | "private" = "private",
) {
  const { api } = await workspace();
  const project = await api.request(createProjectRoute, {
    body: { key: `T${uniqueSuffix().toUpperCase()}`, name, visibility },
  });
  const { data: statuses } = await api.request(listStatusesRoute, {
    params: { key: project.key },
  });
  return { api, project, statuses };
}

test("a readable sub-task shows its due date in the link at phone width", async ({
  page,
}) => {
  const { api, project } = await team("Packing");
  const { project: privateTeam } = await team("Private packing");
  const reader = await newReader(api, project);
  const { task: parent } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title: "Pack the order" },
  });
  const dueOn = "2020-01-02";
  const { task: child } = await api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      parentId: parent.id,
      title: "Wrap cups",
      dueOn,
    },
  });
  const { task: hidden } = await api.request(createTaskRoute, {
    body: {
      projectId: privateTeam.id,
      parentId: parent.id,
      title: "Private cups",
      dueOn,
    },
  });

  await page.setViewportSize({ width: 390, height: 844 });
  const response = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname.endsWith(`/tasks/${parent.identifier}`) &&
      url.searchParams.get("include")?.includes("graph") === true
    );
  });
  await openSignedIn(page, reader.api, `/tasks/${parent.identifier}`);
  const { graph } = await (await response).json();
  expect(graph.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: child.id, dueOn }),
      { id: hidden.id, hidden: true },
    ]),
  );
  const link = page.getByRole("list", { name: "Sub-tasks" }).getByRole("link", {
    name: child.identifier,
  });
  await expect(link).toHaveAccessibleName(/Wrap cups overdue Jan 2, 2020/);
  const [title, date] = await boxesOf(
    link.getByText(child.title),
    link.locator("time"),
  );
  expect(Math.abs(title.y - date.y)).toBeLessThan(5);
  expect(title.height).toBeLessThan(25);
});

test("the sender can open their current hand-off note from Peek", async ({
  page,
}) => {
  const { api, project, statuses } = await team("Questions");
  const sender = await newReader(api, project);
  const holder = await newReader(api, project);
  const { task } = await sender.api.request(createTaskRoute, {
    body: {
      projectId: project.id,
      title: "Choose a carton",
      statusId: statuses.find((s) => s.name === "Todo")?.id,
      assigneeId: sender.user.id,
    },
  });
  const question = "Do the handles need the deep carton?";
  await sender.api.request(updateTaskRoute, {
    params: { ref: task.id },
    headers: { "if-match": `"${task.version}"` },
    body: { delegateId: holder.user.id, handoffNote: question },
  });
  await openSignedIn(page, sender.api);
  await page.getByRole("link", { name: task.identifier }).focus();
  await page.keyboard.press("Space");
  await page.getByRole("link", { name: "View your hand-off" }).click();
  await expect(page.getByText(question, { exact: true })).toBeVisible();
  await expect(page.locator("[id^=comment-]:focus")).toContainText(question);
});

test.describe("touch board", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("a status chosen by touch reveals the card and a remote move leaves the board in place", async ({
    page,
  }) => {
    test.setTimeout(45000);
    const { api, project, statuses } = await team("Board");
    const teammate = await newReader(api, project);
    const todo = statuses.find((s) => s.name === "Todo");
    if (!todo) throw new Error("Expected Todo status");
    const { task } = await api.request(createTaskRoute, {
      body: { projectId: project.id, title: "Pack cups", statusId: todo.id },
    });
    await openSignedIn(page, api, `/teams/${project.key}/active?view=board`);
    const board = page.getByRole("region", { name: "Board", exact: true });
    const cardIn = (column: string) =>
      board
        .getByRole("region", { name: column, exact: true })
        .getByRole("listitem")
        .filter({ hasText: task.title });
    await cardIn("Todo").getByRole("button", { name: "Status: Todo" }).tap();
    await page.getByRole("menuitem", { name: "In Progress" }).tap();
    await expect(cardIn("In Progress")).toBeInViewport({ ratio: 0.98 });
    const offset = await board.evaluate((element) => element.scrollLeft);
    expect(offset).toBeGreaterThan(0);
    await teammate.api.request(updateTaskRoute, {
      params: { ref: task.id },
      headers: { "if-match": `"${task.version + 1}"` },
      body: { statusId: todo.id },
    });
    await returnToWindow(page);
    await expect(cardIn("Todo")).toBeAttached({ timeout: 25000 });
    expect(await board.evaluate((element) => element.scrollLeft)).toBe(offset);
  });
});

test("a joined team offers a direct path past the backlog", async ({
  page,
}) => {
  const { api, project, statuses } = await team(
    `Open studio ${uniqueSuffix()}`,
    "public",
  );
  const { project: home } = await team("Home studio");
  const reader = await newReader(api, home);
  const create = (title: string, name: string) =>
    api.request(createTaskRoute, {
      body: {
        projectId: project.id,
        title,
        statusId: statuses.find((s) => s.name === name)?.id,
      },
    });
  const { task: backlog } = await create("Plan next week", "Backlog");
  const { task: active } = await create("Pack today", "Todo");
  await openSignedIn(page, reader.api, "/teams");
  await page.getByRole("button", { name: `Join ${project.name}` }).click();
  await expect(
    page.getByRole("link", { name: `Open ${project.name}`, exact: true }),
  ).toHaveAttribute("href", `/teams/${project.key}`);
  await page
    .getByRole("link", { name: `Open active tasks for ${project.name}` })
    .click();
  await expect(page).toHaveURL(`/teams/${project.key}/active`);
  const main = page.getByRole("main");
  await expect(
    main.getByRole("link", { name: active.identifier }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: backlog.identifier }),
  ).toHaveCount(0);
});

test("a browser with no review explains the period and offers seven days", async ({
  page,
}) => {
  const { api } = await workspace();
  await openSignedIn(page, api, "/activity?group=task");
  await expect(page.getByRole("status", { name: "Changes" })).toContainText(
    "No review saved on this browser. Showing the last 24 hours.",
  );
  await page.getByRole("link", { name: "Last 7 days", exact: true }).click();
  await expect(page).toHaveURL(/period=7d/);
  await expect(page.getByRole("status", { name: "Changes" })).not.toContainText(
    "No review saved on this browser",
  );
});

test("suspension counts readable open assignments and links to their team lists", async ({
  page,
}) => {
  const { api, project, statuses } = await team("Assignments");
  const { project: other } = await team("Other assignments");
  const { project: hidden } = await team("Private assignments");
  const reader = await newReader(api, project);
  const suffix = uniqueSuffix();
  const admin = {
    email: `admin-${suffix}@example.test`,
    handle: `admin-${suffix}`,
    displayName: "Workspace admin",
    password: reader.credentials.password,
  };
  const adminUser = await joinByInvite(api, { ...admin, role: "admin" });
  for (const [team, user] of [
    [project, adminUser],
    [other, adminUser],
    [other, reader.user],
    [hidden, reader.user],
  ] as const) {
    await api.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: user.id },
      body: { role: "member" },
    });
  }
  const create = (
    title: string,
    projectId: typeof project.id,
    statusId?: (typeof statuses)[number]["id"],
  ) =>
    api.request(createTaskRoute, {
      body: { projectId, title, statusId, assigneeId: reader.user.id },
    });
  const { task: open } = await create("Pack the cups", project.id);
  const { task: closed } = await create(
    "Packed earlier",
    project.id,
    statuses.find((s) => s.name === "Done")?.id,
  );
  await create("Open in another team", other.id);
  await create("Open in a private team", hidden.id);
  await openSignedIn(page, await signedInApi(admin), "/settings/admin/members");
  await page.getByLabel("Status", { exact: true }).selectOption("active");
  const row = page.getByRole("row").filter({ hasText: reader.user.email });
  await row
    .getByRole("button", { name: `Actions for ${reader.user.displayName}` })
    .click();
  await page.getByRole("menuitem", { name: "Suspend user…" }).click();
  await page.getByRole("button", { name: "Suspend", exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByText(/2 open tasks you can read/)).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open tasks in Other assignments" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open tasks in Private assignments" }),
  ).toHaveCount(0);
  await page.getByRole("link", { name: "Open tasks in Assignments" }).click();
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: open.identifier })).toBeVisible();
  await expect(main.getByRole("link", { name: closed.identifier })).toHaveCount(
    0,
  );
});
