import { randomUUID } from "node:crypto";
import { scopesHeldBy, type UpdateTask } from "@resolay/schema";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { database, type Transaction } from "../src/db/client.ts";
import { updateTask } from "../src/db/tasks.ts";
import { findUserRow, toUser } from "../src/db/users.ts";
import type { NewEvent } from "../src/events/log.ts";
import type { Caller } from "../src/http/caller.ts";
import { transactRefusable } from "../src/http/idempotency.ts";
import {
  adminId,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  refused,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const owner = await adminId(workspace);
  const a = (await createProject(workspace, admin, "ATEAM")).id;
  const b = (await createProject(workspace, admin, "BTEAM")).id;
  const project = async (name: string, leadTeamId = a, teamIds = [b]) =>
    result(
      await outcomes(workspace, admin).create({ name, leadTeamId, teamIds }),
      201,
    ).id;
  const x = await project("X");
  const y = await project("Y");
  const plan = async (home: string, ...linked: string[]) => {
    const id = randomUUID();
    await pool.query(
      `with plan as (
         insert into initiative(id, name, goal, owner_id, owner_kind, target_on, home_outcome_id)
         values ($1, 'Pilot', 'Open registration', $2, 'human', current_date, $3) returning id
       ) insert into initiative_outcome(initiative_id, outcome_id)
         select id, unnest($4::uuid[]) from plan`,
      [id, owner, home, [home, ...linked]],
    );
    return id;
  };
  const initiative = await plan(x, y);
  const add = (title: string, rest: object = {}) =>
    newTask(workspace, admin, { projectId: a, outcomeId: x, title, ...rest });
  const require = async (
    taskId: string,
    parent: { initiative?: string; milestone?: string } = { initiative },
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
  const saved = async (...ids: string[]) => {
    const { rows } = await pool.query<{ id: string; place: unknown }>(
      "select id, jsonb_build_array(last_team_id, last_outcome_id) as place from required_task",
    );
    const places = new Map(rows.map(({ id, place }) => [id, place]));
    return ids.map((id) => places.get(id));
  };
  const patch = (taskId: string, body: object, headers = {}) =>
    patchTask(workspace, admin, taskId, { ...body }, headers);
  const user = await findUserRow(database(pool), owner);
  if (!user) throw new Error("Expected the admin");
  const caller: Caller = {
    actor: toUser(user),
    owner: user.owner,
    authority: "full",
    scopes: scopesHeldBy("admin"),
    credential: { kind: "token" },
  };
  const inOneWrite = (
    work: (
      tx: Transaction,
      write: (on: Transaction, body: UpdateTask) => Promise<NewEvent[]>,
    ) => Promise<NewEvent[]>,
    taskId: Parameters<typeof updateTask>[2],
  ) =>
    transactRefusable(database(pool), async (tx) => ({
      result: null,
      events: await work(tx, async (on, body) => {
        const done = await updateTask(on, caller, taskId, body, null);
        if ("refusal" in done) throw new Error(done.refusal.problem);
        return done.events;
      }),
    }));
  return {
    ...{ workspace, pool, owner, a, b, x, y, initiative },
    ...{ project, plan, add, require, saved, patch, inOneWrite },
  };
}

const nowhere = [null, null];

async function membershipStatements(work: () => Promise<unknown>) {
  const query = vi.spyOn(pg.Client.prototype, "query");
  try {
    await work();
    return query.mock.calls.filter(([sent]: unknown[]) =>
      JSON.stringify(sent).includes("required_task"),
    ).length;
  } finally {
    query.mockRestore();
  }
}

test("a move saves the new Team and Project on the task's membership", async () => {
  const { b, y, add, require, saved, patch } = await setup();
  const task = await add("Move");
  const member = await require(task.id);
  expect(await saved(member)).toEqual([nowhere]);
  written(await patch(task.id, { projectId: b, outcomeId: y }));
  expect(await saved(member)).toEqual([[b, y]]);
});

test("one Team move saves a parent and its sub-tasks in one statement", async () => {
  const { b, x, add, require, saved, patch } = await setup();
  const parent = await add("Parent");
  const children = [
    await add("First", { parentId: parent.id }),
    await add("Second", { parentId: parent.id }),
  ];
  const members: string[] = [];
  for (const { id } of [parent, ...children]) members.push(await require(id));
  const statements = await membershipStatements(async () =>
    written(await patch(parent.id, { projectId: b })),
  );
  expect(await saved(...members)).toEqual([
    [b, x],
    [b, x],
    [b, x],
  ]);
  expect(statements).toBe(1);
});

test("a task that leaves every Project keeps the place it left", async () => {
  const { a, x, add, require, saved, patch } = await setup();
  const task = await add("Leave");
  const member = await require(task.id);
  written(await patch(task.id, { outcomeId: null }));
  expect(await saved(member)).toEqual([[a, x]]);
});

test("a Team move that drops the Project keeps the Team and Project it left", async () => {
  const { workspace, a, x, add, require, saved, patch } = await setup();
  const c = (await createProject(workspace, workspace.admin, "CTEAM")).id;
  const task = await add("Leave both");
  const member = await require(task.id);
  expect(task).toMatchObject({ projectId: a, outcomeId: x });
  expect(await saved(member)).toEqual([nowhere]);
  const moved = written(await patch(task.id, { projectId: c })).task;
  expect(moved).toMatchObject({ projectId: c, outcomeId: null });
  expect(await saved(member)).toEqual([[a, x]]);
});

test("excluded, withdrawn and hidden memberships save a move without a new decision", async () => {
  const at = await setup();
  const { workspace, pool, owner, a, y, plan, add, require, saved } = at;
  const alice = await person(workspace, "alice");
  for (const key of ["ATEAM", "BTEAM"])
    await setMember(workspace, key, alice.id);
  const secret = (await createProject(workspace, workspace.admin, "SECRET")).id;
  const hidden = await plan(await at.project("Hidden", secret, []), y);
  const withdrawn = await plan(at.x, y);
  await pool.query("update initiative set withdrawn = true where id = $1", [
    withdrawn,
  ]);
  const milestone = randomUUID();
  await pool.query(
    "insert into milestone(id, outcome_id, name, target_on) values ($1, $2, 'Open', current_date)",
    [milestone, y],
  );
  const task = await add("Scoped");
  const excluded = await require(task.id, { milestone });
  await pool.query(
    `with changed as (
       update required_task set included = false, version = 2 where id = $1 returning id, version
     ) insert into scope_decision(required_task_id, version, action, actor_id)
       select id, version, 'exclude', $2 from changed`,
    [excluded, owner],
  );
  const members = [
    excluded,
    await require(task.id, { initiative: withdrawn }),
    await require(task.id, { initiative: hidden }),
  ];
  const scope = async () => [
    (
      await pool.query(
        "select id, included, version from required_task order by id",
      )
    ).rows,
    (
      await pool.query(
        "select * from scope_decision order by required_task_id, version",
      )
    ).rows,
  ];
  const before = await scope();
  written(
    await patchTask(workspace, alice.credentials, task.id, { outcomeId: y }),
  );
  expect(await saved(...members)).toEqual([
    [a, y],
    [a, y],
    [a, y],
  ]);
  expect(await scope()).toEqual(before);
});

test("a place that one transaction enters and leaves is never saved", async () => {
  const { a, x, y, add, require, saved, inOneWrite } = await setup();
  const task = await add("Pass through");
  const outside = await add("Start outside", { outcomeId: null });
  const members = [await require(task.id), await require(outside.id)];
  for (const { id } of [task, outside])
    await inOneWrite(async (tx, write) => {
      const entered = await write(tx, { outcomeId: y });
      await tx.execute(sql`set constraints all immediate`);
      return [...entered, ...(await write(tx, { outcomeId: null }))];
    }, id);
  expect(await saved(...members)).toEqual([[a, x], nowhere]);
});

test("a rolled back savepoint leaves the place kept before it", async () => {
  const { a, y, add, require, saved, inOneWrite } = await setup();
  const task = await add("Partly undone");
  const member = await require(task.id);
  const undone = new Error("undone");
  await inOneWrite(async (tx, write) => {
    const kept = await write(tx, { outcomeId: y });
    const attempt = tx.transaction(async (inner) => {
      await write(inner, { outcomeId: null });
      throw undone;
    });
    await expect(attempt).rejects.toBe(undone);
    return kept;
  }, task.id);
  expect(await saved(member)).toEqual([[a, y]]);
});

test("a Project change that waits for a Team move saves the final place", async () => {
  const { workspace, b, y, add, require, saved, patch } = await setup();
  const task = await add("Contended");
  const member = await require(task.id);
  const gate = await heldTransaction(workspace);
  await gate.query("select id from task where id = $1 for update", [task.id]);
  const sent = await runInLockOrder(
    workspace,
    gate,
    () => patch(task.id, { projectId: b }),
    () => patch(task.id, { outcomeId: y }),
  );
  for (const answer of sent) written(answer);
  expect(await saved(member)).toEqual([[b, y]]);
});

test("memberships are locked in id order", async () => {
  const { workspace, pool, b, x, add, require, saved, patch } = await setup();
  const parent = await add("Parent");
  const child = await add("Child", { parentId: parent.id });
  const [low = "", high = ""] = [randomUUID(), randomUUID()].sort();
  await require(parent.id, undefined, high);
  await require(child.id, undefined, low);
  const gate = await heldTransaction(workspace);
  await gate.query("select id from required_task where id = $1 for update", [
    low,
  ]);
  const move = patch(parent.id, { projectId: b });
  settledBeforeTeardown(move);
  await untilWaitingOnALock(workspace, {
    waiters: [move],
    blockedBy: gate.pid,
  });
  const free = await pool.query(
    "select id from required_task for update skip locked",
  );
  expect(free.rows).toEqual([{ id: high }]);
  await gate.end("COMMIT");
  written(await move);
  expect(await saved(low, high)).toEqual([
    [b, x],
    [b, x],
  ]);
});

test("an unlinked Project, a title, a refusal and a rollback keep the saved place", async () => {
  const at = await setup();
  const { a, b, y, add, require, saved, patch, inOneWrite } = at;
  const task = await add("Stay");
  const member = await require(task.id);
  const unlinked = await at.project("Unlinked");
  written(await patch(task.id, { outcomeId: y }));
  expect(await saved(member)).toEqual([[a, y]]);
  written(await patch(task.id, { outcomeId: unlinked }));
  expect(await saved(member)).toEqual([[a, y]]);
  const statements = await membershipStatements(async () =>
    written(await patch(task.id, { title: "Renamed" })),
  );
  expect(statements).toBe(0);
  const back = { projectId: b, outcomeId: at.x };
  refused(
    await patch(task.id, back, { "If-Match": '"1"' }),
    "precondition-failed",
  );
  const undone = new Error("undone");
  const attempt = inOneWrite(async (tx, write) => {
    await write(tx, back);
    throw undone;
  }, task.id);
  await expect(attempt).rejects.toBe(undone);
  expect(await saved(member)).toEqual([[a, y]]);
});
