import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  eventsOf,
  lastSeq,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  storedRows,
  taskAction,
  written,
} from "./task-fixtures.ts";

test("linking, unlinking, and relinking keep the task's team, number, identifiers, and readers", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const other = await createProject(workspace, admin, "OTHER");
  const member = await person(workspace, "member");
  const otherMember = await person(workspace, "other");
  await setMember(workspace, target.key, member.id);
  await setMember(workspace, other.key, otherMember.id);
  const api = outcomes(workspace, admin);
  const first = result(
    await api.create({
      name: "Launch",
      leadTeamId: target.id,
      teamIds: [other.id],
    }),
    201,
  );
  const second = result(
    await api.create({ name: "Follow-up", leadTeamId: target.id }),
    201,
  );
  const created = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Prepare release",
  });
  const { task: moved } = written(
    await patchTask(workspace, admin, created.id, { projectId: target.id }),
  );
  const place = {
    id: moved.id,
    projectId: target.id,
    identifier: moved.identifier,
    number: moved.number,
  };
  await newTask(workspace, admin, {
    projectId: target.id,
    title: "Another linked task",
    outcomeId: second.id,
  });
  let before = moved;
  for (const outcomeId of [first.id, null, second.id, first.id]) {
    const { task, change } = written(
      await patchTask(workspace, member.credentials, created.identifier, {
        outcomeId: outcomeId?.toUpperCase() ?? null,
      }),
    );
    expect(task).toMatchObject({
      ...place,
      outcomeId,
      version: before.version + 1,
    });
    expect(change?.change.changes).toEqual({
      outcomeId: { from: before.outcomeId, to: outcomeId },
    });
    expect(
      await readTask(workspace, member.credentials, created.identifier),
    ).toEqual(task);
    refused(
      await send(workspace.app, "GET", `/api/v1/tasks/${created.identifier}`, {
        as: otherMember.credentials,
      }),
      "not-found",
    );
    const filter = `outcome=${outcomeId?.toUpperCase() ?? "none"}`;
    const matching = (await listTasks(workspace, member.credentials, filter))
      .data;
    if (outcomeId === second.id) expect(matching).toHaveLength(2);
    else expect(matching).toEqual([{ ...task, duplicateOf: null }]);
    expect(matching).toContainEqual({ ...task, duplicateOf: null });
    before = task;
  }
  expect(await storedRows(workspace, "task_change", moved.id)).toBe(6);
  expect((await eventsOf(workspace, moved.id)).map(({ type }) => type)).toEqual(
    [
      "task.created",
      "task.updated",
      "task.updated",
      "task.updated",
      "task.updated",
      "task.updated",
    ],
  );
});

test("link checks team participation before archive state, and an existing archived project link can be cleared", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const lead = await createProject(workspace, admin, "LEAD");
  const other = await createProject(workspace, admin, "OTHER");
  const outside = await createProject(workspace, admin, "OUT");
  const api = outcomes(workspace, admin);
  const item = result(
    await api.create({
      name: "Launch",
      leadTeamId: lead.id,
      teamIds: [other.id],
    }),
    201,
  );
  const linked = written(
    await postTask(workspace, admin, {
      projectId: lead.id,
      title: "Linked",
      outcomeId: item.id,
    }),
    201,
  );
  expect(linked.task.outcomeId).toBe(item.id);
  expect(linked.change?.change.changes.outcomeId).toEqual({
    from: null,
    to: item.id,
  });
  const unlinked = await newTask(workspace, admin, {
    projectId: other.id,
    title: "Unlinked",
  });
  result(await api.archive(item.id));
  const missing = randomUUID();
  const create = (projectId: string, outcomeId: string) =>
    postTask(workspace, admin, { projectId, title: "Check", outcomeId });
  const move = (projectId: string, outcomeId?: string) =>
    patchTask(workspace, admin, unlinked.id, { projectId, outcomeId });
  expect(
    refused(await create(outside.id, item.id), "team-not-in-outcome"),
  ).toEqual(refused(await create(lead.id, missing), "team-not-in-outcome"));
  expect(
    refused(await move(outside.id, item.id), "team-not-in-outcome"),
  ).toEqual(refused(await move(lead.id, missing), "team-not-in-outcome"));
  refused(await create(lead.id, item.id), "outcome-archived");
  refused(await move(lead.id, item.id), "outcome-archived");
  expect(await readTask(workspace, admin, unlinked.id)).toEqual(unlinked);
  expect(
    (await listTasks(workspace, admin, `outcome=${item.id}`)).data,
  ).toEqual([{ ...linked.task, duplicateOf: null }]);
  const { task: moved, change } = written(
    await patchTask(workspace, admin, linked.task.id, { projectId: other.id }),
  );
  expect(moved.outcomeId).toBe(item.id);
  expect(change?.change.changes).not.toHaveProperty("outcomeId");
  const cleared = written(
    await patchTask(workspace, admin, moved.id, { outcomeId: null }),
  );
  expect(cleared.task.outcomeId).toBeNull();
  expect(cleared.change?.change.changes).toEqual({
    outcomeId: { from: item.id, to: null },
  });
});

test("an explicit link on a move uses the destination team and shares its history entry", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const api = outcomes(workspace, admin);
  const first = result(
    await api.create({ name: "Source project", leadTeamId: source.id }),
    201,
  );
  const second = result(
    await api.create({ name: "Target project", leadTeamId: target.id }),
    201,
  );
  const before = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Moving task",
    outcomeId: first.id,
  });
  const { task, change } = written(
    await patchTask(workspace, admin, before.id, {
      projectId: target.id,
      outcomeId: second.id,
    }),
  );
  expect(task).toMatchObject({ projectId: target.id, outcomeId: second.id });
  expect(change?.change.changes).toMatchObject({
    projectId: { from: source.id, to: target.id },
    identifier: { from: before.identifier, to: task.identifier },
    outcomeId: { from: first.id, to: second.id },
  });
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
});

test("replaying task creation or a link requires access through the task's team", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const team = await createProject(workspace, admin, "TEAM");
  const member = await person(workspace, "member");
  await setMember(workspace, team.key, member.id);
  const item = result(
    await outcomes(workspace, admin).create({
      name: "Delivery",
      leadTeamId: team.id,
    }),
    201,
  );
  const task = await newTask(workspace, admin, {
    projectId: team.id,
    title: "Link later",
  });
  const create = (outcomeId: string) =>
    postTask(
      workspace,
      member.credentials,
      {
        projectId: team.id,
        title: "Link now",
        outcomeId,
      },
      { "Idempotency-Key": "create" },
    );
  const link = (outcomeId: string) =>
    patchTask(
      workspace,
      member.credentials,
      task.id,
      { outcomeId },
      {
        "Idempotency-Key": "link",
      },
    );
  for (const [request, status] of [
    [create, 201],
    [link, 200],
  ] as const) {
    const saved = written(await request(item.id.toUpperCase()), status);
    const replayed = await request(item.id);
    expect(replayed.headers.get("Idempotency-Replayed")).toBe("true");
    expect(written(replayed, status)).toEqual(saved);
  }
  await workspace.pool.query(
    "DELETE FROM project_member WHERE actor_id = $1 AND project_id = $2",
    [member.id, team.id],
  );
  refused(await create(item.id), "not-found");
  refused(await link(item.id), "not-found");
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
});

test("the destination sees anonymous Project changes in raw task history and pulled events", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const member = await person(workspace, "reader");
  await setMember(workspace, target.key, member.id);
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Internal delivery",
      leadTeamId: source.id,
    }),
    201,
  );
  const task = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Moving task",
    outcomeId: outcome.id,
  });
  const after = await lastSeq(workspace);
  written(await patchTask(workspace, admin, task.id, { projectId: target.id }));
  const path = `/api/v1/tasks/${task.id}`;
  const timeline = await send(workspace.app, "GET", `${path}/timeline`, {
    as: member.credentials,
  });
  expect(timeline.status).toBe(200);
  expect(JSON.stringify(timeline.body)).not.toContain(outcome.id);
  expect(timeline.body).toMatchObject({
    data: [
      {
        change: {
          changes: {
            outcomeId: { from: null, to: null, toHidden: { hidden: true } },
          },
        },
      },
      {
        change: {
          changes: {
            outcomeId: { from: null, to: null, fromHidden: { hidden: true } },
          },
        },
      },
    ],
  });
  const events = await send(
    workspace.app,
    "GET",
    `/api/v1/events?after=${after}&types=task.updated`,
    { as: member.credentials },
  );
  expect(events.status).toBe(200);
  expect(JSON.stringify(events.body)).not.toContain(outcome.id);
  expect(events.body).toMatchObject({
    data: [
      {
        taskId: task.id,
        data: { object: { outcomeId: null }, previous: { outcomeId: null } },
      },
    ],
  });
  const full = await send(workspace.app, "GET", `${path}/timeline`, {
    as: admin,
  });
  expect(JSON.stringify(full.body)).toContain(outcome.id);
});

test("task replays recheck the current team and hide earlier Project links in every response shape", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const outside = await createProject(workspace, admin, "OUT");
  const member = await person(workspace, "writer");
  await setMember(workspace, source.key, member.id);
  await setMember(workspace, target.key, member.id);
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Delivery",
      leadTeamId: source.id,
    }),
    201,
  );
  const create = () =>
    postTask(
      workspace,
      member.credentials,
      { projectId: source.id, title: "Work", outcomeId: outcome.id },
      { "Idempotency-Key": "create" },
    );
  const { task } = written(await create(), 201);
  const patch = (body: Record<string, unknown>, key: string) =>
    patchTask(workspace, member.credentials, task.id, body, {
      "Idempotency-Key": key,
    });
  const rename = () => patch({ title: "Renamed" }, "rename");
  const unlink = () => patch({ outcomeId: null }, "unlink");
  const archive = () =>
    taskAction(workspace, member.credentials, task.id, "archive", {
      "Idempotency-Key": "archive",
    });
  const restore = () =>
    taskAction(workspace, member.credentials, task.id, "restore", {
      "Idempotency-Key": "restore",
    });
  for (const request of [rename, archive, restore, unlink]) {
    const response = await request();
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).toContain(outcome.id);
  }
  written(await patchTask(workspace, admin, task.id, { projectId: target.id }));
  expect(
    (
      await send(
        workspace.app,
        "DELETE",
        `/api/v1/projects/${source.key}/members/${member.id}`,
        { as: admin },
      )
    ).status,
  ).toBe(204);
  for (const [request, status] of [
    [create, 201],
    [rename, 200],
    [archive, 200],
    [restore, 200],
    [unlink, 200],
  ] as const) {
    const response = await request();
    expect(response.status).toBe(status);
    expect(response.headers.get("Idempotency-Replayed")).toBe("true");
    expect(JSON.stringify(response.body)).not.toContain(outcome.id);
  }
  expect((await unlink()).body).toMatchObject({
    change: {
      change: {
        changes: {
          outcomeId: { from: null, to: null, fromHidden: { hidden: true } },
        },
      },
    },
  });
  expect(await storedRows(workspace, "task_change", task.id)).toBe(6);
  written(
    await patchTask(workspace, admin, task.id, { projectId: outside.id }),
  );
  for (const request of [create, rename, archive, restore, unlink])
    refused(await request(), "not-found");
});

test("unlink rechecks access after a held task row moves to another team", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const member = await person(workspace, "writer");
  await setMember(workspace, source.key, member.id);
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Delivery",
      leadTeamId: source.id,
      teamIds: [target.id],
    }),
    201,
  );
  const task = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Moving task",
    outcomeId: outcome.id,
  });
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [task.id]);
  const unlink = patchTask(workspace, member.credentials, task.id, {
    outcomeId: null,
  });
  settledBeforeTeardown(unlink);
  await untilWaitingOnALock(workspace, {
    waiters: [unlink],
    blockedBy: gate.pid,
  });
  await gate.query(
    "INSERT INTO task_alias (task_id, project_id, number) VALUES ($1, $2, $3)",
    [task.id, target.id, task.number],
  );
  await gate.query(
    "UPDATE task SET project_id = $1, status_id = (SELECT id FROM status WHERE project_id = $1 AND type = 'backlog') WHERE id = $2",
    [target.id, task.id],
  );
  await gate.end("COMMIT");
  refused(await unlink, "not-found");
  expect(await readTask(workspace, admin, task.id)).toMatchObject({
    projectId: target.id,
    outcomeId: outcome.id,
    version: task.version,
  });
  expect(await storedRows(workspace, "task_change", task.id)).toBe(1);
}, 30000);

test("Project-filtered lists count the same readable sub-tasks as the unfiltered list for a parent with a child in another team", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const member = await person(workspace, "reader");
  await setMember(workspace, source.key, member.id);
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Delivery",
      leadTeamId: source.id,
      teamIds: [target.id],
    }),
    201,
  );
  const parent = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Parent",
    outcomeId: outcome.id,
  });
  await newTask(workspace, admin, {
    projectId: target.id,
    title: "Child",
    parentId: parent.id,
    outcomeId: outcome.id,
  });
  const filtered = (
    await listTasks(workspace, member.credentials, `outcome=${outcome.id}`)
  ).data;
  expect(filtered).toEqual(
    (await listTasks(workspace, member.credentials, "")).data,
  );
  expect(filtered).toMatchObject([
    { id: parent.id, childCounts: { backlog: 0 } },
  ]);
});

test.each(["move first", "removal first"] as const)(
  "moving a linked task and revoking destination membership finish with %s",
  async (order) => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const source = await createProject(workspace, admin, "SOURCE");
    const target = await createProject(workspace, admin, "TARGET");
    const member = await person(workspace, "mover");
    await setMember(workspace, source.key, member.id);
    await setMember(workspace, target.key, member.id);
    const item = result(
      await outcomes(workspace, admin).create({
        name: "Delivery",
        leadTeamId: source.id,
        teamIds: [target.id],
      }),
      201,
    );
    const task = await newTask(workspace, admin, {
      projectId: source.id,
      title: "Move this task first",
      outcomeId: item.id,
    });
    const move = () =>
      patchTask(workspace, member.credentials, task.id, {
        projectId: target.id,
      });
    const remove = () =>
      send(
        workspace.app,
        "DELETE",
        `/api/v1/teams/${target.key}/members/${member.id}`,
        {
          as: admin,
        },
      );
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
    const moveFirst = order === "move first";
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      moveFirst ? move : remove,
      moveFirst ? remove : move,
    );
    const [moved, removed] = moveFirst ? [first, second] : [second, first];
    expect(removed.status).toBe(204);
    const after = await readTask(workspace, admin, task.id);
    if (moveFirst) {
      const { task: answer } = written(moved);
      expect(answer.identifier).toBe(`${target.key}-1`);
      expect(after).toMatchObject({
        identifier: answer.identifier,
        projectId: target.id,
        outcomeId: item.id,
      });
    } else {
      refused(moved, "not-found");
      expect(after).toEqual(task);
      const next = await newTask(workspace, admin, {
        projectId: target.id,
        title: "First destination task",
      });
      expect(next.number).toBe(1);
    }
  },
  30000,
);

test.each(["link first", "removal first"])(
  "linking a delegated task and removing its delegate from the team finish with %s",
  async (order) => {
    const workspace = await setUpWorkspace();
    const { admin } = workspace;
    const team = await createProject(workspace, admin, "TEAM");
    const member = await person(workspace, "delegate");
    const owner = await person(workspace, "owner");
    await setMember(workspace, team.key, member.id);
    await setMember(workspace, team.key, owner.id);
    const outcome = result(
      await outcomes(workspace, admin).create({
        name: "Delivery",
        leadTeamId: team.id,
      }),
      201,
    );
    const task = await newTask(workspace, owner.credentials, {
      projectId: team.id,
      title: "Delegated",
      assigneeId: owner.id,
      delegateId: member.id,
    });
    const link = () =>
      patchTask(workspace, member.credentials, task.id, {
        outcomeId: outcome.id,
      });
    const remove = () =>
      send(
        workspace.app,
        "DELETE",
        `/api/v1/projects/${team.key}/members/${member.id}`,
        { as: admin },
      );
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM task WHERE id = $1 FOR UPDATE", [task.id]);
    const linkFirst = order === "link first";
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      linkFirst ? link : remove,
      linkFirst ? remove : link,
    );
    const [linked, removed] = linkFirst ? [first, second] : [second, first];
    expect(removed.status).toBe(204);
    if (linkFirst) written(linked);
    else refused(linked, "not-found");
    expect(await readTask(workspace, admin, task.id)).toMatchObject({
      delegateId: null,
      outcomeId: linkFirst ? outcome.id : null,
    });
    expect(await storedRows(workspace, "task_change", task.id)).toBe(
      linkFirst ? 3 : 2,
    );
  },
  30000,
);
