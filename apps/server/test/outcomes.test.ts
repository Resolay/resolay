import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { appFor, send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import {
  newTask,
  noChildren,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const lead = await createProject(workspace, admin, "ENG");
  const other = await createProject(workspace, admin, "OPS");
  const api = outcomes(workspace, admin);
  const input = { name: "Delivery", leadTeamId: lead.id };
  return { workspace, api, lead, other, input };
}

test("creating a project includes the lead team exactly once and permits repeated names", async () => {
  const { workspace, api, lead, other, input } = await setup();
  const first = result(
    await api.create({ ...input, teamIds: [other.id, other.id] }),
    201,
  );
  expect(first).toMatchObject({
    ...input,
    description: "",
    state: "backlog",
    leadId: null,
    startOn: null,
    targetOn: null,
    archivedAt: null,
    version: 1,
    taskCounts: noChildren,
    progress: null,
  });
  expect(first.teams).toEqual(
    [lead, other].map(({ id, key, name }) => ({
      id,
      key,
      name,
      taskCounts: noChildren,
      progress: null,
    })),
  );
  expect(result(await api.get(first.id))).toEqual(first);
  const second = result(
    await api.create({ ...input, teamIds: [lead.id] }),
    201,
  );
  expect(second.id).not.toBe(first.id);
  expect(second.teams).toHaveLength(1);
  refused(await api.create({ ...input, name: "  " }), "validation");
  refused(await api.create({ ...input, name: "x".repeat(256) }), "validation");
  refused(
    await api.create({ ...input, leadTeamId: randomUUID() }),
    "not-found",
  );
  const orphaned = await workspace.pool.query(
    "SELECT outcome_id FROM outcome_team LEFT JOIN outcome ON outcome.id = outcome_id WHERE outcome.id IS NULL",
  );
  expect(orphaned.rows).toEqual([]);
});

test("a participating team without a project is refused at commit", async () => {
  const { workspace, lead } = await setup();
  const insert = await heldTransaction(workspace);
  await insert.query(
    "INSERT INTO outcome_team (outcome_id, team_id) VALUES ($1, $2)",
    [randomUUID(), lead.id],
  );
  await expect(insert.end("COMMIT")).rejects.toMatchObject({
    code: "23503",
    constraint: "outcome_team_outcome_id_outcome_id_fk",
  });
});

test("team and lead UUIDs are case insensitive on creation and replacement", async () => {
  const { workspace, api, lead, other, input } = await setup();
  const sam = await person(workspace, "sam");
  await setMember(workspace, other.key, sam.id);
  const item = result(
    await api.create({
      ...input,
      leadTeamId: lead.id.toUpperCase(),
      leadId: sam.id.toUpperCase(),
      teamIds: [lead.id, other.id, other.id.toUpperCase()],
    }),
    201,
  );
  expect(item.teams.map((team) => team.id)).toEqual([lead.id, other.id]);
  expect(item).toMatchObject({ leadTeamId: lead.id, leadId: sam.id });
  expect(
    result(
      await api.edit(item.id, {
        teamIds: [lead.id, other.id.toUpperCase()],
        leadTeamId: lead.id.toUpperCase(),
        leadId: sam.id.toUpperCase(),
      }),
    ),
  ).toEqual(item);
});

test("entering started fills a missing UTC start date and validates the resulting date range", async () => {
  const { workspace, input } = await setup();
  const api = outcomes(
    {
      ...workspace,
      app: appFor(workspace, {
        now: () => new Date("2027-04-02T00:15:00+03:00"),
      }),
    },
    workspace.admin,
  );
  expect(
    result(await api.create({ ...input, state: "started" }), 201).startOn,
  ).toBe("2027-04-01");
  refused(
    await api.create({ ...input, state: "started", targetOn: "2027-03-31" }),
    "validation",
  );
  const { id } = result(await api.create(input), 201);
  const started = result(
    await api.edit(id, {
      state: "started",
      description: "**Ready**",
      targetOn: "2027-04-01",
    }),
  );
  expect(started).toMatchObject({
    startOn: "2027-04-01",
    description: "**Ready**",
    version: 2,
  });
  expect(
    refused(await api.edit(id, { startOn: "2027-04-02" }), "validation").errors,
  ).toMatchObject([{ pointer: "/targetOn" }]);
  expect(result(await api.get(id))).toEqual(started);
  for (const state of [
    "completed",
    "paused",
    "backlog",
    "canceled",
    "planned",
    "started",
  ]) {
    expect(
      result(await api.edit(id, { state, startOn: "2027-03-01" })),
    ).toMatchObject({ state, startOn: "2027-03-01" });
  }
  expect(
    result(await api.edit(id, { startOn: null, targetOn: null })),
  ).toMatchObject({ startOn: null, targetOn: null });
});

test("visible team replacements preserve hidden teams and advance the version only when the teams change", async () => {
  const { workspace, input, lead, other, api } = await setup();
  const third = await createProject(workspace, workspace.admin, "UX");
  const sam = await person(workspace, "sam");
  for (const team of [lead, third])
    await setMember(workspace, team.key, sam.id);
  const member = outcomes(workspace, sam.credentials);
  const item = result(await api.create({ ...input, teamIds: [other.id] }), 201);
  let before = result(await member.get(item.id));
  for (const [teamIds, version] of [
    [[lead.id, third.id], 2],
    [[third.id, lead.id, third.id], 2],
    [[lead.id], 3],
  ] as const) {
    const after = result(
      await member.edit(item.id, { teamIds }, `"${before.version}"`),
    );
    expect(after.teams.map((t) => t.id)).toEqual([...new Set(teamIds)].sort());
    expect(after.version).toBe(version);
    expect(after.updatedAt === before.updatedAt).toBe(
      version === before.version,
    );
    expect(result(await api.get(item.id)).teams.map((t) => t.id)).toContain(
      other.id,
    );
    before = after;
  }
  expect(result(await api.get(item.id))).toEqual({
    ...item,
    version: before.version,
    updatedAt: before.updatedAt,
  });
  refused(
    await member.edit(item.id, { teamIds: [third.id] }),
    "lead-team-required",
  );
  refused(
    await member.edit(item.id, { leadTeamId: third.id }),
    "lead-team-required",
  );
  const changed = result(
    await member.edit(item.id, { leadTeamId: third.id, teamIds: [third.id] }),
  );
  expect(changed).toMatchObject({ leadTeamId: third.id, version: 4 });
  expect(result(await api.get(item.id)).teams.map((t) => t.id)).toEqual([
    other.id,
    third.id,
  ]);
});

test("concurrent edits honor If-Match and creation replays only the same request", async () => {
  const { api, input } = await setup();
  const created = result(await api.create(input, "once"), 201);
  const again = await api.create(input, "once");
  expect(again.headers.get("Idempotency-Replayed")).toBe("true");
  expect(result(again, 201)).toEqual(created);
  refused(
    await api.create({ ...input, name: "Different" }, "once"),
    "idempotency-key-reused",
  );
  expect(listed(await api.list()).data).toEqual([created]);
  const pair = await Promise.all(
    ["First", "Second"].map((name) => api.edit(created.id, { name }, '"1"')),
  );
  expect(pair.map((item) => item.status).sort()).toEqual([200, 412]);
  expect(pair.find((item) => item.status === 412)?.body).toMatchObject({
    version: 2,
  });
  refused(await api.edit(created.id, {}, "1"), "validation");
  expect(
    result(await api.edit(created.id, { name: "Last" }, "*")).version,
  ).toBe(3);
  expect(result(await api.edit(created.id, { name: "Last" })).version).toBe(3);
});

test("the list pages newest first, resolves old team keys and accepts repeated state filters", async () => {
  const { api, input, workspace, other } = await setup();
  const first = result(await api.create(input), 201);
  const second = result(
    await api.create({ ...input, state: "planned", teamIds: [other.id] }),
    201,
  );
  const third = result(await api.create({ ...input, state: "paused" }), 201);
  const page = listed(await api.list("?limit=2"));
  expect(page.data).toEqual([third, second]);
  expect(listed(await api.list(`?limit=2&cursor=${page.nextCursor}`))).toEqual({
    data: [first],
    nextCursor: null,
  });
  expect(listed(await api.list("?state=paused&state=backlog")).data).toEqual([
    third,
    first,
  ]);
  expect(listed(await api.list("?state=planned")).data).toEqual([second]);
  refused(await api.list("?cursor=bad"), "validation");
  refused(await api.list("?state=invalid"), "validation");
  expect(
    (
      await send(workspace.app, "PATCH", "/api/v1/projects/OPS", {
        as: workspace.admin,
        body: { key: "SUP" },
      })
    ).status,
  ).toBe(200);
  for (const team of ["OPS", "SUP"]) {
    const { data } = listed(await api.list(`?team=${team}`));
    expect(data.map((item) => item.id)).toEqual([second.id]);
    expect(data[0]?.teams.map((team) => team.key)).toEqual(["ENG", "SUP"]);
  }
});

test("archive hides a project, preserves its links and refuses edits until restore", async () => {
  const { api, workspace, input, other, lead } = await setup();
  const item = result(await api.create({ ...input, teamIds: [other.id] }), 201);
  const done = await newTask(workspace, workspace.admin, {
    title: "Done",
    projectId: other.id,
    statusId: await statusIdOf(workspace, other.key, "completed"),
    outcomeId: item.id,
  });
  const archived = await newTask(workspace, workspace.admin, {
    title: "Archived",
    projectId: other.id,
    outcomeId: item.id,
  });
  await taskAction(workspace, workspace.admin, archived.id, "archive");
  const closed = result(await api.archive(item.id));
  expect(closed).toMatchObject({
    version: 2,
    archivedAt: expect.any(String),
    progress: 1,
  });
  expect(result(await api.archive(item.id))).toEqual(closed);
  expect(listed(await api.list()).data).toEqual([]);
  expect(listed(await api.list("?archived=true")).data).toEqual([closed]);
  expect(result(await api.get(item.id))).toEqual(closed);
  refused(await api.edit(item.id, { name: "Edited" }), "outcome-archived");
  const restored = result(await api.restore(item.id));
  expect(restored).toMatchObject({ version: 3, archivedAt: null, progress: 1 });
  expect(listed(await api.list()).data).toEqual([restored]);
  expect(
    refused(
      await api.edit(item.id, { teamIds: [lead.id] }),
      "outcome-team-has-tasks",
    ),
  ).toMatchObject({ teamId: other.id, count: 2 });
  written(
    await patchTask(workspace, workspace.admin, done.id, { outcomeId: null }),
  );
  expect(
    refused(
      await api.edit(item.id, { teamIds: [lead.id] }),
      "outcome-team-has-tasks",
    ),
  ).toMatchObject({ count: 1 });
  await expect(
    workspace.pool.query(
      "DELETE FROM outcome_team WHERE outcome_id = $1 AND team_id = $2",
      [item.id, other.id],
    ),
  ).rejects.toMatchObject({ constraint: "task_outcome_team" });
  await expect(
    workspace.pool.query(
      "DELETE FROM outcome_team WHERE outcome_id = $1 AND team_id = $2",
      [item.id, lead.id],
    ),
  ).rejects.toMatchObject({ constraint: "outcome_lead_team_takes_part" });
  written(
    await patchTask(workspace, workspace.admin, archived.id, {
      outcomeId: null,
    }),
  );
  expect(
    result(await api.edit(item.id, { teamIds: [lead.id] })).teams.map(
      (team) => team.id,
    ),
  ).toEqual([lead.id]);
});

test("concurrent team replacements apply each caller's additions and removals once", async () => {
  const { workspace, lead, other, api, input } = await setup();
  const third = await createProject(workspace, workspace.admin, "UX");
  const item = result(await api.create({ ...input, teamIds: [other.id] }), 201);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT id FROM outcome WHERE id = $1 FOR UPDATE", [
    item.id,
  ]);
  const edits = [[lead.id], [lead.id, other.id, third.id]].map((teamIds) =>
    api.edit(item.id, { teamIds }),
  );
  for (const edit of edits) settledBeforeTeardown(edit);
  await untilWaitingOnALock(workspace, { waiters: edits, atLeast: 2 });
  await gate.end("COMMIT");
  const versions = (await Promise.all(edits)).map(
    (response) => result(response).version,
  );
  expect(versions.sort()).toEqual([2, 3]);
  expect(result(await api.get(item.id)).teams.map((team) => team.id)).toEqual([
    lead.id,
    third.id,
  ]);
}, 30000);

test("concurrent team additions with the same version keep the first and refuse the second", async () => {
  const { workspace, lead, other, api, input } = await setup();
  const third = await createProject(workspace, workspace.admin, "UX");
  const item = result(await api.create(input), 201);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT id FROM outcome WHERE id = $1 FOR UPDATE", [
    item.id,
  ]);
  const edits = [other.id, third.id].map((id) =>
    api.edit(item.id, { teamIds: [lead.id, id] }, '"1"'),
  );
  for (const edit of edits) settledBeforeTeardown(edit);
  await untilWaitingOnALock(workspace, { waiters: edits, atLeast: 2 });
  await gate.end("COMMIT");
  const answers = await Promise.all(edits);
  const saved = answers.filter(({ status }) => status === 200);
  const conflicts = answers.filter(({ status }) => status !== 200);
  expect(saved).toHaveLength(1);
  for (const conflict of conflicts)
    expect(refused(conflict, "precondition-failed")).toMatchObject({
      version: 2,
    });
  expect(saved.map((sent) => result(sent))).toEqual([
    result(await api.get(item.id)),
  ]);
}, 30000);

test("team removal holds membership while waiting for a pending task link and reporting its count", async () => {
  const { workspace, other, api, input } = await setup();
  const sam = await person(workspace, "sam");
  await setMember(workspace, other.key, sam.id);
  const member = outcomes(workspace, sam.credentials);
  const item = result(await api.create({ ...input, teamIds: [other.id] }), 201);
  const task = await newTask(workspace, workspace.admin, {
    title: "Pending",
    projectId: other.id,
  });
  const link = await heldTransaction(workspace);
  await link.query("UPDATE task SET outcome_id = $1 WHERE id = $2", [
    item.id,
    task.id,
  ]);
  const edit = member.edit(item.id, { teamIds: [], name: "Refused" });
  settledBeforeTeardown(edit);
  await untilWaitingOnALock(workspace, {
    waiters: [edit],
    blockedBy: link.pid,
  });
  const revoke = workspace.pool.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [other.id, sam.id],
  );
  settledBeforeTeardown(revoke);
  await untilWaitingOnALock(workspace, { waiters: [edit, revoke], atLeast: 2 });
  await link.end("COMMIT");
  expect(refused(await edit, "outcome-team-has-tasks")).toMatchObject({
    teamId: other.id,
    count: 1,
  });
  expect((await revoke).rowCount).toBe(1);
  refused(await member.get(item.id), "not-found");
  expect(result(await api.get(item.id)).name).toBe(input.name);
}, 30000);

test.each([
  ["create", "link first"],
  ["create", "archive first"],
  ["patch", "link first"],
  ["patch", "archive first"],
  ["create", "removal first"],
  ["patch", "removal first"],
  ["create", "before removal"],
  ["patch", "before removal"],
] as const)(
  "task %s keeps its stored link and history consistent with %s",
  async (operation, order) => {
    const { workspace, lead, other, api, input } = await setup();
    const { admin } = workspace;
    const item = result(
      await api.create({ ...input, teamIds: [other.id] }),
      201,
    );
    const title = "Pending Project work";
    const task =
      operation === "patch"
        ? await newTask(workspace, admin, { title, projectId: other.id })
        : null;
    const link = () =>
      task
        ? patchTask(workspace, admin, task.id, { outcomeId: item.id })
        : postTask(workspace, admin, {
            title,
            projectId: other.id,
            outcomeId: item.id,
          });
    const archive = order === "archive first" || order === "link first";
    const edit = () =>
      archive
        ? api.archive(item.id)
        : api.edit(item.id, { teamIds: [lead.id] });
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT id FROM outcome WHERE id = $1 FOR UPDATE", [
      item.id,
    ]);
    const linkFirst = order === "link first" || order === "before removal";
    const [first, second] = await runInLockOrder(
      workspace,
      gate,
      linkFirst ? link : edit,
      linkFirst ? edit : link,
    );
    const [linked, edited] = linkFirst ? [first, second] : [second, first];
    let taskId = task?.id;
    if (linkFirst) {
      const saved = written(linked, operation === "create" ? 201 : 200);
      expect(saved.task.outcomeId).toBe(item.id);
      expect(saved.change?.change.changes.outcomeId).toEqual({
        from: null,
        to: item.id,
      });
      taskId = saved.task.id;
    } else {
      refused(linked, archive ? "outcome-archived" : "team-not-in-outcome");
    }
    if (archive) expect(result(edited).archivedAt).not.toBeNull();
    else if (linkFirst)
      expect(refused(edited, "outcome-team-has-tasks")).toMatchObject({
        teamId: other.id,
        count: 1,
      });
    else expect(result(edited).teams.map(({ id }) => id)).toEqual([lead.id]);
    if (taskId) {
      expect((await readTask(workspace, admin, taskId)).outcomeId).toBe(
        linkFirst ? item.id : null,
      );
      const history = await send(
        workspace.app,
        "GET",
        `/api/v1/tasks/${taskId}/timeline`,
        { as: admin },
      );
      expect(history.status).toBe(200);
      if (linkFirst)
        expect(history.body).toMatchObject({
          data: expect.arrayContaining([
            {
              kind: "change",
              change: expect.objectContaining({
                changes: expect.objectContaining({
                  outcomeId: { from: null, to: item.id },
                }),
              }),
              handoff: null,
            },
          ]),
        });
      else expect(JSON.stringify(history.body)).not.toContain(item.id);
    } else {
      const { rows } = await workspace.pool.query(
        "SELECT id FROM task WHERE title = $1",
        [title],
      );
      expect(rows).toEqual([]);
    }
  },
  30000,
);

test("an unknown lead team respects the project version and access checks", async () => {
  const { api, input } = await setup();
  const item = result(await api.create(input), 201);
  const patch = { leadTeamId: randomUUID() };
  const current = await api.edit(item.id, patch);
  const stale = await api.edit(item.id, patch, '"2"');
  expect([current.status, stale.status]).toEqual([403, 412]);
  expect(result(await api.get(item.id))).toEqual(item);
});

test("two edits can remove the same team and keep the second edit's name", async () => {
  const { workspace, lead, other, api, input } = await setup();
  const item = result(await api.create({ ...input, teamIds: [other.id] }), 201);
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT pg_advisory_xact_lock(1, 0)");
  const teamIds = [lead.id];
  const [first, second] = await runInLockOrder(
    workspace,
    gate,
    () => api.edit(item.id, { teamIds }),
    () => api.edit(item.id, { teamIds, name: "Launch" }),
  );
  expect(result(first).version).toBe(2);
  expect(result(second)).toMatchObject({ name: "Launch", version: 3 });
  const saved = result(await api.get(item.id));
  expect(saved.name).toBe("Launch");
  expect(saved.teams.map(({ id }) => id)).toEqual(teamIds);
}, 30000);
