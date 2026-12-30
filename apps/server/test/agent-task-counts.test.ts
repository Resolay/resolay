import { TaskListPage } from "@resolay/schema";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  projectStatuses,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function setUpCounts() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const lead = await person(workspace, "lead");
  const visitor = await person(workspace, "visitor");
  const publicTeam = await createProject(workspace, lead.credentials, "SURVEY");
  const privateTeam = await createProject(workspace, lead.credentials, "LAB");
  expect(
    (
      await changeVisibility(
        workspace,
        lead.credentials,
        publicTeam.key,
        "public",
      )
    ).status,
  ).toBe(200);
  const coordinator = await addAgent(workspace, "coordinator");
  const worker = await addAgent(workspace, "drafting");
  const former = await addAgent(workspace, "former");
  const agents = [coordinator, worker, former];
  for (const agent of agents) {
    await setMember(
      workspace,
      publicTeam.key,
      agent.id,
      "member",
      lead.credentials,
    );
  }
  await setMember(
    workspace,
    privateTeam.key,
    worker.id,
    "member",
    lead.credentials,
  );
  const agent = await agentToken(workspace, coordinator, ["read"]);
  const counts = async (as: Credentials) => {
    const response = await send(app, "GET", "/api/v1/agent-task-counts", {
      as,
    });
    expect(response.status).toBe(200);
    return response.body;
  };
  const give = (title: string, fields: Record<string, unknown> = {}) =>
    newTask(workspace, lead.credentials, {
      projectId: publicTeam.id,
      title,
      assigneeId: coordinator.id,
      delegateId: worker.id,
      ...fields,
    });
  const blocker = await give("Verify the sample", {
    projectId: privateTeam.id,
    assigneeId: lead.id,
  });
  const waiting = await give("Label the sample", { blockedBy: [blocker.id] });
  const movable = await give("Map the shoreline");
  await give("Deliver the maps", { assigneeId: former.id, delegateId: null });
  await give("Reserve a truck", { delegateId: lead.id });
  expect(
    (
      await send(app, "PATCH", `/api/v1/agents/${former.id}`, {
        as: admin,
        body: { deactivated: true },
      })
    ).status,
  ).toBe(200);
  return {
    workspace,
    lead,
    visitor,
    publicTeam,
    agents,
    agent,
    counts,
    give,
    waiting,
    movable,
  };
}

test("agent counts match visible open held work for each credential", async () => {
  const { workspace, lead, visitor, publicTeam, agents, agent, counts, give } =
    await setUpCounts();
  const { app, admin } = workspace;
  const key = await personalToken(workspace, visitor.credentials, ["read"]);
  const statuses = await projectStatuses(workspace, publicTeam.key);
  for (const type of ["completed", "canceled"] as const) {
    const status = statuses.find((status) => status.type === type);
    if (!status) throw new Error(`${publicTeam.key} has no ${type} status`);
    await give("File the survey", { statusId: status.id });
  }
  const archived = await give("Prepare the old map");
  expect(
    (await taskAction(workspace, lead.credentials, archived.id, "archive"))
      .status,
  ).toBe(200);
  const visible = { open: 3, blocked: 1 };
  const [fromVisitor, fromAgent, fromKey, fromAdmin] = await Promise.all([
    counts(visitor.credentials),
    counts(agent),
    counts(key),
    counts(admin),
  ]);
  expect(fromVisitor).toEqual(visible);
  expect(fromAgent).toEqual(visible);
  expect(fromKey).toEqual({ open: 0, blocked: 0 });
  expect(fromAdmin).toEqual(visible);
  const listed = (
    await Promise.all(
      agents.map(async ({ id }) => {
        const list = await send(
          app,
          "GET",
          `/api/v1/tasks?holder=${id}&open=true`,
          {
            as: visitor.credentials,
          },
        );
        expect(list.status).toBe(200);
        return TaskListPage.parse(list.body).data;
      }),
    )
  ).flat();
  expect({
    open: listed.length,
    blocked: listed.filter((task) => task.isBlocked).length,
  }).toEqual(visible);
});

test("agent counts match visible open held work as tasks and team access change", async () => {
  const {
    workspace,
    lead,
    visitor,
    publicTeam,
    agent,
    counts,
    waiting,
    movable,
  } = await setUpCounts();
  written(
    await patchTask(workspace, lead.credentials, movable.id, {
      delegateId: lead.id,
    }),
  );
  expect(await counts(agent)).toEqual({ open: 2, blocked: 1 });
  written(
    await patchTask(workspace, lead.credentials, waiting.id, {
      delegateId: lead.id,
    }),
  );
  expect(await counts(agent)).toEqual({ open: 1, blocked: 0 });
  expect(
    (
      await changeVisibility(
        workspace,
        lead.credentials,
        publicTeam.key,
        "private",
      )
    ).status,
  ).toBe(200);
  expect(await counts(visitor.credentials)).toEqual({ open: 0, blocked: 0 });
});
