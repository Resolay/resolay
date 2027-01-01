import { randomUUID } from "node:crypto";
import { MilestoneList } from "@resolay/schema";
import { expect, test } from "vitest";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import { milestoneOf, milestoneWorld } from "./milestone-fixtures.ts";
import {
  act,
  patchTask,
  refused,
  taskAction,
  written,
} from "./task-fixtures.ts";

const leave = (
  w: Awaited<ReturnType<typeof milestoneWorld>>,
  team: "ENG" | "HID",
) =>
  act(
    w.workspace,
    team === "ENG" ? w.workspace.admin : w.lou,
    "DELETE",
    `/api/v1/teams/${team}/members/${w.miaId}`,
  );

test("a person and an agent create milestones, and the project stays as it was", async () => {
  const w = await milestoneWorld();
  const project = async () => (await w.projects.get(w.home)).text;
  const before = await project();
  const { taskIds, ...fields } = w.body;
  const sign = await w.created({ taskIds: [w.tasks.sign, w.tasks.sign] });
  expect(sign).toEqual({
    ...fields,
    id: sign.id,
    outcomeId: w.home,
    etag: sign.etag,
  });
  const mail = milestoneOf(
    await w.create(w.coder, await w.setTag(w.coder), "agent", {
      taskIds: [w.tasks.mail],
    }),
    201,
  );
  const all = await w.setTag(w.mia);
  for (const as of [w.mia, w.coder, w.lou]) {
    const first = MilestoneList.parse((await w.list(as, "?limit=1")).body);
    expect(first).toMatchObject({ data: [mail], etag: all });
    expect((await w.list(as, `?cursor=${first.nextCursor}`)).body).toEqual({
      data: [sign],
      nextCursor: null,
      etag: all,
    });
    expect(milestoneOf(await w.get(as, sign.id), 200)).toEqual(sign);
  }
  expect(await project()).toBe(before);
  const { rows } = await w.workspace.pool.query(
    `select milestone_id, initiative_id, task_id, origin, last_team_id, last_outcome_id, action, actor_id
     from required_task join scope_decision on required_task_id = required_task.id order by milestone_id`,
  );
  expect(rows).toEqual(
    [
      [sign.id, w.tasks.sign, w.miaId],
      [mail.id, w.tasks.mail, w.coderId],
    ].map(([milestone, task, actor]) => ({
      ...{ milestone_id: milestone, initiative_id: null, task_id: task },
      ...{ origin: "initial", last_team_id: w.eng.id, last_outcome_id: w.home },
      ...{ action: "initial", actor_id: actor },
    })),
  );
});

test.each([
  ["different tasks", "mail"],
  ["the same task", "sign"],
] as const)("of two creations at once with %s one wins", async (_, second) => {
  const w = await milestoneWorld();
  const tag = await w.setTag(w.mia);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [won, lost] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.create(w.mia, tag, "mia", { taskIds: [w.tasks.sign] }),
    () => w.create(w.coder, tag, "coder", { taskIds: [w.tasks[second]] }),
  );
  milestoneOf(won, 201);
  expect(refused(lost, "precondition-failed")).not.toHaveProperty("version");
  expect(await w.count()).toBe(1);
});

test("a task that another milestone of the project includes is refused without naming the milestone", async () => {
  const w = await milestoneWorld();
  const { id } = await w.created({ taskIds: [w.tasks.sign] });
  const again = async () =>
    w.create(w.coder, await w.setTag(w.coder), randomUUID());
  const sent = await again();
  refused(sent, "task-in-milestone");
  expect(sent.text).not.toContain(id);
  expect(sent.text).not.toContain("Beta");
  expect(await w.count()).toBe(1);
  await w.workspace.pool.query("update required_task set included = false");
  milestoneOf(await again(), 201);
});

test("a hidden, foreign or unknown task or project gets one 404 without a hint", async () => {
  const w = await milestoneWorld();
  milestoneOf(
    await w.create(w.lou, await w.setTag(w.lou), "lou", {
      taskIds: [w.tasks.hidden],
    }),
    201,
  );
  const tag = await w.setTag(w.mia);
  const withTask = (id: string) => ({ taskIds: [w.tasks.sign, id] });
  const answers = [];
  for (const [change, of] of [
    [{}, randomUUID()],
    [withTask(randomUUID()), w.home],
    [withTask(w.tasks.hidden), w.home],
    [withTask(w.tasks.foreign), w.home],
  ] as const)
    answers.push((await w.create(w.mia, tag, randomUUID(), change, of)).text);
  for (const rest of ["", "/tasks"])
    answers.push((await w.get(w.mia, randomUUID(), rest)).text);
  expect(new Set(answers).size).toBe(1);
  refused(await w.get(w.mia, randomUUID()), "not-found");
  expect(await w.count()).toBe(1);
});

test("a repeat answers the milestone as it is now, and 404 after lost access", async () => {
  const w = await milestoneWorld();
  const tag = await w.setTag(w.mia);
  const create = (change = {}) => w.create(w.mia, tag, "creation", change);
  const first = milestoneOf(await create(), 201);
  const rename = () => w.edit(w.mia, first, { name: "Renamed" }, "edit");
  const renamed = milestoneOf(await rename(), 200);
  expect(renamed).toEqual({ ...first, name: "Renamed", etag: renamed.etag });
  expect(renamed.etag).not.toBe(first.etag);
  const change = { targetOn: "2027-04-30" };
  const now = milestoneOf(await w.edit(w.lou, renamed, change), 200);
  for (const [repeat, status] of [
    [create, 201],
    [rename, 200],
  ] as const) {
    const again = await repeat();
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    expect(milestoneOf(again, status)).toEqual(now);
  }
  refused(await create({ name: "Other" }), "idempotency-key-reused");
  await leave(w, "ENG");
  for (const sent of [
    await create(),
    await rename(),
    await w.get(w.mia, first.id),
    await w.get(w.mia, first.id, "/tasks"),
    await w.list(w.mia),
  ]) {
    refused(sent, "not-found");
    expect(sent.headers.has("Idempotency-Replayed")).toBe(false);
  }
  expect(await w.count()).toBe(1);
});

test("of two edits at once with the same tag one wins, and an equal edit keeps the tag", async () => {
  const w = await milestoneWorld();
  const item = await w.created();
  const { name, targetOn } = item;
  const same = await w.edit(w.mia, item, { name, targetOn });
  expect(milestoneOf(same, 200)).toEqual(item);
  const gate = await heldTransaction(w.workspace);
  await gate.query("select from outcome where id = $1 for update", [w.home]);
  const [won, lost] = await runInLockOrder(
    w.workspace,
    gate,
    () => w.edit(w.mia, item, { name: "Mia's" }),
    () => w.edit(w.coder, item, { targetOn: "2027-05-31" }),
  );
  const now = milestoneOf(won, 200);
  refused(lost, "precondition-failed");
  expect(milestoneOf(await w.get(w.mia, item.id), 200)).toEqual(now);
});

test("an archived task or project gets 422", async () => {
  const w = await milestoneWorld();
  const item = await w.created({ taskIds: [w.tasks.sign] });
  const tag = await w.setTag(w.mia);
  const create = () =>
    w.create(w.mia, tag, randomUUID(), { taskIds: [w.tasks.mail] });
  await taskAction(w.workspace, w.mia, w.tasks.mail, "archive");
  refused(await create(), "task-archived");
  await w.projects.archive(w.home);
  refused(await create(), "outcome-archived");
  refused(await w.edit(w.mia, item, { name: "New" }), "outcome-archived");
  expect(milestoneOf(await w.get(w.mia, item.id), 200)).toEqual(item);
  expect(await w.count()).toBe(1);
});

test("a write takes only the fields of a milestone", async () => {
  const w = await milestoneWorld();
  const tag = await w.setTag(w.mia);
  for (const change of [
    { name: " \u0085" },
    { taskIds: [] },
    { ownerId: w.miaId },
    { goal: "Open" },
  ])
    refused(await w.create(w.mia, tag, "key", change), "validation");
  const item = await w.created();
  for (const change of [{}, { taskIds: [w.tasks.sign] }, { outcomeId: w.docs }])
    refused(await w.edit(w.mia, item, change), "validation");
  expect(await w.count()).toBe(1);
});

test("a moved task is counted where it is now, for readers of its last place", async () => {
  const w = await milestoneWorld();
  const { sign, mail } = w.tasks;
  const { id } = await w.created();
  const move = async (change: object) =>
    written(await patchTask(w.workspace, w.lou, mail, { ...change }));
  const left = async (as = w.mia) => {
    const [remaining, review] = await Promise.all(
      ["remaining", "needsReview"].map((bucket) =>
        w.tasksOf(as, id, `?bucket=${bucket}`),
      ),
    );
    return [remaining, review].map((page) => page?.data.map((row) => row.id));
  };
  expect(await left()).toEqual([[mail, sign], []]);
  await move({ outcomeId: w.docs });
  expect(await left()).toEqual([[sign], [mail]]);
  await move({ outcomeId: w.home });
  expect(await left()).toEqual([[mail, sign], []]);
  await move({ projectId: w.hid.id });
  expect(await left()).toEqual([[sign], []]);
  expect(await left(w.lou)).toEqual([[mail, sign], []]);
  await move({ projectId: w.eng.id, outcomeId: null });
  expect(await left()).toEqual([[sign], []]);
  expect(await left(w.lou)).toEqual([[sign], [mail]]);
});
