import { randomUUID } from "node:crypto";
import { OutcomeId } from "@resolay/schema";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { changeContributor } from "../src/db/initiative-links.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { adminId, createProject, setUpWorkspace } from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { newTask, patchTask, written } from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const db = database(pool);
  const owner = await adminId(workspace);
  const a = (await createProject(workspace, admin, "ATEAM")).id;
  const b = (await createProject(workspace, admin, "BTEAM")).id;
  const project = async (name: string, leadTeamId = a, teamIds = [b]) =>
    result(
      await outcomes(workspace, admin).create({ name, leadTeamId, teamIds }),
      201,
    ).id;
  const home = await project("Home");
  const other = await project("Other");
  const plan = async (linked: string[] = [], withdrawn = false) => {
    const id = randomUUID();
    await pool.query(
      `with plan as (
         insert into initiative(id, name, goal, owner_id, owner_kind, target_on, home_outcome_id, withdrawn)
         values ($1, 'Pilot', 'Open registration', $2, 'human', current_date, $3, $5) returning id
       ) insert into initiative_outcome(initiative_id, outcome_id)
         select id, unnest($4::uuid[]) from plan`,
      [id, owner, home, [home, ...linked], withdrawn],
    );
    return id;
  };
  const require = async (
    taskId: string,
    parent: { initiative?: string; milestone?: string },
    id: string = randomUUID(),
  ) => {
    await pool.query(
      `with member as (
         insert into required_task(id, initiative_id, milestone_id, outcome_id, task_id, origin)
         values ($1, $2, $3, (select outcome_id from milestone where id = $3), $4, 'initial') returning id
       ) insert into scope_decision(required_task_id, version, action, actor_id)
         select id, 1, 'initial', $5 from member`,
      [id, parent.initiative, parent.milestone, taskId, owner],
    );
    return id;
  };
  const add = (title: string, rest: object = {}) =>
    newTask(workspace, admin, {
      ...{ projectId: a, outcomeId: other, title },
      ...rest,
    });
  const place = async (member: string) => {
    const { rows } = await pool.query(
      "select last_team_id, last_outcome_id from required_task where id = $1",
      [member],
    );
    return [rows[0].last_team_id, rows[0].last_outcome_id];
  };
  const links = async (initiativeId: string) =>
    (
      await pool.query(
        `select linked, version from initiative_outcome
         where initiative_id = $1 and outcome_id = $2`,
        [initiativeId, other],
      )
    ).rows;
  const change = (
    initiativeId: string,
    linked: boolean,
    outcomeId: string = other,
  ) =>
    db.transaction((tx) =>
      changeContributor(tx, {
        initiativeId,
        outcomeId: OutcomeId.parse(outcomeId),
        linked,
      }),
    );
  const stored = async () => {
    const rows: Record<string, object[]> = {};
    for (const name of [
      "initiative",
      "initiative_outcome",
      "required_task",
      "scope_decision",
    ])
      rows[name] = (
        await pool.query(
          `select to_jsonb(t) as row, xmin::text from ${name} t order by to_jsonb(t)::text`,
        )
      ).rows;
    return rows;
  };
  const move = async (taskId: string, body: object) =>
    written(await patchTask(workspace, admin, taskId, { ...body }));
  return {
    ...{ workspace, pool, db, owner, a, b, home, other, project },
    ...{ plan, require, add, place, links, change, stored, move },
  };
}

const nowhere = [null, null];

test("unlinking saves the place, which outside moves and a repeated unlink keep until a relink", async () => {
  const at = await setup();
  const { a, b, other, place, links, change, stored, move } = at;
  const initiative = await at.plan([other]);
  const task = await at.add("Stay");
  const member = await at.require(task.id, { initiative });
  expect(await place(member)).toEqual(nowhere);

  expect(await change(initiative, false)).toBe("changed");
  expect(await place(member)).toEqual([a, other]);
  expect(await links(initiative)).toEqual([{ linked: false, version: 2 }]);

  await move(task.id, { projectId: b });
  expect(await place(member)).toEqual([a, other]);
  const unlinked = await stored();
  expect(await change(initiative, false)).toBe("unchanged");
  expect(await stored()).toEqual(unlinked);

  expect(await change(initiative, true)).toBe("changed");
  expect(await place(member)).toEqual([b, other]);
  expect(await links(initiative)).toEqual([{ linked: true, version: 3 }]);
  const relinked = await stored();
  expect(await change(initiative, true)).toBe("unchanged");
  expect(await stored()).toEqual(relinked);
});

test("the first link of a project saves the place of a task already there", async () => {
  const at = await setup();
  const initiative = await at.plan();
  const task = await at.add("Early");
  const member = await at.require(task.id, { initiative });
  const before = await at.stored();
  expect(await at.change(initiative, false)).toBe("unchanged");
  expect(await at.stored()).toEqual(before);
  expect(await at.change(initiative, true)).toBe("changed");
  expect(await at.place(member)).toEqual([at.a, at.other]);
  expect(await at.links(initiative)).toEqual([{ linked: true, version: 1 }]);
});

test("a change saves excluded tasks and leaves every other membership and decision equal", async () => {
  const at = await setup();
  const { pool, owner, a, home, other, add, require, stored } = at;
  const initiative = await at.plan([other]);
  const elsewhere = await at.plan([other]);
  const milestone = randomUUID();
  await pool.query(
    "insert into milestone(id, outcome_id, name, target_on) values ($1, $2, 'Open', current_date)",
    [milestone, other],
  );
  const task = await add("Scoped");
  const excluded = await require(task.id, { initiative });
  await pool.query(
    `with changed as (
       update required_task set included = false, version = 2 where id = $1 returning id, version
     ) insert into scope_decision(required_task_id, version, action, actor_id)
       select id, version, 'exclude', $2 from changed`,
    [excluded, owner],
  );
  await require(task.id, { milestone });
  await require(task.id, { initiative: elsewhere });
  for (const outcomeId of [home, null])
    await require((await add("Outside", { outcomeId })).id, { initiative });
  const before = await stored();
  expect(await at.change(initiative, false)).toBe("changed");
  const after = await stored();
  const members = (rows: typeof before) =>
    new Map(
      (rows.required_task as { row: { id: string } }[]).map((entry) => [
        entry.row.id,
        entry,
      ]),
    );
  const [was, is] = [members(before), members(after)];
  expect(is.get(excluded)?.row).toEqual({
    ...was.get(excluded)?.row,
    last_team_id: a,
    last_outcome_id: other,
  });
  was.delete(excluded);
  is.delete(excluded);
  expect(was.size).toBe(4);
  expect(is).toEqual(was);
  expect(after.scope_decision).toEqual(before.scope_decision);
  expect(after.initiative).toEqual(before.initiative);
});

test("a home project, an absent row and a withdrawn initiative write nothing", async () => {
  const at = await setup();
  const { home, other, change } = at;
  const initiative = await at.plan([other]);
  const withdrawn = await at.plan([other], true);
  const task = await at.add("Stay");
  for (const id of [initiative, withdrawn])
    await at.require(task.id, { initiative: id });
  const before = await at.stored();
  for (const linked of [true, false]) {
    expect(await change(initiative, linked, home)).toBe("home");
    expect(await change(initiative, linked, randomUUID())).toBe("missing");
    expect(await change(randomUUID(), linked)).toBe("missing");
    expect(await change(withdrawn, linked)).toBe("missing");
  }
  expect(await at.stored()).toEqual(before);
});

test.each(["move", "unlink"] as const)(
  "a team move and an unlink keep the last place in scope when the %s is first",
  async (first) => {
    const at = await setup();
    const { workspace, a, b, other } = at;
    const initiative = await at.plan([other]);
    const task = await at.add("Contended");
    const member = await at.require(task.id, { initiative });
    const move = () => at.move(task.id, { projectId: b });
    const unlink = () => at.change(initiative, false);
    const gate = await heldTransaction(workspace);
    await gate.query("select pg_advisory_xact_lock(1, 0)");
    const [earlier, later] = first === "move" ? [move, unlink] : [unlink, move];
    await runInLockOrder<unknown>(workspace, gate, earlier, later);
    expect(await at.place(member)).toEqual([first === "move" ? b : a, other]);
    expect(await at.links(initiative)).toEqual([{ linked: false, version: 2 }]);
  },
);

test("a link waits for the lowest required task that the removal of its leading team holds", async () => {
  const at = await setup();
  const { workspace, pool, db } = at;
  const gone = (await createProject(workspace, workspace.admin, "GONE")).id;
  const contributor = await at.project("Leaving", gone, []);
  const initiative = await at.plan();
  const [low = "", high = ""] = [randomUUID(), randomUUID()].sort();
  for (const id of [high, low]) {
    const task = await at.add(id, { projectId: gone, outcomeId: contributor });
    await at.require(task.id, { initiative }, id);
  }
  await pool.query(
    `update project set deleted_at = now() - interval '31 days', deletion_generation = 1,
       deletion_deadline = now() - interval '1 day', removal_started_at = now() where id = $1`,
    [gone],
  );
  const gate = await heldTransaction(workspace);
  await gate.query("select id from required_task where id = $1 for update", [
    low,
  ]);
  const [, linked] = await runInLockOrder<unknown>(
    workspace,
    gate,
    () => purgeDueTeams(db),
    () => at.change(initiative, true, contributor),
  );
  expect(linked).toBe("changed");
  const finished = await pool.query(
    "select from project where id = $1 and removal_finished_at is not null",
    [gone],
  );
  expect(finished.rowCount).toBe(1);
});
