import { randomBytes } from "node:crypto";
import {
  type CreateTask,
  createAgentRoute,
  createCommentRoute,
  createProjectRoute,
  createTaskRoute,
  getTaskRoute,
  listStatusesRoute,
  setProjectMemberRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { agentApi } from "./api.ts";
import { expectNoHorizontalScroll } from "./layout.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, test } from "./test.ts";

test.use({ serviceWorkers: "block", locale: "en-US" });

const day = 24 * 60 * 60 * 1000;

async function seed() {
  const { api } = await workspace();
  const newTeam = async () => {
    const key = `H${randomBytes(3).toString("hex").toUpperCase()}`;
    const team = await api.request(createProjectRoute, {
      body: { key, name: `Harbor ${key}` },
    });
    const { data } = await api.request(listStatusesRoute, { params: { key } });
    const status = (name: string) => {
      const found = data.find((each) => each.name === name);
      if (!found) throw new Error(`No status ${name}`);
      return found.id;
    };
    return { ...team, status };
  };
  const team = await newTeam();
  const reader = await newReader(api, team, "Ben Reader");
  const agent = await api.request(createAgentRoute, {
    body: {
      handle: `beacon-${randomBytes(3).toString("hex")}`,
      displayName: "Beacon",
    },
  });
  await api.request(setProjectMemberRoute, {
    params: { key: team.key, actorId: agent.id },
    body: { role: "member" },
  });
  const task = async (title: string, body: Partial<CreateTask> = {}) =>
    (
      await api.request(createTaskRoute, {
        body: { projectId: team.id, title, ...body },
      })
    ).task;
  const held = { assigneeId: reader.user.id, delegateId: agent.id };
  return { api, newTeam, team, reader, agent, task, held };
}

for (const width of [1280, 390])
  test(`at ${width} px the task page names the delegate, the newest progress and who has each sub-task`, async ({
    page,
  }) => {
    const { reader, agent, team, task, held } = await seed();
    const parent = await task("Repair the north pier", held);
    const parentId = parent.id;
    const survey = await task("Survey the piles", {
      parentId,
      ...held,
      statusId: team.status("In Progress"),
    });
    const order = await task("Order new planks", {
      parentId,
      assigneeId: reader.user.id,
      statusId: team.status("Todo"),
      blockedBy: [survey.id],
    });
    const paint = await task("Paint the railing", {
      parentId,
      statusId: team.status("Canceled"),
    });
    const asAgent = await agentApi(agent);
    const newest = `Stopped: the gate is locked. ${"I need the key. ".repeat(20)}`;
    for (const body of ["Reading the plan.", newest])
      await asAgent.request(createCommentRoute, {
        params: { ref: parent.identifier },
        body: { type: "agent_progress", body },
      });
    await page.setViewportSize({ width, height: 844 });
    await signIn(page, reader.credentials);
    await page.goto(`/tasks/${parent.identifier}`);

    const subtasks = page.getByRole("list", { name: "Sub-tasks" });
    await expect(
      subtasks.getByRole("link", { name: survey.identifier }),
    ).toHaveAccessibleName(
      /^In Progress \S+ Survey the piles Delegated to\s+Beacon$/,
    );
    await expect(
      subtasks.getByRole("link", { name: order.identifier }),
    ).toHaveAccessibleName(/^Todo \S+ Order new planks Blocked ?Ben Reader$/);
    await expect(
      subtasks.getByRole("link", { name: paint.identifier }),
    ).toHaveAccessibleName(/^Canceled \S+ Paint the railing Unassigned$/);
    await expect(subtasks.getByTitle("Blocked")).toHaveCount(1);

    const underTitle = page
      .getByRole("main")
      .getByTitle("Delegated to Beacon")
      .and(page.locator(":not([aria-label=Sub-tasks] *)"));
    if (width === 390) await expect(underTitle).toBeVisible();
    else await expect(underTitle).toHaveCount(0);

    const run = page.locator("summary", { hasText: "2 progress updates" });
    const line = run.getByText("Stopped: the gate is locked.");
    await expect(line).toBeVisible();
    await expect(line).toHaveCSS("text-overflow", "ellipsis");
    expect((await line.boundingBox())?.height).toBeLessThan(30);
    await expectNoHorizontalScroll(page);
    await run.click();
    await expect(line).toBeHidden();
    await expect(page.getByText("Reading the plan.")).toBeVisible();
  });

test("Ctrl+Z after Archive task on the task page restores the task, with the message of a list", async ({
  page,
}) => {
  const { reader, task } = await seed();
  const { identifier } = await task("Coil the rope");
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${identifier}`);
  await page.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Archive task" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: `Archived ${identifier}` }),
  ).toContainText("Undo");
  const archived = page.getByText("This task is archived.");
  await expect(archived).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(archived).toHaveCount(0);
  const stored = await reader.api.request(getTaskRoute, {
    params: { ref: identifier },
    query: {},
  });
  expect(stored.archivedAt).toBeNull();
});

test("Time in status has one line for the Backlog of two teams", async ({
  page,
}) => {
  const { api, newTeam, team, reader, task } = await seed();
  const other = await newTeam();
  await api.request(setProjectMemberRoute, {
    params: { key: other.key, actorId: reader.user.id },
    body: { role: "member" },
  });
  const made = await task("Order new rope", {
    statusId: team.status("Backlog"),
  });
  const { task: moved } = await api.request(updateTaskRoute, {
    params: { ref: made.identifier },
    body: { projectId: other.id },
  });
  expect(moved.statusId).toBe(other.status("Backlog"));
  await signIn(page, reader.credentials);
  await page.goto(`/tasks/${moved.identifier}`);
  await expect(
    page.getByRole("region", { name: "Time in status" }).getByRole("listitem"),
  ).toHaveText(["Backlogunder 1 min"]);
});

test("the day headings of Activity change after midnight without a reload", async ({
  page,
}) => {
  const { reader, task } = await seed();
  await task("Light the beacon");
  await page.clock.install();
  await signIn(page, reader.credentials);
  await page.goto("/activity");
  const headings = page.getByRole("main").getByRole("heading", { level: 2 });
  await expect(headings.first()).toHaveText("Today");
  await page.clock.fastForward(day);
  await expect(headings.first()).toHaveText("Yesterday");
});
