import { randomUUID } from "node:crypto";
import { type Milestone, MilestoneTask } from "@resolay/schema";
import { expect, test, vi } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { milestoneOf, milestoneWorld } from "./milestone-fixtures.ts";
import { newTask, refused } from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 20_000 });

function taskOf(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const item = MilestoneTask.parse(sent.body);
  expect(sent.body).toEqual(item);
  expect(sent.headers.get("ETag")).toBe(item.etag);
  return item;
}

async function plan() {
  const w = await milestoneWorld();
  const { app, pool } = w.workspace;
  const { sign, mail } = w.tasks;
  const alpha = await w.created({ name: "Alpha", taskIds: [sign] });
  const beta = await w.created({ name: "Beta", taskIds: [mail] });
  const path = (id: string, taskId: string) =>
    `/api/v1/milestones/${id}/tasks/${taskId}`;
  const read = (as: Credentials, { id }: Milestone, taskId: string) =>
    send(app, "GET", path(id, taskId), { as });
  const look = async (as: Credentials, of: Milestone, taskId: string) =>
    taskOf(await read(as, of, taskId));
  const put = (
    as: Credentials,
    { id }: Milestone,
    taskId: string,
    body: object,
    tag: string,
    key: string = randomUUID(),
  ) =>
    send(app, "PUT", path(id, taskId), {
      as,
      body,
      headers: { "Idempotency-Key": key, "If-Match": tag },
    });
  const save = async (
    as: Credentials,
    of: Milestone,
    taskId: string,
    included: boolean,
  ) => put(as, of, taskId, { included }, (await look(as, of, taskId)).etag);
  const moveOf = async (
    as: Credentials,
    from: Milestone,
    to: Milestone,
    taskId: string,
  ) => {
    const { etag } = await look(as, from, taskId);
    const tag = (await look(as, to, taskId)).etag;
    const change = { included: true, from: { milestoneId: from.id, etag } };
    return (key?: string) => put(as, to, taskId, change, tag, key);
  };
  const counts = async (of: Milestone) => {
    const { counts } = await w.tasksOf(w.lou, of.id);
    return [counts.initial, counts.added, counts.excluded, counts.required];
  };
  const decisions = async (taskId: string) =>
    (
      await pool.query(
        `select milestone.name, action, actor_id as by
         from scope_decision decision
         join required_task on required_task.id = required_task_id
         join milestone on milestone.id = milestone_id
         where task_id = $1 and created_at is not null
         order by milestone.name, decision.version`,
        [taskId],
      )
    ).rows;
  return {
    ...{ ...w, alpha, beta, read, look, put, save, moveOf, counts, decisions },
  };
}

test("adding, excluding and restoring a task changes the counts, keeps its origin and records who did it", async () => {
  const w = await plan();
  const { sign } = w.tasks;
  for (const [as, included, counts] of [
    [w.coder, false, [1, 0, 1, 0]],
    [w.mia, true, [1, 0, 0, 1]],
    [w.mia, false, [1, 0, 1, 0]],
  ] as const) {
    const saved = taskOf(await w.save(as, w.alpha, sign, included));
    expect(saved).toMatchObject({ origin: "initial", included });
    expect(await w.look(as, w.alpha, sign)).toEqual(saved);
    expect(await w.counts(w.alpha)).toEqual(counts);
  }
  const unplanned = { inScope: true, origin: null, included: false };
  expect(await w.look(w.mia, w.beta, sign)).toMatchObject(unplanned);
  const added = taskOf(await w.save(w.mia, w.beta, sign, true));
  expect(added).toMatchObject({ origin: "added", included: true });
  expect(await w.counts(w.beta)).toEqual([1, 1, 0, 2]);
  const expected = [
    { name: "Alpha", action: "initial", by: w.miaId },
    { name: "Alpha", action: "exclude", by: w.coderId },
    { name: "Alpha", action: "restore", by: w.miaId },
    { name: "Alpha", action: "exclude", by: w.miaId },
    { name: "Beta", action: "add", by: w.miaId },
  ];
  expect(await w.decisions(sign)).toEqual(expected);
  taskOf(await w.save(w.mia, w.beta, sign, true));
  expect(await w.decisions(sign)).toEqual(expected);
});

test("a move changes the counts of both milestones, and either stale token changes neither", async () => {
  const w = await plan();
  const { sign } = w.tasks;
  const move = await w.moveOf(w.mia, w.alpha, w.beta, sign);
  const moved = taskOf(await move());
  expect(moved).toMatchObject({ origin: "added", included: true });
  expect(await w.counts(w.alpha)).toEqual([1, 0, 1, 0]);
  expect(await w.counts(w.beta)).toEqual([1, 1, 0, 2]);
  const back = await w.moveOf(w.coder, w.beta, w.alpha, sign);
  const before = await w.decisions(sign);
  const tag = (await w.look(w.mia, w.alpha, sign)).etag;
  const { etag } = await w.look(w.mia, w.beta, sign);
  const staleTag = (await w.look(w.mia, w.alpha, w.tasks.mail)).etag;
  for (const [ifMatch, other] of [
    [staleTag, etag],
    [tag, staleTag],
  ] as const) {
    const from = { milestoneId: w.beta.id, etag: other };
    const change = { included: true, from };
    const sent = await w.put(w.mia, w.alpha, sign, change, ifMatch);
    refused(sent, "precondition-failed");
  }
  expect(await w.decisions(sign)).toEqual(before);
  expect(taskOf(await back()).origin).toBe("initial");
  expect(await w.counts(w.alpha)).toEqual([1, 0, 0, 1]);
  expect(await w.counts(w.beta)).toEqual([1, 1, 1, 1]);
  const by = w.coderId;
  expect(await w.decisions(sign)).toMatchObject([
    { name: "Alpha", action: "initial" },
    { name: "Alpha", action: "exclude" },
    { name: "Alpha", action: "restore", by },
    { name: "Beta", action: "add" },
    { name: "Beta", action: "exclude", by },
  ]);
});

test.each(["another move", "an exclusion"])(
  "of a move and %s at once one wins and the other changes nothing",
  async (rival) => {
    const w = await plan();
    const { sign } = w.tasks;
    const third = { title: "Third", teamId: w.eng.id, outcomeId: w.home };
    const { id } = await newTask(w.workspace, w.lou, third);
    const gamma = await w.created({ name: "Gamma", taskIds: [id] });
    const move = await w.moveOf(w.mia, w.alpha, w.beta, sign);
    const other = await w.moveOf(w.coder, w.alpha, gamma, sign);
    const { etag } = await w.look(w.coder, w.alpha, sign);
    const exclude = () =>
      w.put(w.coder, w.alpha, sign, { included: false }, etag);
    const gate = await heldTransaction(w.workspace);
    await gate.query("select from outcome where id = $1 for update", [w.home]);
    const [first, second] = await runInLockOrder(
      w.workspace,
      gate,
      () => move(),
      rival === "another move" ? () => other() : exclude,
    );
    expect(taskOf(first).included).toBe(true);
    refused(second, "precondition-failed");
    expect(await w.decisions(sign)).toHaveLength(3);
    expect(await w.counts(gamma)).toEqual([1, 0, 0, 1]);
  },
);

test("an addition and a move are refused when the task leaves the project while they wait, and it can still be excluded", async () => {
  const w = await plan();
  const { sign, mail } = w.tasks;
  taskOf(await w.save(w.mia, w.beta, mail, false));
  const { etag } = await w.look(w.mia, w.beta, mail);
  const move = await w.moveOf(w.mia, w.alpha, w.beta, sign);
  for (const [taskId, edit] of [
    [mail, () => w.put(w.mia, w.beta, mail, { included: true }, etag)],
    [sign, () => move()],
  ] as const) {
    const before = await w.decisions(taskId);
    const gate = await heldTransaction(w.workspace);
    await gate.query("update task set outcome_id = null where id = $1", [
      taskId,
    ]);
    const sent = edit();
    settledBeforeTeardown(sent);
    await untilWaitingOnALock(w.workspace, {
      waiters: [sent],
      blockedBy: gate.pid,
    });
    await gate.end("COMMIT");
    refused(await sent, "not-found");
    expect(await w.decisions(taskId)).toEqual(before);
  }
  const left = taskOf(await w.save(w.mia, w.alpha, sign, false));
  expect(left).toMatchObject({ inScope: false, included: false });
});

test("a task that another milestone includes, or that the old one does not, is refused", async () => {
  const w = await plan();
  const { sign, mail } = w.tasks;
  const occupied = await w.save(w.mia, w.beta, sign, true);
  refused(occupied, "task-in-milestone");
  for (const name of [w.alpha.id, "Alpha"])
    expect(occupied.text).not.toContain(name);
  taskOf(await w.save(w.mia, w.alpha, sign, false));
  taskOf(await w.save(w.mia, w.beta, sign, true));
  refused(await w.save(w.mia, w.alpha, sign, true), "task-in-milestone");
  const wrong = await w.moveOf(w.mia, w.alpha, w.beta, mail);
  refused(await wrong(), "task-not-in-milestone");
  expect(await w.decisions(sign)).toHaveLength(3);
});

test("a hidden task, one of another project and a milestone of another project look unknown", async () => {
  const w = await plan();
  const { hidden, foreign, sign } = w.tasks;
  const { etag } = await w.look(w.mia, w.alpha, sign);
  taskOf(await w.save(w.lou, w.alpha, hidden, true));
  const docs = milestoneOf(
    await w.create(
      w.mia,
      await w.setTag(w.mia, w.docs),
      "docs",
      { taskIds: [foreign] },
      w.docs,
    ),
    201,
  );
  const answers = [];
  for (const taskId of [randomUUID(), hidden, foreign]) {
    answers.push(await w.read(w.mia, w.beta, taskId));
    for (const included of [true, false])
      answers.push(await w.put(w.mia, w.beta, taskId, { included }, etag));
  }
  const tag = (await w.look(w.mia, w.beta, sign)).etag;
  for (const milestoneId of [randomUUID(), docs.id]) {
    const change = { included: true, from: { milestoneId, etag } };
    answers.push(await w.put(w.mia, w.beta, sign, change, tag));
  }
  for (const answer of answers) refused(answer, "not-found");
  expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
});

test("a repeated move answers the task as it is now and writes nothing", async () => {
  const w = await plan();
  const { sign } = w.tasks;
  const move = await w.moveOf(w.mia, w.alpha, w.beta, sign);
  const sent = await move("same");
  expect(sent.headers.has("Idempotency-Replayed")).toBe(false);
  taskOf(await w.save(w.lou, w.beta, sign, false));
  const before = await w.decisions(sign);
  const replay = await move("same");
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(taskOf(replay)).toEqual(await w.look(w.mia, w.beta, sign));
  expect(taskOf(replay).included).toBe(false);
  expect(await w.decisions(sign)).toEqual(before);
});
