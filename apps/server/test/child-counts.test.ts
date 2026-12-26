import { EventsPage, Task, TaskArchiveState } from "@resolay/schema";
import { beforeAll, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  eventsAfter,
  eventsOfType,
  lastSeq,
  listTasks,
  newTask,
  noChildren,
  patchTask,
  person,
  postTask,
  projectWithStatuses,
  readTask,
  type TestProject,
  taskAction,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let owner: Credentials;
let work: TestProject;
let side: TestProject;
let open: TestProject;
let both: { credentials: Credentials; id: string };
let one: { credentials: Credentials; id: string };
let agent: { credentials: Credentials; id: string };

beforeAll(async () => {
  workspace = await setUpWorkspace();
  owner = workspace.admin;
  work = await projectWithStatuses(workspace, owner, "WORK");
  side = await projectWithStatuses(workspace, owner, "SIDE");
  open = await projectWithStatuses(workspace, owner, "OPEN");
  for (const { key } of [work, open]) {
    expect(
      (await changeVisibility(workspace, owner, key, "public")).status,
    ).toBe(200);
  }
  both = await person(workspace, "both");
  one = await person(workspace, "one");
  const helper = await addAgent(workspace, "helper");
  agent = { id: helper.id, credentials: await agentToken(workspace, helper) };
  for (const { id } of [both, one, agent])
    await setMember(workspace, work.key, id);
  await setMember(workspace, side.key, both.id);
});

async function family() {
  const child = (team: TestProject, statusId?: string) =>
    newTask(workspace, owner, {
      projectId: team.id,
      title: `Child in ${team.key}`,
      parentId: parent.id,
      ...(statusId && { statusId }),
    });
  const parent = await newTask(workspace, owner, {
    projectId: work.id,
    title: "Parent",
  });
  const inWork = await child(work);
  const inSide = await child(side, side.statuses.started);
  const inOpen = await child(open, open.statuses.canceled);
  expect(
    (await taskAction(workspace, owner, inOpen.id, "archive")).status,
  ).toBe(200);
  return { parent, inWork, inSide, inOpen };
}

const inWorkOnly = { ...noChildren, backlog: 1 };
const inPublicTeams = { ...inWorkOnly, canceled: 1 };
const inJoinedTeams = { ...inWorkOnly, started: 1 };
const everywhere = { ...inPublicTeams, started: 1 };

async function countsOverMcp(as: Credentials, ref: string) {
  const answer = await postMcp(
    workspace.app,
    "/mcp",
    as,
    toolCall("get_task", { id: ref }),
  );
  const { result } = (await answer.json()) as {
    result: { structuredContent: unknown };
  };
  return Task.parse(result.structuredContent).childCounts;
}

test("a task and its list rows count the direct sub-tasks that each reader can read", async () => {
  const { parent } = await family();
  const visitor = await person(workspace, "visitor");
  const admin = await addUser(
    workspace,
    "chief",
    "admin",
    "chief@example.test",
    false,
  );
  const key = await personalToken(workspace, both.credentials, ["read"]);
  const readers = {
    "member of both": [both.credentials, everywhere],
    "member of one": [one.credentials, inPublicTeams],
    visitor: [visitor.credentials, inPublicTeams],
    agent: [agent.credentials, inWorkOnly],
    "scoped key": [key, inJoinedTeams],
    owner: [owner, everywhere],
    "admin who has not joined": [admin.credentials, inPublicTeams],
  } as const;
  for (const [reader, [as, expected]] of Object.entries(readers)) {
    const answers = [
      await readTask(workspace, as, parent.id),
      await readTask(workspace, as, `${parent.id}?include=graph`),
      ...(await Promise.all(
        ["", "&rowContext=true"].map(async (context) => {
          const { data } = await listTasks(
            workspace,
            as,
            `limit=200${context}`,
          );
          return data.find(({ id }) => id === parent.id);
        }),
      )),
    ];
    expect(
      answers.map((answer) => answer?.childCounts),
      reader,
    ).toEqual(answers.map(() => expected));
  }
  expect(await countsOverMcp(agent.credentials, parent.id)).toEqual(inWorkOnly);
  expect(await countsOverMcp(key, parent.id)).toEqual(inJoinedTeams);
});

test("the answer of each write counts the sub-tasks that the writer can read, also when it is replayed", async () => {
  const { parent, inWork } = await family();
  const as = one.credentials;
  const path = `/api/v1/tasks/${parent.id}/archive-state`;
  const key = { "idempotency-key": "child-counts" };
  const rename = () =>
    patchTask(workspace, as, parent.id, { title: "Renamed" }, key);
  expect(written(await rename()).task.childCounts).toEqual(inPublicTeams);
  for (const action of ["archive", "restore"] as const) {
    const sent = await taskAction(workspace, as, parent.id, action);
    expect(Task.parse(sent.body).childCounts, action).toEqual(inPublicTeams);
  }
  const { version } = await readTask(workspace, as, parent.id);
  const set = await send(workspace.app, "POST", path, {
    as,
    body: { archived: false },
    headers: { "idempotency-key": "archive-state", "if-match": `"${version}"` },
  });
  expect(TaskArchiveState.parse(set.body).task.childCounts).toEqual(
    inPublicTeams,
  );
  const created = written(
    await postTask(workspace, as, { projectId: work.id, title: "New" }),
    201,
  );
  expect(created.task.childCounts).toEqual(noChildren);

  written(await patchTask(workspace, owner, inWork.id, { projectId: side.id }));
  expect(written(await rename()).task.childCounts).toEqual({
    ...noChildren,
    canceled: 1,
  });
});

test("a sub-task that moves to another Team counts for the readers of its new Team", async () => {
  const { parent, inWork, inSide } = await family();
  const counts = async ({ credentials }: { credentials: Credentials }) =>
    (await readTask(workspace, credentials, parent.id)).childCounts;
  written(await patchTask(workspace, owner, inSide.id, { projectId: work.id }));
  expect(await counts(one)).toEqual(everywhere);
  expect(await counts(agent)).toEqual(inJoinedTeams);
  written(await patchTask(workspace, owner, inWork.id, { projectId: side.id }));
  expect(await counts(both)).toEqual(everywhere);
  expect(await counts(agent)).toEqual({ ...noChildren, started: 1 });
});

test("an event counts the sub-tasks in its own Team, the same for every reader", async () => {
  const { parent, inWork, inSide } = await family();
  const from = await lastSeq(workspace);
  written(
    await patchTask(workspace, owner, parent.id, { delegateId: agent.id }),
  );
  for (const as of [owner, one.credentials, agent.credentials]) {
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${from}&types=task.*`,
      { as },
    );
    const events = EventsPage.parse(sent.body).data;
    const [updated] = eventsOfType(events, "task.updated");
    const [delegated] = eventsOfType(events, "task.delegated");
    expect(updated?.data.object.childCounts).toEqual(inWorkOnly);
    expect(delegated?.data.object.childCounts).toEqual(inWorkOnly);
    expect(delegated?.data.context?.task.childCounts).toEqual(inWorkOnly);
  }
  const close = (id: string, statusId: string) =>
    patchTask(workspace, owner, id, { statusId });
  const resolvedCounts = async () =>
    eventsOfType(
      await eventsAfter(workspace, from, "task.children_resolved"),
      "task.children_resolved",
    ).map(({ data }) => data.object.childCounts);
  written(await close(inWork.id, work.statuses.done));
  expect(await resolvedCounts()).toEqual([]);
  written(await close(inSide.id, side.statuses.done));
  expect(await resolvedCounts()).toEqual([{ ...noChildren, completed: 1 }]);
});

test("the events of a task that moves with its sub-tasks count them in the new Team", async () => {
  const parent = await newTask(workspace, owner, {
    projectId: work.id,
    title: "Moves",
  });
  const child = await newTask(workspace, owner, {
    projectId: work.id,
    title: "Moves along",
    parentId: parent.id,
  });
  await newTask(workspace, owner, {
    projectId: work.id,
    title: "Moves along below",
    parentId: child.id,
  });
  const from = await lastSeq(workspace);
  written(await patchTask(workspace, owner, parent.id, { projectId: side.id }));
  const moved = eventsOfType(
    await eventsAfter(workspace, from, "task.updated"),
    "task.updated",
  );
  expect(moved.map(({ data }) => data.object.childCounts)).toEqual([
    inWorkOnly,
    inWorkOnly,
    noChildren,
  ]);
});

test("the event of a task that moves without its sub-tasks counts those in the new Team", async () => {
  const { parent } = await family();
  const from = await lastSeq(workspace);
  written(await patchTask(workspace, owner, parent.id, { projectId: side.id }));
  const moved = eventsOfType(
    await eventsAfter(workspace, from, "task.updated"),
    "task.updated",
  );
  expect(moved.map(({ data }) => data.object.childCounts)).toEqual([
    { ...noChildren, started: 1 },
  ]);
});
