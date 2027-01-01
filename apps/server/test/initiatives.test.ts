import { randomUUID } from "node:crypto";
import { InitiativeList } from "@resolay/schema";
import { expect, test } from "vitest";
import { runAdminCommand } from "./admin-run.ts";
import { send } from "./client.ts";
import { addAgent, createProject, personalToken } from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import { act, person, refused, taskAction } from "./task-fixtures.ts";

const leaveTeam = (w: Awaited<ReturnType<typeof planningWorld>>) =>
  act(
    w.workspace,
    w.workspace.admin,
    "DELETE",
    `/api/v1/teams/ENG/members/${w.miaId}`,
  );

test("a person and an agent create initiatives, and every reader of the home gets the same objects", async () => {
  const w = await planningWorld();
  const empty = await w.list(w.mia);
  expect(empty.body).toEqual({
    data: [],
    nextCursor: null,
    etag: empty.headers.get("ETag"),
  });

  const byMia = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "first"),
    201,
  );
  const { taskIds, ...fields } = w.body;
  expect(byMia).toEqual({
    ...fields,
    id: byMia.id,
    homeOutcomeId: w.home,
    ownerNeedsReassignment: false,
    withdrawn: false,
    etag: byMia.etag,
  });
  const byCoder = initiativeOf(
    await w.create(w.coder, await w.setTag(w.coder), "second", {
      ownerId: w.coderId,
      taskIds: [w.tasks.mail, w.tasks.mail],
    }),
    201,
  );

  for (const as of [w.mia, w.coder, w.lou]) {
    const { data } = InitiativeList.parse((await w.list(as)).body);
    expect(data).toEqual([byCoder, byMia]);
    for (const item of data)
      expect(initiativeOf(await w.get(as, item.id), 200)).toEqual(item);
  }
  const all = InitiativeList.parse((await w.list(w.mia)).body);
  const page = async (query: string) =>
    (await send(w.workspace.app, "GET", `${w.path()}?${query}`, { as: w.mia }))
      .body;
  const first = InitiativeList.parse(await page("limit=1"));
  expect(first).toMatchObject({ data: [byCoder], etag: all.etag });
  expect(await page(`limit=1&cursor=${first.nextCursor}`)).toEqual({
    data: [byMia],
    nextCursor: null,
    etag: all.etag,
  });
  const { rows } = await w.workspace.pool.query(
    `select initiative_id, task_id, origin, included, last_team_id, last_outcome_id, action, actor_id
     from required_task join scope_decision on required_task_id = required_task.id order by initiative_id, task_id`,
  );
  const selected = (initiative: string, task: string, actor: string) => ({
    initiative_id: initiative,
    task_id: task,
    origin: "initial",
    included: true,
    last_team_id: w.eng.id,
    last_outcome_id: w.home,
    action: "initial",
    actor_id: actor,
  });
  expect(rows).toEqual([
    ...taskIds.map((id) => selected(byMia.id, id, w.miaId)),
    selected(byCoder.id, w.tasks.mail, w.coderId),
  ]);
});

test("of two creations at once with the same set tag one wins and the other gets 412", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [first, second] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.create(w.mia, tag, "mia"),
    () => w.create(w.coder, tag, "coder"),
  );
  initiativeOf(first, 201);
  expect(refused(second, "precondition-failed")).not.toHaveProperty("version");
  expect(await w.count()).toBe(1);
});

test("creating again with a new key and the old set tag gets 412", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  initiativeOf(await w.create(w.mia, tag, "lost"), 201);
  refused(await w.create(w.mia, tag, "again"), "precondition-failed");
  expect(await w.count()).toBe(1);
});

test("a replay answers the initiative as it is now and never writes again", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const create = () => w.create(w.mia, tag, "same");
  const first = initiativeOf(await create(), 201);
  await w.workspace.pool.query(
    "update initiative set name = 'Renamed', version = version + 1",
  );
  const again = await create();
  expect(again.headers.get("Idempotency-Replayed")).toBe("true");
  const replayed = initiativeOf(again, 201);
  expect(replayed).toEqual({ ...first, name: "Renamed", etag: replayed.etag });
  expect(replayed.etag).not.toBe(first.etag);
  expect(replayed).toEqual(initiativeOf(await w.get(w.mia, first.id), 200));
  refused(
    await w.create(w.mia, tag, "same", { name: "Other" }),
    "idempotency-key-reused",
  );
  refused(
    await w.create(w.mia, await w.setTag(w.mia), "same"),
    "idempotency-key-reused",
  );
  const readOnly = await personalToken(w.workspace, w.mia, ["read"]);
  refused(await w.create(readOnly, tag, "same"), "forbidden");
  expect(await w.count()).toBe(1);
});

test("a replay after the caller lost access gets the 404 of an unknown project", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const { id } = initiativeOf(await w.create(w.mia, tag, "key"), 201);
  await leaveTeam(w);
  const replay = await w.create(w.mia, tag, "key");
  const unknown = await w.create(w.mia, tag, "new", {}, randomUUID());
  expect(refused(replay, "not-found")).toEqual(refused(unknown, "not-found"));
  expect(replay.headers.has("Idempotency-Replayed")).toBe(false);
  refused(await w.get(w.mia, id), "not-found");
  refused(await w.list(w.mia), "not-found");
});

test("after mark-restored every earlier tag gets 412, even with a remembered key", async () => {
  const w = await planningWorld();
  const before = await w.setTag(w.mia);
  const saved = initiativeOf(await w.create(w.mia, before, "key"), 201);
  const current = await w.setTag(w.mia);
  expect(await runAdminCommand(w.workspace.url, ["mark-restored"])).toMatch(
    /^Marked the database as restored\./,
  );
  for (const [tag, key] of [
    [before, "key"],
    [current, "fresh"],
  ] as const)
    refused(await w.create(w.mia, tag, key), "precondition-failed");
  expect(await w.count()).toBe(1);
  const now = initiativeOf(await w.get(w.mia, saved.id), 200);
  expect(now).toEqual({ ...saved, etag: now.etag });
  expect(now.etag).not.toBe(saved.etag);
  initiativeOf(await w.create(w.mia, await w.setTag(w.mia), "key2"), 201);
});

test("restoring a team, a project or a task keeps every tag", async () => {
  const w = await planningWorld();
  const { workspace } = w;
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "key"),
    201,
  );
  const tags = async () => [
    await w.setTag(w.mia),
    (await w.get(w.mia, id)).headers.get("ETag"),
  ];
  const before = await tags();
  await w.projects.archive(w.home);
  await w.projects.restore(w.home);
  await taskAction(workspace, w.mia, w.tasks.sign, "archive");
  await taskAction(workspace, w.mia, w.tasks.sign, "restore");
  const setDeletion = (deletedAt: string, deadline: string) =>
    workspace.pool.query(
      `update project set deleted_at = ${deletedAt}, deletion_deadline = ${deadline}, deletion_generation = deletion_generation + 1`,
    );
  await setDeletion("now()", "now() + interval '30 days'");
  refused(await w.list(w.mia), "not-found");
  await setDeletion("null", "null");
  expect(await tags()).toEqual(before);
});

test("a hidden, foreign or unknown task, owner or home gets one 404 without a hint", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const system = await w.workspace.pool.query(
    "select id from actor where kind = 'system'",
  );
  const unknown = randomUUID();
  const answers = [];
  for (const [change, home] of [
    [{}, unknown],
    [{ ownerId: unknown }, w.home],
    [{ ownerId: system.rows[0].id }, w.home],
    [{ taskIds: [w.tasks.sign, unknown] }, w.home],
    [{ taskIds: [w.tasks.sign, w.tasks.hidden] }, w.home],
    [{ taskIds: [w.tasks.sign, w.tasks.foreign] }, w.home],
  ] as const)
    answers.push(
      refused(
        await w.create(w.mia, tag, randomUUID(), change, home),
        "not-found",
      ),
    );
  expect(new Set(answers.map((body) => JSON.stringify(body))).size).toBe(1);
  expect(await w.count()).toBe(0);
  initiativeOf(
    await w.create(w.lou, tag, "lou", { taskIds: [w.tasks.hidden] }),
    201,
  );
});

test("a creation that names a hidden task gets its 404 while that task is locked", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const gate = await heldTransaction(w.workspace);
  const taskIds = [w.tasks.hidden];
  await gate.query("select from task where id = $1 for update", taskIds);
  const creation = w.create(w.mia, tag, "key", { taskIds });
  settledBeforeTeardown(creation);
  await expect(
    untilWaitingOnALock(w.workspace, {
      waiters: [creation],
      blockedBy: gate.pid,
    }),
  ).rejects.toThrow("finished without waiting");
  refused(await creation, "not-found");
});

test("an edit of a hidden initiative gets its 404 while its team is locked", async () => {
  const w = await planningWorld();
  const sent = await w.create(w.mia, await w.setTag(w.mia), "key");
  const item = initiativeOf(sent, 201);
  await leaveTeam(w);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from project where id = $1 for update", [w.eng.id]);
  const edit = w.edit(w.mia, item, { name: "Renamed" });
  settledBeforeTeardown(edit);
  await expect(
    untilWaitingOnALock(w.workspace, { waiters: [edit], blockedBy: gate.pid }),
  ).rejects.toThrow("finished without waiting");
  refused(await edit, "not-found");
});

test.each([
  ["leaves the project", "update task set outcome_id = null where id = $1"],
  [
    "moves to a hidden team",
    `with place as (insert into task_alias (project_id, number, task_id) select project_id, 99, $1 from task where title = 'Hidden')
     update task set (project_id, status_id, number) = (select project_id, status_id, 99 from task where title = 'Hidden') where id = $1`,
  ],
])("a waiting creation is refused when its task %s", async (_, change) => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const gate = await heldTransaction(w.workspace);
  await gate.query(change, [w.tasks.sign]);
  const creation = w.create(w.mia, tag, "key");
  settledBeforeTeardown(creation);
  await untilWaitingOnALock(w.workspace, {
    waiters: [creation],
    blockedBy: gate.pid,
  });
  await gate.end("COMMIT");
  refused(await creation, "not-found");
});

test("an archived home, an archived task and an ineligible owner get 422", async () => {
  const w = await planningWorld();
  const { workspace } = w;
  const tag = await w.setTag(w.mia);
  const create = (change: object = {}) =>
    w.create(w.mia, tag, randomUUID(), change);

  const zoe = await person(workspace, "zoe");
  await createProject(workspace, zoe.credentials, "OPEN");
  const outsider = await addAgent(workspace, "outsider");
  for (const { id } of [zoe, outsider])
    refused(await create({ ownerId: id }), "actor-not-member");
  await taskAction(workspace, w.mia, w.tasks.mail, "archive");
  refused(await create(), "task-archived");
  await w.projects.archive(w.home);
  refused(await create({ taskIds: [w.tasks.sign] }), "outcome-archived");
  expect(await w.count()).toBe(0);
});

test("a public team makes any active person eligible as owner, and no agent", async () => {
  const w = await planningWorld();
  const { workspace } = w;
  await act(workspace, workspace.admin, "PATCH", "/api/v1/teams/ENG", {
    visibility: "public",
  });
  const zoe = await person(workspace, "zoe");
  const outsider = await addAgent(workspace, "outsider");
  const tag = await w.setTag(w.mia);
  refused(
    await w.create(w.mia, tag, "agent", { ownerId: outsider.id }),
    "actor-not-member",
  );
  const item = initiativeOf(
    await w.create(w.mia, tag, "person", { ownerId: zoe.id }),
    201,
  );
  expect(item.ownerNeedsReassignment).toBe(false);
  initiativeOf(await w.get(zoe.credentials, item.id), 200);
});

test.each([
  [
    "a deactivated person",
    "miaId",
    "update actor set deactivated_at = now() where id = $1",
  ],
  [
    "an agent that left a public team",
    "coderId",
    "with opened as (update project set visibility = 'public') delete from project_member where actor_id = $1",
  ],
] as const)("%s is flagged as owner", async (_, owner, change) => {
  const w = await planningWorld();
  const tag = await w.setTag(w.lou);
  const sent = await w.create(w.lou, tag, "key", { ownerId: w[owner] });
  const { id, ownerNeedsReassignment } = initiativeOf(sent, 201);
  expect(ownerNeedsReassignment).toBe(false);
  await w.workspace.pool.query(change, [w[owner]]);
  const now = initiativeOf(await w.get(w.lou, id), 200);
  expect(now.ownerNeedsReassignment).toBe(true);
});

test("a departed owner is kept and flagged from the teams that each reader sees", async () => {
  const w = await planningWorld();
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "key", { ownerId: w.louId }),
    201,
  );
  await act(
    w.workspace,
    w.workspace.admin,
    "DELETE",
    `/api/v1/teams/ENG/members/${w.louId}`,
  );
  const seen = async (as: typeof w.mia) =>
    initiativeOf(await w.get(as, id), 200);
  expect(await seen(w.mia)).toMatchObject({
    ownerId: w.louId,
    ownerNeedsReassignment: true,
  });
  expect((await seen(w.lou)).ownerNeedsReassignment).toBe(false);
});

test("a failure after the first insert leaves no row and no remembered key", async () => {
  const w = await planningWorld();
  const { pool } = w.workspace;
  await pool.query(`
    create function refuse_decision() returns trigger language plpgsql as $$
    begin
      if exists (select from initiative) then raise 'refused after the first insert'; end if;
      return new;
    end $$;
    create trigger refuse_decision before insert on scope_decision
      for each row execute function refuse_decision()`);
  const tag = await w.setTag(w.mia);
  const create = () => w.create(w.mia, tag, "key");
  refused(await create(), "internal");
  const { rows } = await pool.query(
    `select (select count(*)::int from initiative) + (select count(*)::int from initiative_outcome)
       + (select count(*)::int from required_task) + (select count(*)::int from scope_decision) as stored`,
  );
  expect(rows).toEqual([{ stored: 0 }]);
  await pool.query("drop trigger refuse_decision on scope_decision");
  const saved = await create();
  initiativeOf(saved, 201);
  expect(saved.headers.has("Idempotency-Replayed")).toBe(false);
});

test("creation needs a key and the unchanged set tag, and a name and goal that are not blank", async () => {
  const w = await planningWorld();
  const tag = await w.setTag(w.mia);
  const key = { "Idempotency-Key": "key" };
  for (const headers of [
    { "If-Match": tag },
    key,
    { ...key, "If-Match": "*" },
    { ...key, "If-Match": tag.slice(1, -1) },
    { "Idempotency-Key": "schlüssel", "If-Match": tag },
  ]) {
    const sent = await send(w.workspace.app, "POST", w.path(), {
      as: w.mia,
      body: w.body,
      headers: headers as Record<string, string>,
    });
    expect(refused(sent, "validation")).toMatchObject({
      errors: [{ in: "header" }],
    });
  }
  for (const change of [
    { name: " \u0085" },
    { goal: "\n\u3000\u0085" },
    { taskIds: [] },
    { targetOn: "0000-01-01" },
    { withdrawn: true },
  ])
    refused(await w.create(w.mia, tag, "key", change), "validation");
  expect(await w.count()).toBe(0);
});
