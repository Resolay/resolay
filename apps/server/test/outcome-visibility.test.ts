import { randomUUID } from "node:crypto";
import type { ListedTask, StatusType, TaskCounts } from "@resolay/schema";
import { sql } from "drizzle-orm";
import fc from "fast-check";
import { expect, test } from "vitest";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  adminId,
  agentToken,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { listed, outcomes, result } from "./outcome-fixtures.ts";
import {
  addStatus,
  listTasks,
  newTask,
  noChildren,
  patchTask,
  person,
  projectStatuses,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const owner = await person(workspace, "owner");
  const member = await person(workspace, "member");
  const agent = await addAgent(workspace, "worker");
  const lead = await createProject(workspace, owner.credentials, "LEAD");
  const other = await createProject(workspace, owner.credentials, "OTHER");
  const extra = await createProject(workspace, owner.credentials, "EXTRA");
  await setMember(workspace, other.key, member.id);
  await setMember(workspace, lead.key, agent.id);
  const full = outcomes(workspace, admin);
  const input = { name: "Milestone", leadTeamId: lead.id, teamIds: [other.id] };
  const item = result(await full.create(input), 201);
  const token = await personalToken(workspace, admin, ["read", "tasks:write"]);
  return {
    workspace,
    owner,
    member,
    agent,
    lead,
    other,
    extra,
    input,
    item,
    full,
    editor: outcomes(workspace, member.credentials),
    worker: outcomes(workspace, await agentToken(workspace, agent)),
    manager: outcomes(workspace, owner.credentials),
    personal: outcomes(workspace, token),
    mcp: outcomes(workspace, token, { "Resolay-Client": "mcp" }),
  };
}

test("members see only their teams, outsiders get the same answer as for a missing project, and admins see all teams", async () => {
  const {
    workspace,
    lead,
    other,
    extra,
    item,
    full,
    personal,
    editor,
    worker,
    mcp,
  } = await setup();
  const outsider = await person(workspace, "outsider");
  await setMember(workspace, extra.key, outsider.id);
  const api = outcomes(workspace, outsider.credentials);
  expect(listed(await api.list()).data).toEqual([]);
  const hidden = refused(await api.get(item.id), "not-found");
  expect(hidden).toEqual(refused(await api.get(randomUUID()), "not-found"));
  refused(await api.edit(item.id, { name: "Invisible" }), "not-found");
  refused(await api.archive(item.id), "not-found");
  refused(await api.restore(item.id), "not-found");
  const visible = result(await editor.get(item.id));
  expect(visible.leadTeamId).toBeNull();
  expect(visible.teams.map((t) => t.id)).toEqual([other.id]);
  expect(listed(await editor.list()).data).toEqual([visible]);
  refused(await editor.list("?team=LEAD"), "not-found");
  refused(await editor.list("?team=UNKNOWN"), "not-found");
  expect(result(await worker.get(item.id)).leadTeamId).toBe(lead.id);
  for (const admin of [full, personal])
    expect(result(await admin.get(item.id))).toEqual(item);
  refused(await mcp.get(item.id), "not-found");
  refused(await mcp.edit(item.id, { name: "No override" }), "not-found");
  refused(await mcp.archive(item.id), "not-found");
  refused(await mcp.restore(item.id), "not-found");
  expect(listed(await mcp.list()).data).toEqual([]);
}, 30000);

test("project detail cannot expose fields from before a membership grant", async () => {
  const { workspace, full, editor, member, lead } = await setup();
  const { id } = result(
    await full.create({ name: "Private", leadTeamId: lead.id }),
    201,
  );
  const read = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE task IN ACCESS EXCLUSIVE MODE`),
    request: () => editor.get(id),
    beforeCommit: async (tx) => {
      await tx.execute(
        sql`UPDATE outcome SET name = 'Shared' WHERE id = ${id}`,
      );
      await tx.execute(sql`INSERT INTO project_member (project_id, actor_id)
        VALUES (${lead.id}, ${member.id})`);
    },
  });
  refused(read, "not-found");
  expect(result(await editor.get(id)).name).toBe("Shared");
}, 30000);

test("the project list reads fields, visible teams and task totals from one snapshot", async () => {
  const { workspace, editor, member, lead, item } = await setup();
  const before = result(await editor.get(item.id));
  const done = await newTask(workspace, workspace.admin, {
    title: "Done",
    projectId: lead.id,
    statusId: await statusIdOf(workspace, lead.key, "completed"),
  });
  const read = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE task IN ACCESS EXCLUSIVE MODE`),
    request: () => editor.list(),
    beforeCommit: async (tx) => {
      await tx.execute(
        sql`UPDATE outcome SET name = 'Updated' WHERE id = ${item.id}`,
      );
      await tx.execute(sql`INSERT INTO project_member (project_id, actor_id)
        VALUES (${lead.id}, ${member.id})`);
      await tx.execute(
        sql`UPDATE task SET outcome_id = ${item.id} WHERE id = ${done.id}`,
      );
    },
  });
  expect(listed(read).data).toEqual([before]);
  expect(listed(await editor.list()).data).toMatchObject([
    { name: "Updated", leadTeamId: lead.id, taskCounts: { completed: 1 } },
  ]);
}, 30000);

test("creation replay requires project visibility and access to cached teams in the same snapshot", async () => {
  const { workspace, editor, full, member, lead, other } = await setup();
  const input = { name: "Delivery", leadTeamId: other.id };
  const { id } = result(await editor.create(input, "once"), 201);
  result(await full.edit(id, { leadTeamId: lead.id, teamIds: [lead.id] }));
  await workspace.pool.query(
    "UPDATE project_member SET project_id = $1 WHERE actor_id = $2 AND project_id = $3",
    [lead.id, member.id, other.id],
  );
  const replay = await requestDuringChange(workspace, {
    lock: (tx) => tx.execute(sql`LOCK TABLE project IN ACCESS EXCLUSIVE MODE`),
    request: () => editor.create(input, "once"),
    beforeCommit: (tx) =>
      tx.execute(sql`UPDATE project_member SET project_id = ${other.id}
        WHERE actor_id = ${member.id} AND project_id = ${lead.id}`),
  });
  refused(replay, "not-found");
  refused(await editor.get(id), "not-found");
}, 30000);

test("removing the last visible team saves the edit and returns no project", async () => {
  const { item, editor, full, lead } = await setup();
  const response = await editor.edit(item.id, { teamIds: [], name: "Updated" });
  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
  expect(response.headers.has("ETag")).toBe(false);
  refused(await editor.get(item.id), "not-found");
  const saved = result(await full.get(item.id));
  expect(saved.name).toBe("Updated");
  expect(saved.teams.map((team) => team.id)).toEqual([lead.id]);
}, 30000);

test("creation replay withholds the saved project after access to one team is revoked", async () => {
  const { workspace, input, manager, owner, lead, other } = await setup();
  const created = result(await manager.create(input, "shared"), 201);
  expect(created.teams.map((team) => team.id)).toEqual([lead.id, other.id]);
  await workspace.pool.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [other.id, owner.id],
  );
  const visible = result(await manager.get(created.id));
  expect(visible.teams.map((team) => team.id)).toEqual([lead.id]);
  const replay = refused(await manager.create(input, "shared"), "not-found");
  expect(JSON.stringify(replay)).not.toContain(other.id);
}, 30000);

test("creation and adding a team require membership in every named team, including for agents", async () => {
  const {
    workspace,
    input,
    item,
    lead,
    other,
    extra,
    member,
    editor,
    worker,
    personal,
    mcp,
  } = await setup();
  refused(await editor.create(input), "not-found");
  refused(await worker.create(input), "not-found");
  refused(await mcp.create(input), "not-found");
  result(await worker.create({ ...input, teamIds: [] }), 201);
  result(await editor.create({ ...input, leadTeamId: other.id }), 201);
  const original = result(await personal.create(input, "shared"), 201);
  result(await personal.edit(original.id, { teamIds: [lead.id] }));
  expect(result(await personal.create(input, "shared"), 201)).toEqual(original);
  refused(await mcp.create(input, "shared"), "not-found");
  refused(
    await worker.edit(item.id, { teamIds: [lead.id, other.id] }),
    "not-found",
  );
  refused(
    await editor.edit(item.id, { teamIds: [other.id, extra.id] }),
    "not-found",
  );
  await setMember(workspace, extra.key, member.id);
  const added = result(
    await editor.edit(item.id, { teamIds: [other.id, extra.id] }),
  );
  expect(added.teams.map((team) => team.id)).toEqual([other.id, extra.id]);
  result(await editor.edit(item.id, { teamIds: [other.id] }));
  expect(result(await personal.get(item.id))).toEqual(item);
  const readOnly = outcomes(
    workspace,
    await personalToken(workspace, member.credentials, ["read"]),
  );
  refused(
    await readOnly.create({ name: "Denied", leadTeamId: other.id }),
    "forbidden",
  );
}, 30000);

test("members can edit shared fields and may set only active leads in their visible participating teams", async () => {
  const { workspace, item, agent, member, worker, editor, full, other } =
    await setup();
  const { id } = item;
  refused(await editor.edit(id, { leadId: agent.id }), "actor-not-member");
  refused(
    await editor.create({
      name: "Test",
      leadTeamId: other.id,
      leadId: agent.id,
    }),
    "actor-not-member",
  );
  refused(await editor.edit(id, { leadId: randomUUID() }), "actor-not-member");
  expect(
    result(await worker.edit(id, { leadId: agent.id, name: "Renamed" })).leadId,
  ).toBe(agent.id);
  expect(result(await editor.edit(id, { description: "Updated" })).leadId).toBe(
    agent.id,
  );
  const edited = result(
    await editor.edit(id, {
      leadId: member.id,
      state: "planned",
      targetOn: "2028-01-01",
    }),
  );
  expect(edited).toMatchObject({
    leadId: member.id,
    name: "Renamed",
    state: "planned",
    targetOn: "2028-01-01",
  });
  await workspace.pool.query("DELETE FROM project_member WHERE actor_id = $1", [
    member.id,
  ]);
  expect(result(await full.edit(id, { name: "After departure" })).leadId).toBe(
    member.id,
  );
  refused(await full.edit(id, { leadId: member.id }), "actor-not-member");
  await workspace.pool.query(
    "UPDATE actor SET deactivated_at = now() WHERE id = $1",
    [agent.id],
  );
  refused(await full.edit(id, { leadId: agent.id }), "actor-not-member");
  expect(result(await full.edit(id, { leadId: null })).leadId).toBeNull();
}, 30000);

test("changing the lead requires both teams and archiving or restoring requires the lead team", async () => {
  const {
    workspace,
    item,
    lead,
    other,
    manager,
    worker,
    editor,
    full,
    personal,
    mcp,
  } = await setup();
  const { id } = item;
  for (const api of [worker, editor])
    refused(await api.edit(id, { leadTeamId: other.id }), "forbidden");
  refused(await editor.archive(id), "forbidden");
  result(await worker.archive(id));
  refused(await editor.restore(id), "forbidden");
  result(await worker.restore(id));
  result(await manager.edit(id, { leadTeamId: other.id }));
  refused(await worker.archive(id), "forbidden");
  result(await editor.archive(id));
  result(await personal.restore(id));
  result(await full.edit(id, { leadTeamId: lead.id }));
  await setMember(workspace, other.key, await adminId(workspace));
  expect(result(await mcp.edit(id, { name: "Member" })).leadTeamId).toBeNull();
  refused(await mcp.archive(id), "forbidden");
  await setMember(workspace, lead.key, await adminId(workspace));
  result(await mcp.archive(id));
  result(await mcp.restore(id));
}, 30000);

test("each viewer's project and team totals equal the non-archived linked tasks they can list", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const member = await person(workspace, "member");
  const agent = await addAgent(workspace, "worker");
  const token = await agentToken(workspace, agent);
  const teams = [];
  const statusTypes = new Map<string, StatusType>();
  const tasks = [];
  for (const key of ["AA", "BB", "CC"]) {
    const team = await createProject(workspace, admin, key);
    teams.push(team);
    await addStatus(workspace, key, "Triage", "triage");
    for (const status of await projectStatuses(workspace, key)) {
      statusTypes.set(status.id, status.type);
      tasks.push(
        await newTask(workspace, admin, {
          projectId: team.id,
          title: status.name,
          statusId: status.id,
        }),
      );
    }
  }
  const api = outcomes(workspace, admin);
  const ids = teams.map((t) => t.id);
  const item = result(
    await api.create({ name: "Delivery", leadTeamId: ids[0], teamIds: ids }),
    201,
  );
  const other = result(
    await api.create({ name: "Other", leadTeamId: ids[1], teamIds: ids }),
    201,
  );
  function totals(visible: ListedTask[]) {
    const taskCounts: TaskCounts = { ...noChildren };
    let points = 0;
    let counted = 0;
    for (const task of visible) {
      const type = statusTypes.get(task.statusId);
      if (!type) throw new Error("Unknown status");
      taskCounts[type]++;
      if (type === "canceled" || type === "triage") continue;
      counted++;
      if (type === "completed") points++;
      if (type === "started") points += 0.25;
    }
    return { taskCounts, progress: counted ? points / counted : null };
  }
  const moving = await newTask(workspace, admin, {
    projectId: ids[0],
    title: "Move between teams",
  });
  const world = fc.record({
    destination: fc.constantFrom(...ids),
    member: fc.subarray(ids),
    agent: fc.subarray(ids),
    participating: fc.subarray(ids.slice(1)),
    linked: fc.subarray(tasks),
    archived: fc.subarray(tasks.map((task) => task.id)),
  });
  await fc.assert(
    fc.asyncProperty(world, async (sample) => {
      await pool.query("UPDATE task SET outcome_id = NULL");
      const { task: moved } = written(
        await patchTask(workspace, admin, moving.id, {
          projectId: sample.destination,
        }),
      );
      const participating = [item.leadTeamId, ...sample.participating];
      result(await api.edit(item.id, { teamIds: participating }));
      const linked = [...sample.linked, moved]
        .filter((task) => participating.includes(task.projectId))
        .map((task) => task.id);
      await pool.query(
        "UPDATE task SET outcome_id = CASE WHEN id = ANY($1::uuid[]) THEN $2::uuid ELSE $3::uuid END, archived_at = CASE WHEN id = ANY($4::uuid[]) THEN now() END",
        [linked, item.id, other.id, sample.archived],
      );
      const invalid = await pool.query(
        "SELECT id FROM task LEFT JOIN outcome_team ON task.outcome_id = outcome_team.outcome_id AND task.project_id = outcome_team.team_id WHERE task.outcome_id IS NOT NULL AND outcome_team.team_id IS NULL",
      );
      expect(invalid.rows).toEqual([]);
      for (const [id, visible] of [
        [member.id, sample.member],
        [agent.id, sample.agent],
      ] as const) {
        await pool.query("DELETE FROM project_member WHERE actor_id = $1", [
          id,
        ]);
        await pool.query(
          "INSERT INTO project_member (actor_id, project_id) SELECT $1, unnest($2::uuid[])",
          [id, visible],
        );
      }
      for (const [as, memberships] of [
        [admin, ids],
        [member.credentials, sample.member],
        [token, sample.agent],
      ] as const) {
        const view = outcomes(workspace, as);
        const visible = ids.filter(
          (id) => memberships.includes(id) && participating.includes(id),
        );
        const entries = listed(await view.list()).data;
        const read = await view.get(item.id);
        if (!visible.length) {
          refused(read, "not-found");
          expect(entries.some((row) => row.id === item.id)).toBe(false);
          continue;
        }
        const found = result(read);
        expect(entries.find((row) => row.id === item.id)).toEqual(found);
        expect(found.teams.map((team) => team.id)).toEqual(visible);
        expect(found.leadTeamId).toBe(
          item.leadTeamId && visible.includes(item.leadTeamId)
            ? item.leadTeamId
            : null,
        );
        const listedTasks = (await listTasks(workspace, as)).data.filter(
          (task) => linked.includes(task.id),
        );
        expect(found).toMatchObject(totals(listedTasks));
        for (const team of found.teams)
          expect(team).toMatchObject(
            totals(listedTasks.filter((task) => task.projectId === team.id)),
          );
      }
    }),
    {
      numRuns: 15,
      examples: [
        [
          {
            member: ids.slice(1),
            agent: ids.slice(0, 1),
            participating: ids.slice(1),
            destination: moving.projectId,
            linked: tasks,
            archived: [],
          },
        ],
      ],
    },
  );
}, 60000);
