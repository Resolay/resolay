import { randomUUID } from "node:crypto";
import type pg from "pg";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { adminId, createProject, setUpWorkspace } from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  newTask,
  patchTask,
  readTask,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const owner = await adminId(workspace);
  const live = await createProject(workspace, admin, "LIVE");
  const old = await createProject(workspace, admin, "OLD");
  const api = outcomes(workspace, admin);
  const create = async (name: string, leadTeamId: string) =>
    result(await api.create({ name, leadTeamId }), 201).id;
  const home = await create("Plan", live.id);
  const delivery = await create("Work", old.id);
  const task = await newTask(workspace, admin, {
    teamId: old.id,
    outcomeId: delivery,
    title: "Prepare",
  });
  const initiative = randomUUID();
  await pool.query(
    `with plan as (
       insert into initiative(id, name, goal, owner_id, owner_kind, target_on, home_outcome_id)
       values ($1, 'Pilot', 'Open registration', $2, 'human', current_date, $3) returning id
     ) insert into initiative_outcome(initiative_id, outcome_id)
       select id, unnest(array[$3, $4]::uuid[]) from plan`,
    [initiative, owner, home, delivery],
  );
  return { workspace, owner, live, old, home, delivery, task, initiative };
}

async function purge(pool: pg.Pool, id: string) {
  await pool.query(
    `update project set deleted_at=now()-interval '31 days',
     deletion_deadline=now()-interval '1 day',deletion_generation=1 where id=$1`,
    [id],
  );
  await purgeDueTeams(database(pool));
}

function rejects(query: Promise<unknown>, constraint: string) {
  return expect(query).rejects.toMatchObject({ constraint });
}

test("an initiative keeps its home linked and versions other links independently", async () => {
  const { workspace, home, delivery } = await setup();
  const { pool } = workspace;
  const change = (set: string) => pool.query(`update initiative set ${set}`);
  await rejects(change("goal = E' \\t'"), "initiative_goal");
  await rejects(change("owner_kind = 'system'"), "initiative_owner_kind");
  await rejects(change("owner_kind = 'agent'"), "initiative_owner");
  await rejects(change("version = 0"), "initiative_version");
  const unlink = (id: string) =>
    pool.query(
      "update initiative_outcome set linked=false, version=version+1 where outcome_id=$1",
      [id],
    );
  await rejects(unlink(home), "initiative_home_linked");
  await unlink(delivery);
  await expect(
    pool.query(
      "insert into initiative_outcome(initiative_id,outcome_id) select id,$1 from initiative",
      [delivery],
    ),
  ).rejects.toMatchObject({ code: "23505" });
  const links = await pool.query(
    `select i.version, l.linked, l.version as link_version from initiative i
      join initiative_outcome l on i.id=l.initiative_id order by l.linked desc`,
  );
  expect(links.rows).toEqual([
    { version: 1, linked: true, link_version: 1 },
    { version: 1, linked: false, link_version: 2 },
  ]);
});

test("withdrawing and reinstating an initiative preserves links, membership and decisions", async () => {
  const { workspace, initiative, task, owner } = await setup();
  const { pool } = workspace;
  await pool.query(
    `with member as (
       insert into required_task(initiative_id, task_id, origin)
       values ($1, $2, 'initial') returning id
     ) insert into scope_decision(required_task_id, version, action, actor_id)
       select id, 1, 'initial', $3 from member`,
    [initiative, task.id, owner],
  );
  const scope = async () => ({
    links: (
      await pool.query("select * from initiative_outcome order by outcome_id")
    ).rows,
    members: (await pool.query("select * from required_task")).rows,
    decisions: (await pool.query("select * from scope_decision")).rows,
  });
  const before = await scope();
  const plan = (await pool.query("select * from initiative")).rows[0];
  expect(plan).toMatchObject({ withdrawn: false, version: 1 });
  await expect(
    pool.query("update initiative set withdrawn = null"),
  ).rejects.toMatchObject({ code: "23502", column: "withdrawn" });
  for (const [withdrawn, version] of [
    [true, 2],
    [false, 3],
  ] as const) {
    await pool.query(
      "update initiative set withdrawn = $1, version = $2 where id = $3",
      [withdrawn, version, initiative],
    );
    expect((await pool.query("select * from initiative")).rows).toEqual([
      { ...plan, withdrawn, version },
    ]);
    expect(await scope()).toEqual(before);
  }
});

test("a task has one parent per membership and one included milestone per outcome", async () => {
  const { workspace, task, home, delivery, initiative, owner } = await setup();
  const { pool } = workspace;
  const first = randomUUID();
  const second = randomUUID();
  const other = randomUUID();
  await pool.query(
    `insert into milestone(id,outcome_id,name,target_on) values
     ($1,$4,'First',current_date), ($2,$4,'Second',current_date), ($3,$5,'Other',current_date)`,
    [first, second, other, delivery, home],
  );
  type Id = string | null;
  const add = (plan: Id, milestone: Id, outcome: Id) =>
    pool.query(
      `insert into required_task(initiative_id,milestone_id,outcome_id,task_id,origin)
       values ($1,$2,$3,$4,'added') returning id`,
      [plan, milestone, outcome, task.id],
    );
  for (const [plan, stage, outcome] of [
    [null, null, null],
    [initiative, first, delivery],
    [null, first, null],
    [initiative, null, delivery],
  ] as const) {
    await rejects(add(plan, stage, outcome), "required_task_parent");
  }
  await expect(add(randomUUID(), null, null)).rejects.toMatchObject({
    code: "23503",
  });
  await rejects(add(null, first, home), "required_task_milestone");
  await add(initiative, null, null);
  await rejects(add(initiative, null, null), "required_task_initiative_task");
  const member = (await add(null, first, delivery)).rows[0].id;
  await add(null, other, home);
  await rejects(
    add(null, second, delivery),
    "required_task_included_milestone",
  );
  const record = (id: string, version: number, action: string) =>
    pool.query(
      "insert into scope_decision(required_task_id,version,action,actor_id) values ($1,$2,$3,$4)",
      [id, version, action, owner],
    );
  await expect(record(randomUUID(), 1, "add")).rejects.toMatchObject({
    code: "23503",
  });
  await rejects(record(member, 1, "restore"), "scope_decision_action");
  await record(member, 1, "add");
  await expect(record(member, 1, "add")).rejects.toMatchObject({
    code: "23505",
  });
  await pool.query(
    "update required_task set included=false, version=2 where id=$1",
    [member],
  );
  await record(member, 2, "exclude");
  await rejects(add(null, first, delivery), "required_task_milestone_task");
  await add(null, second, delivery);
  const memberships = await pool.query(
    "select origin, included, version from required_task order by version desc",
  );
  expect(memberships.rows).toEqual([
    { origin: "added", included: false, version: 2 },
    ...Array(3).fill({ origin: "added", included: true, version: 1 }),
  ]);
});

test("task edits, moves and archiving preserve decisions until their task or parent is purged", async () => {
  const { workspace, owner, live, old, home, delivery, task, initiative } =
    await setup();
  const { pool, admin } = workspace;
  const leaving = await newTask(workspace, admin, {
    teamId: old.id,
    outcomeId: delivery,
    title: "Remove",
  });
  await pool.query(
    `with stage as (
       insert into milestone(outcome_id,name,target_on) values ($1,'Open',current_date) returning id
     ), members as (
       insert into required_task(initiative_id,milestone_id,outcome_id,task_id,origin)
       select $2::uuid,null::uuid,null::uuid,$3::uuid,'initial'
       union all select $2,null,null,$4,'initial'
       union all select null,id,$1,$3,'initial' from stage returning id
     ) insert into scope_decision(required_task_id,version,action,actor_id)
       select id,1,'initial',$5 from members`,
    [delivery, initiative, task.id, leaving.id, owner],
  );
  const decisions = async () =>
    (
      await pool.query(
        `select d.*, m.task_id, m.initiative_id, m.milestone_id, m.included, m.origin,
                m.version as current_version
         from scope_decision d join required_task m on d.required_task_id=m.id order by m.id`,
      )
    ).rows;
  const before = await decisions();
  expect(before).toHaveLength(3);
  written(
    await patchTask(workspace, admin, task.id, {
      teamId: live.id,
      outcomeId: home,
    }),
  );
  const statusId = await statusIdOf(workspace, live.key, "completed");
  written(
    await patchTask(workspace, admin, task.id, { title: "Ready", statusId }),
  );
  for (const action of ["archive", "restore"] as const) {
    const sent = await taskAction(workspace, admin, task.id, action);
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body).toMatchObject({
      archivedAt: action === "archive" ? expect.any(String) : null,
    });
    expect(await decisions()).toEqual(before);
  }
  await purge(pool, old.id);
  expect(await readTask(workspace, admin, task.id)).toMatchObject({
    title: "Ready",
    projectId: live.id,
    outcomeId: home,
    statusId,
  });
  expect(await decisions()).toEqual(
    before.filter(
      (row) => row.task_id === task.id && row.initiative_id === initiative,
    ),
  );
  expect(
    (await pool.query("select outcome_id from initiative_outcome")).rows,
  ).toEqual([{ outcome_id: home }]);
  await purge(pool, live.id);
  expect(await decisions()).toEqual([]);
  for (const table of [
    "initiative",
    "initiative_outcome",
    "milestone",
    "required_task",
    "scope_decision",
  ]) {
    expect((await pool.query(`select from ${table}`)).rows).toEqual([]);
  }
});

test("purging a team clears only saved places that name it or its projects", async () => {
  const { workspace, owner, live, old, home, delivery, initiative } =
    await setup();
  const { pool, admin } = workspace;
  const grace = await createProject(workspace, admin, "GRACE");
  const shared = result(
    await outcomes(workspace, admin).create({
      name: "Shared",
      leadTeamId: live.id,
      teamIds: [old.id],
    }),
    201,
  ).id;
  const withdrawn = randomUUID();
  const unlinked = randomUUID();
  const milestone = randomUUID();
  await pool.query(
    `with plans as (
       insert into initiative(id,name,goal,owner_id,owner_kind,target_on,home_outcome_id,withdrawn)
       select id,'Later','Ship',$2,'human',current_date,$3,id=$4 from unnest($1::uuid[]) id returning id
     ) insert into initiative_outcome(initiative_id,outcome_id,linked)
       select id,$3,true from plans union all select $5,$6,false`,
    [[withdrawn, unlinked], owner, home, withdrawn, unlinked, shared],
  );
  await pool.query(
    "insert into milestone(id,outcome_id,name,target_on) values ($1,$2,'Open',current_date)",
    [milestone, home],
  );
  await pool.query(
    `update project set deleted_at=now(), deletion_deadline=now()+interval '30 days',
     deletion_generation=1 where id=$1`,
    [grace.id],
  );
  const cleared = new Set<string>();
  const members: object[] = [];
  for (const [team, outcome, clears] of [
    [old.id, shared, true],
    [live.id, delivery, true],
    [old.id, delivery, true],
    [live.id, home, false],
    [grace.id, home, false],
    [null, null, false],
  ] as const)
    for (const included of [true, false]) {
      const { id } = await newTask(workspace, admin, {
        teamId: live.id,
        title: "Stay",
      });
      if (clears) cleared.add(id);
      for (const parent of [
        { initiative_id: initiative },
        { initiative_id: withdrawn },
        { initiative_id: unlinked },
        { milestone_id: milestone, outcome_id: home },
      ])
        members.push({
          ...parent,
          id: randomUUID(),
          task_id: id,
          origin: "initial",
          included,
          version: included ? 1 : 2,
          last_team_id: team,
          last_outcome_id: outcome,
        });
    }
  await pool.query(
    `with members as (
       insert into required_task select * from jsonb_populate_recordset(null::required_task,$1)
       returning id,version
     ) insert into scope_decision(required_task_id,version,action,actor_id)
       select id,v,case v when 1 then 'initial' else 'exclude' end,$2
       from members, generate_series(1,version) v`,
    [JSON.stringify(members), owner],
  );
  const scope = async () => ({
    plans: (await pool.query("select * from initiative order by id")).rows,
    members: (await pool.query("select * from required_task order by id")).rows,
    decisions: (
      await pool.query(
        "select * from scope_decision order by required_task_id, version",
      )
    ).rows,
  });
  const before = await scope();
  expect(before.members).toHaveLength(48);
  await purge(pool, old.id);
  expect(
    (
      await pool.query(
        "select id from project where removal_finished_at is not null",
      )
    ).rows,
  ).toEqual([{ id: old.id }]);
  expect(await scope()).toEqual({
    ...before,
    members: before.members.map((row) =>
      cleared.has(row.task_id)
        ? { ...row, last_team_id: null, last_outcome_id: null }
        : row,
    ),
  });
});
