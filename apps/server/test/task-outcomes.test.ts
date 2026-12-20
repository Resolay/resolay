import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  eventsOf,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  storedRows,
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
    expect(
      (await listTasks(workspace, member.credentials, filter)).data,
    ).toEqual([task]);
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
  ).toEqual([linked.task]);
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
  refused(await create(item.id), "team-not-in-outcome");
  refused(await link(item.id), "team-not-in-outcome");
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
});
