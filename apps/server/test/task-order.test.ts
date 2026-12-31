import fc from "fast-check";
import pg from "pg";
import { expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  taskAction,
  written,
} from "./task-fixtures.ts";
import { raceDeletion } from "./team-deletion-race.ts";

async function setup() {
  const w = await setUpWorkspace();
  const lead = (await person(w, "lead")).credentials;
  const team = await createProject(w, lead, "ENG");
  const create = async (title: string, priority = 1) =>
    (await newTask(w, lead, { projectId: team.id, title, priority })).id;
  const a = await create("First");
  const b = await create("Second", 2);
  const c = await create("Third");
  const move = (body: Record<string, unknown>, as: Credentials = lead) =>
    send(w.app, "PATCH", "/api/v1/teams/ENG/task-order", { as, body });
  const order = async (filter = "") =>
    (await listTasks(w, lead, `team=ENG&sort=manual${filter}`)).data.map(
      (t) => t.id,
    );
  return { w, lead, team, create, a, b, c, move, order };
}

test("only shared view writers can place two live tasks, with the same refusal for every unavailable task", async () => {
  const { w, lead, team, a, b, c, move } = await setup();
  const guest = await person(w, "guest");
  const key = await personalToken(w, w.admin, ["read", "tasks:write"]);
  const reader = await personalToken(w, lead, ["read"]);
  const agent = await agentToken(w, await addAgent(w, "worker"));
  const ops = await createProject(w, w.admin, "OPS");
  const other = await newTask(w, w.admin, {
    projectId: ops.id,
    title: "Other",
  });
  expect((await taskAction(w, lead, b, "archive")).status).toBe(200);
  const valid = { taskId: c, before: a };
  for (const body of [{ taskId: c }, { ...valid, after: b }])
    expect(refused(await move(body), "validation")).toMatchObject({
      errors: [{ detail: "Supply exactly one of before or after." }],
    });
  for (const body of [
    { taskId: c, after: null },
    { taskId: c, after: c.toUpperCase() },
    { ...valid, before: "ENG-1" },
    { ...valid, version: 1 },
  ])
    refused(await move(body), "validation");
  refused(await move({ taskId: b, before: a }, reader), "forbidden");
  const hidden = refused(await move(valid, guest.credentials), "not-found");
  expect((await move(valid, w.admin)).body).toEqual(hidden);
  expect((await changeVisibility(w, lead, "ENG", "public")).status).toBe(200);
  const gate = await heldTransaction(w);
  await gate.query(
    "select from project join task on project.id=task.project_id where project.id=$1 for update",
    [team.id],
  );
  for (const as of [key, agent, guest.credentials]) {
    const answer = move(valid, as);
    settledBeforeTeardown(answer);
    await expect(
      untilWaitingOnALock(w, { waiters: [answer], blockedBy: gate.pid }),
    ).rejects.toThrow("finished without waiting");
    if (as === guest.credentials) refused(await answer, "forbidden");
    else expect((await answer).body).toEqual(hidden);
  }
  await gate.end("ROLLBACK");
  for (const id of [b, other.id, crypto.randomUUID()]) {
    for (const as of [lead, guest.credentials]) {
      expect((await move({ taskId: id, before: a }, as)).body).toEqual(hidden);
      expect((await move({ taskId: c, after: id }, as)).body).toEqual(hidden);
    }
  }
  refused(await move(valid, w.admin), "forbidden");
  await joinAsOwner(w, team.key);
  expect((await move(valid, w.admin)).body).toEqual({ changed: true });
});

test("an agent moves by UUID through MCP only after joining, outside read-only mode", async () => {
  const { w, lead, a, c, order } = await setup();
  const agent = await addAgent(w, "worker");
  const token = await agentToken(w, agent);
  const call = async (args: Record<string, unknown>) =>
    (
      await postMcp(
        w.app,
        "/mcp",
        token,
        toolCall("reorder_task", { team: "ENG", taskId: c, ...args }),
      )
    ).json();
  await expect(call({ before: a })).resolves.toMatchObject({
    result: { isError: true },
  });
  await setMember(w, "ENG", agent.id, "member", lead);
  const message = "Supply exactly one of before or after.";
  await expect(call({ before: a, after: a })).resolves.toMatchObject({
    result: {
      isError: true,
      content: [{ text: expect.stringContaining(message) }],
    },
  });
  await expect(call({ before: a })).resolves.toMatchObject({
    result: { structuredContent: { changed: true } },
  });
  expect((await order())[0]).toBe(c);
  const list = await postMcp(w.app, "/mcp/readonly", token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  const tools = await list.json();
  const offers = (name: string) => ({
    result: {
      tools: expect.arrayContaining([expect.objectContaining({ name })]),
    },
  });
  expect(tools).toMatchObject(offers("list_tasks"));
  expect(tools).not.toMatchObject(offers("reorder_task"));
});

test("placing beside a filtered or archived neighbour changes only the manual order", async () => {
  const { w, lead, a, b, c, move, order } = await setup();
  const snapshot = async () =>
    (
      await w.pool.query(`
    select jsonb_agg(to_jsonb(t) - 'manual_key' order by id) as tasks,
      (select count(*) from task_change) as changes,
      (select count(*) from event) as events,
      (select count(*) from webhook_delivery) as deliveries,
      (select count(*) from notification) as notifications from task t`)
    ).rows;
  expect(await order("&priority=1")).toEqual([a, c]);
  expect((await move({ taskId: c, after: a })).body).toEqual({ changed: true });
  expect(await order()).toEqual([a, c, b]);
  expect((await taskAction(w, lead, b, "archive")).status).toBe(200);
  const before = await snapshot();
  for (const changed of [true, false])
    expect((await move({ taskId: c, before: null })).body).toEqual({ changed });
  expect(await snapshot()).toEqual(before);
  expect((await taskAction(w, lead, b, "restore")).status).toBe(200);
  expect(await order()).toEqual([a, b, c]);
});

test("random placements match array splices across renumbering, creation and transfers", {
  timeout: 60000,
}, async () => {
  const step = fc.record({
    source: fc.nat(),
    anchor: fc.nat(),
    after: fc.boolean(),
    member: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(
      fc.array(step, { minLength: 10, maxLength: 18 }),
      async (steps) => {
        const { w, lead, team, a, b, c, create, move, order } = await setup();
        await joinAsOwner(w, team.key);
        const agent = await addAgent(w, "worker");
        await setMember(w, "ENG", agent.id, "member", lead);
        const member = await agentToken(w, agent);
        const ops = await createProject(w, w.admin, "OPS");
        const archived = await create("Archived");
        expect((await taskAction(w, lead, archived, "archive")).status).toBe(
          200,
        );
        const ids = [a, b, c, archived];
        const live = () => ids.filter((id) => id !== archived);
        const pick = (n: number) => {
          const choices = live();
          const id = choices[n % choices.length];
          if (!id) throw new Error("Missing task");
          return id;
        };
        await w.pool.query("update task set manual_key = number");
        for (const [i, s] of steps.entries()) {
          if (i % 4 === 1) ids.push(await create(String(i)));
          if (i % 4 === 2) {
            const out = pick(s.source);
            ids.splice(ids.indexOf(out), 1);
            written(await patchTask(w, w.admin, out, { projectId: ops.id }));
            refused(
              await move({ taskId: out, before: null }, member),
              "not-found",
            );
            written(await patchTask(w, w.admin, out, { projectId: team.id }));
            ids.push(out);
          }
          const taskId = i === 0 ? c : pick(s.source);
          const at = ids.indexOf(taskId);
          ids.splice(at, 1);
          const anchor = i === 0 ? b : pick(s.anchor);
          const to = ids.indexOf(anchor) + Number(i !== 0 && s.after);
          ids.splice(to, 0, taskId);
          const body =
            i !== 0 && s.after
              ? { taskId, after: anchor }
              : { taskId, before: anchor };
          const as = s.member ? member : w.admin;
          expect((await move(body, as)).body).toEqual({ changed: at !== to });
          expect((await move(body, as)).body).toEqual({ changed: false });
          expect(await order()).toEqual(live());
          expect(await order("&priority=1")).toEqual(
            live().filter((id) => id !== b),
          );
        }
        expect((await taskAction(w, lead, archived, "restore")).status).toBe(
          200,
        );
        expect(await order()).toEqual(ids);
      },
    ),
    { numRuns: 4, endOnFailure: true },
  );
});

test("two moves into one gap follow lock order", async () => {
  const { w, team, a, b, c, create, move, order } = await setup();
  const d = await create("Fourth");
  const gate = await heldTransaction(w);
  await gate.query("select from project where id=$1 for no key update", [
    team.id,
  ]);
  const answers = await runInLockOrder(
    w,
    gate,
    () => move({ taskId: c, before: b }),
    () => move({ taskId: d, before: b }),
  );
  expect(answers.map((r) => r.body)).toEqual([
    { changed: true },
    { changed: true },
  ]);
  expect(await order()).toEqual([a, c, d, b]);
});

test("a transfer ahead of a move leaves the task last on its new team", async () => {
  const { w, lead, a, c, move, order, b } = await setup();
  const ops = await createProject(w, lead, "OPS");
  const gate = await heldTransaction(w);
  await gate.query("select from task where id=$1 for update", [c]);
  const [transfer, placement] = await runInLockOrder(
    w,
    gate,
    () => patchTask(w, lead, c, { projectId: ops.id }),
    () => move({ taskId: c, before: a }),
  );
  written(transfer);
  refused(placement, "not-found");
  expect(await order()).toEqual([a, b]);
});

test("deletion and placement see each other in team lock order", async () => {
  const { w, team, a, c, move } = await setup();
  await raceDeletion(
    w,
    team.id,
    () => move({ taskId: c, before: a }),
    (answer, deleted) => {
      if (deleted) refused(answer, "not-found");
      else expect(answer.body).toEqual({ changed: true });
    },
  );
});

test("an exhausted gap respaces 20000 tasks atomically and ordinary moves write one row", {
  timeout: 60000,
}, async () => {
  const { w, team, a, b, c, move, order, create } = await setup();
  const { pool } = w;
  await pool.query(
    `
    with aliases as (
      insert into task_alias (project_id, number, task_id)
      select $1, n, uuidv7() from generate_series(4,20000) n returning *
    )
    insert into task (id, project_id, number, creator_id, title, status_id)
    select task_id, aliases.project_id, aliases.number, creator_id, 'Task ' || aliases.number, status_id
    from aliases cross join task where task.id=$2`,
    [team.id, a],
  );
  await pool.query("update project set next_number=20001 where id=$1", [
    team.id,
  ]);
  await pool.query("update task set manual_key=number");
  await pool.query("analyze task");
  const halfway = holdQuery(
    w,
    (text) => text.startsWith('update "task" set "manual_key" = -'),
    pg.Client.prototype,
  );
  const moving = move({ taskId: c, before: b });
  settledBeforeTeardown(moving);
  await Promise.race([
    halfway.queried,
    moving.then((r) => {
      throw new Error(r.text);
    }),
  ]);
  const adding = create("Last");
  settledBeforeTeardown(adding);
  await untilWaitingOnALock(w, { waiters: [adding] });
  expect(await order("&limit=3")).toEqual([a, b, c]);
  halfway.resume();
  expect((await moving).body).toEqual({ changed: true });
  await adding;
  expect(await order("&limit=3")).toEqual([a, c, b]);
  const rows = async () =>
    (
      await pool.query(
        `
    select count(*) as total, count(*) filter (where manual_key>0) as spaced,
      count(*) filter (where xmin = (select xmin from task where id=$1)) as written
    from task`,
        [a],
      )
    ).rows[0];
  expect(await rows()).toEqual({
    total: "20001",
    spaced: "20000",
    written: "20000",
  });
  expect((await move({ taskId: a, after: b })).body).toEqual({ changed: true });
  expect((await rows()).written).toBe("1");
});
