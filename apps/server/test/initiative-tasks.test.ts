import { randomUUID } from "node:crypto";
import { InitiativeTask, RequiredWorkPage } from "@resolay/schema";
import { expect, test, vi } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { initiativeOf, planningWorld } from "./initiative-fixtures.ts";
import {
  patchTask,
  person,
  refused,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 20_000 });

function taskOf(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const item = InitiativeTask.parse(sent.body);
  expect(sent.body).toEqual(item);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  return item;
}

async function plan() {
  const w = await planningWorld();
  const { app, pool } = w.workspace;
  const { id } = initiativeOf(
    await w.create(w.mia, await w.setTag(w.mia), "plan", {
      taskIds: [w.tasks.sign],
    }),
    201,
  );
  const path = (taskId: string) => `/api/v1/initiatives/${id}/tasks/${taskId}`;
  const read = (as: Credentials, taskId: string) =>
    send(app, "GET", path(taskId), { as });
  const look = async (as: Credentials, taskId: string) =>
    taskOf(await read(as, taskId));
  const put = (
    as: Credentials,
    taskId: string,
    included: boolean,
    tag: string,
    key: string = randomUUID(),
  ) =>
    send(app, "PUT", path(taskId), {
      as,
      body: { included },
      headers: { "Idempotency-Key": key, "If-Match": tag },
    });
  const save = async (as: Credentials, task: string, included: boolean) =>
    put(as, task, included, (await look(as, task)).etag);
  const counts = async () => {
    const list = await send(app, "GET", path("").slice(0, -1), { as: w.mia });
    const { counts } = RequiredWorkPage.parse(list.body);
    return [counts.initial, counts.added, counts.excluded, counts.required];
  };
  const decisions = async (taskId: string) =>
    (
      await pool.query(
        `select action, actor_id as by, created_at is not null as dated, last_team_id as team, last_outcome_id as project
         from scope_decision decision join required_task on required_task.id = required_task_id
         where task_id = $1 order by decision.version`,
        [taskId],
      )
    ).rows;
  const move = async (taskId: string, body: object) =>
    written(await patchTask(w.workspace, w.lou, taskId, { ...body }));
  return { ...w, pool, id, read, look, put, save, counts, decisions, move };
}

test("adding, excluding and restoring a task changes the counts, keeps its origin and records each decision", async () => {
  const w = await plan();
  const { mail, sign } = w.tasks;
  const unplanned = { inScope: true, origin: null, included: false };
  expect(await w.look(w.mia, mail)).toMatchObject(unplanned);
  expect(await w.counts()).toEqual([1, 0, 0, 1]);
  for (const [as, included, counts] of [
    [w.mia, true, [1, 1, 0, 2]],
    [w.coder, false, [1, 1, 1, 1]],
    [w.mia, true, [1, 1, 0, 2]],
  ] as const) {
    const saved = taskOf(await w.save(as, mail, included));
    expect(saved).toMatchObject({ origin: "added", included });
    expect(await w.look(as, mail)).toEqual(saved);
    expect(await w.counts()).toEqual(counts);
  }
  const place = { team: w.eng.id, project: w.home, dated: true };
  const expected = [
    { action: "add", by: w.miaId, ...place },
    { action: "exclude", by: w.coderId, ...place },
    { action: "restore", by: w.miaId, ...place },
  ];
  expect(await w.decisions(mail)).toEqual(expected);
  taskOf(await w.save(w.mia, mail, true));
  expect(await w.decisions(mail)).toEqual(expected);

  for (const included of [false, true])
    expect(taskOf(await w.save(w.mia, sign, included)).origin).toBe("initial");
  expect(await w.counts()).toEqual([1, 1, 0, 2]);
});

test("of two edits with one token one wins and the other gets 412", async () => {
  const w = await plan();
  const { mail } = w.tasks;
  const { etag } = await w.look(w.mia, mail);
  expect((await w.look(w.coder, mail)).etag).toBe(etag);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [first, second] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.put(w.mia, mail, true, etag),
    () => w.put(w.coder, mail, true, etag),
  );
  expect(taskOf(first).included).toBe(true);
  expect(refused(second, "precondition-failed")).not.toHaveProperty("version");
  expect(await w.decisions(mail)).toHaveLength(1);
});

test.each([
  ["an addition", "mail", true, "not-found"],
  ["an exclusion", "sign", false, "precondition-failed"],
] as const)(
  "%s is refused when its task moves out of scope while it waits",
  async (_, name, included, problem) => {
    const w = await plan();
    const taskId = w.tasks[name];
    const { etag } = await w.look(w.mia, taskId);
    const before = await w.decisions(taskId);
    const gate = await heldTransaction(w.workspace);
    await gate.query("update task set outcome_id = null where id = $1", [
      taskId,
    ]);
    const edit = w.put(w.mia, taskId, included, etag);
    settledBeforeTeardown(edit);
    await untilWaitingOnALock(w.workspace, {
      waiters: [edit],
      blockedBy: gate.pid,
    });
    await gate.end("COMMIT");
    refused(await edit, problem);
    expect(await w.decisions(taskId)).toEqual(before);
  },
);

test("only changes that the reader can see or made change the token", async () => {
  const w = await plan();
  const { sign } = w.tasks;
  const before = await w.look(w.mia, sign);
  await w.move(sign, { title: "Sign up again" });
  await w.move(sign, { projectId: w.hid.id });
  refused(await w.read(w.mia, sign), "not-found");
  for (const included of [false, true])
    taskOf(await w.save(w.lou, sign, included));
  await w.move(sign, { projectId: w.eng.id, statusId: before.statusId });
  const { title, identifier, ...after } = await w.look(w.mia, sign);
  expect(title).toBe("Sign up again");
  expect({ ...before, ...after }).toEqual(before);

  taskOf(await w.put(w.mia, sign, false, before.etag));
  taskOf(await w.save(w.lou, sign, true));
  const again = await w.look(w.mia, sign);
  expect(again).toEqual({ ...before, title, identifier, etag: again.etag });
  refused(await w.put(w.mia, sign, false, before.etag), "precondition-failed");
  await taskAction(w.workspace, w.lou, sign, "archive");
  refused(await w.put(w.mia, sign, false, again.etag), "precondition-failed");
});

test("a hidden initiative or task, one outside the scope and one whose last place is hidden look unknown while they are locked", async () => {
  const w = await plan();
  const { hidden, foreign, sign, mail: left } = w.tasks;
  const { etag } = await w.look(w.mia, left);
  taskOf(await w.save(w.lou, hidden, true));
  await w.move(left, { projectId: w.hid.id });
  taskOf(await w.save(w.lou, left, true));
  await w.move(left, { projectId: w.eng.id, outcomeId: w.docs });
  expect((await w.look(w.lou, left)).inScope).toBe(false);
  const answers = [];
  const zoe = (await person(w.workspace, "zoe")).credentials;
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from task, initiative, outcome for update");
  for (const taskId of [randomUUID(), hidden, foreign, left, sign]) {
    const as = taskId === sign ? zoe : w.mia;
    answers.push(await w.read(as, taskId));
    for (const included of [true, false])
      answers.push(await w.put(as, taskId, included, etag));
  }
  for (const answer of answers) refused(answer, "not-found");
  expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
});

test("a task outside the scope or archived can only be excluded, and a closed plan takes no change", async () => {
  const w = await plan();
  const { sign, mail } = w.tasks;
  await w.move(sign, { outcomeId: w.docs });
  expect((await w.look(w.mia, sign)).inScope).toBe(false);
  const excluded = taskOf(await w.save(w.mia, sign, false));
  expect(excluded).toMatchObject({ origin: "initial", included: false });
  const place = { team: w.eng.id, project: w.home };
  expect((await w.decisions(sign)).at(-1)).toMatchObject(place);
  refused(await w.save(w.mia, sign, true), "not-found");
  taskOf(await w.save(w.mia, mail, true));
  await taskAction(w.workspace, w.lou, mail, "archive");
  taskOf(await w.save(w.mia, mail, false));
  refused(await w.save(w.mia, mail, true), "task-archived");
  await taskAction(w.workspace, w.lou, mail, "restore");
  await w.pool.query("update initiative set withdrawn = true");
  refused(await w.save(w.mia, mail, true), "initiative-withdrawn");
  await w.pool.query("update initiative set withdrawn = false");
  await w.projects.archive(w.home);
  refused(await w.save(w.mia, mail, true), "outcome-archived");
});

test("a replay answers the task as it is now and writes nothing", async () => {
  const w = await plan();
  const { sign } = w.tasks;
  const { etag } = await w.look(w.mia, sign);
  const exclude = () => w.put(w.mia, sign, false, etag, "same");
  expect((await exclude()).headers.has("Idempotency-Replayed")).toBe(false);
  taskOf(await w.save(w.lou, sign, true));
  const before = await w.decisions(sign);
  const replay = await exclude();
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(taskOf(replay)).toEqual(await w.look(w.mia, sign));
  expect(taskOf(replay).included).toBe(true);
  refused(
    await w.put(w.mia, sign, true, etag, "same"),
    "idempotency-key-reused",
  );
  await w.move(sign, { projectId: w.hid.id });
  refused(await exclude(), "not-found");
  expect(await w.decisions(sign)).toHaveLength(before.length);
});
