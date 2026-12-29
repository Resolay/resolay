import { expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  eventsOf,
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, app } = workspace;
  const assignee = await person(workspace, "assignee");
  const agent = await addAgent(workspace, "builder");
  const team = await createProject(workspace, admin, "ENG");
  await setMember(workspace, team.key, assignee.id);
  await setMember(workspace, team.key, agent.id);
  const token = await agentToken(workspace, agent);
  const add = (title = "Build it") =>
    newTask(workspace, admin, {
      projectId: team.id,
      title,
      assigneeId: assignee.id,
      delegateId: agent.id,
    });
  const suspend = () =>
    send(app, "PATCH", `/api/v1/users/${assignee.id}`, {
      as: admin,
      body: { deactivated: true },
    });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await postMcp(app, "/mcp", token, toolCall(name, args));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result?: unknown };
    return body.result;
  };
  const giveBack = (ref: string) =>
    patchTask(workspace, token, ref, { delegateId: null });
  return { workspace, admin, assignee, agent, add, suspend, call, giveBack };
}

const unassigned = { assigneeId: null, delegateId: null, holderId: null };

test("an agent gives a task back through MCP after its assignee is suspended", async () => {
  const { workspace, admin, assignee, add, suspend, call } = await setup();
  const task = await add();
  expect((await suspend()).status).toBe(200);
  expect(
    await call("save_task", {
      id: task.identifier,
      delegateId: null,
      handoffNote: "Ready to review.",
    }),
  ).toMatchObject({
    structuredContent: {
      task: unassigned,
      change: {
        change: {
          changes: {
            assigneeId: { from: assignee.id, to: null },
          },
        },
        handoff: { body: "Ready to review." },
      },
    },
  });
  expect(await readTask(workspace, admin, task.id)).toMatchObject(unassigned);
  expect(await eventsOf(workspace, task.id)).toContainEqual(
    expect.objectContaining({
      type: "task.assigned",
      data: expect.objectContaining({
        assignee: {
          previous: expect.objectContaining({ id: assignee.id }),
          current: null,
        },
      }),
    }),
  );
});

test("each of several REST returns clears the suspended assignee and keeps the existing no-change response", async () => {
  const { workspace, admin, add, suspend, giveBack } = await setup();
  const tasks = await Promise.all([add("First task"), add("Second task")]);
  expect((await suspend()).status).toBe(200);
  const returned = await Promise.all(tasks.map(({ id }) => giveBack(id)));
  for (const sent of returned)
    expect(written(sent).task).toMatchObject(unassigned);
  refused(
    await patchTask(workspace, admin, tasks[0].id, {
      delegateId: null,
      handoffNote: "Already back.",
    }),
    "handoff-without-change",
  );
});

test("suspending a delegate returns their tasks without assigning them to a suspended person", async () => {
  const { workspace, admin, agent, add, suspend } = await setup();
  const tasks = await Promise.all([add("First task"), add("Second task")]);
  expect((await suspend()).status).toBe(200);
  const sent = await send(
    workspace.app,
    "PATCH",
    `/api/v1/agents/${agent.id}`,
    {
      as: admin,
      body: { deactivated: true },
    },
  );
  expect(sent.status, sent.text).toBe(200);
  for (const { id } of tasks) {
    expect(await readTask(workspace, admin, id)).toMatchObject(unassigned);
    expect((await eventsOf(workspace, id)).at(-1)).toMatchObject({
      type: "comment.created",
      actor: { kind: "system" },
      data: {
        object: {
          body: "@builder can no longer hold the task. Its assignee is suspended, so it is unassigned.",
        },
      },
    });
  }
});

test.each(["suspension", "return"] as const)(
  "%s takes the lock first when an agent gives work back during suspension",
  async (first) => {
    const { workspace, admin, assignee, add, suspend, giveBack } =
      await setup();
    const task = await add();
    const gate = await heldTransaction(workspace);
    const suspendsFirst = first === "suspension";
    await (suspendsFirst
      ? gate.query("SELECT id FROM actor WHERE id = $1 FOR NO KEY UPDATE", [
          assignee.id,
        ])
      : gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [task.id]));
    const returnTask = () => giveBack(task.id);
    const earlier = suspendsFirst ? suspend() : returnTask();
    settledBeforeTeardown(earlier);
    await untilWaitingOnALock(workspace, {
      waiters: [earlier],
      blockedBy: gate.pid,
    });
    const {
      rows: [blocked],
    } = await workspace.pool.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
      [gate.pid],
    );
    if (!blocked) throw new Error("Expected a request blocked by the gate");
    const later = suspendsFirst ? returnTask() : suspend();
    settledBeforeTeardown(later);
    await untilWaitingOnALock(workspace, {
      waiters: [earlier, later],
      blockedBy: blocked.pid,
    });
    await gate.end("COMMIT");
    const [earlierSent, laterSent] = await Promise.all([earlier, later]);
    const [suspended, returned] = suspendsFirst
      ? [earlierSent, laterSent]
      : [laterSent, earlierSent];
    expect(suspended.status).toBe(200);
    const assignment = suspendsFirst
      ? unassigned
      : { assigneeId: assignee.id, holderId: assignee.id, delegateId: null };
    expect(written(returned).task).toMatchObject(assignment);
    expect(await readTask(workspace, admin, task.id)).toMatchObject(assignment);
  },
);
