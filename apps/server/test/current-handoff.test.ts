import { TaskDetail } from "@resolay/schema";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { currentHandoffOf } from "../src/db/timeline.ts";
import { findUser } from "../src/db/users.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  act,
  newTask,
  patchTask,
  person,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function team() {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const project = await createProject(workspace, admin, "ENG");
  const writer = await adminId(workspace);
  const member = async (handle: string) => {
    const reader = await person(workspace, handle);
    await setMember(workspace, project.key, reader.id);
    return reader;
  };
  const statusOf = (type: "unstarted" | "started" | "completed") =>
    statusIdOf(workspace, project.key, type);
  const add = async (fields: Record<string, unknown> = {}) =>
    newTask(workspace, admin, {
      title: "Review the release",
      projectId: project.id,
      statusId: await statusOf("unstarted"),
      ...fields,
    });
  const patch = async (
    ref: string,
    body: Record<string, unknown>,
    as: Credentials = admin,
  ) => written(await patchTask(workspace, as, ref, body));
  const read = (ref: string, as: Credentials, include = "comments") =>
    send(workspace.app, "GET", `/api/v1/tasks/${ref}?include=${include}`, {
      as,
    });
  const detail = async (ref: string, as: Credentials, include?: string) => {
    const sent = await read(ref, as, include);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return TaskDetail.parse(sent.body);
  };
  const noteFor = async (ref: string, as: Credentials) =>
    (await detail(ref, as)).currentHandoff;
  return {
    workspace,
    admin,
    project,
    writer,
    member,
    statusOf,
    add,
    patch,
    read,
    detail,
    noteFor,
  };
}

test("only the holder of a waiting task reads the note, with or without include", async () => {
  const { admin, writer, member, statusOf, add, patch, detail, noteFor } =
    await team();
  const reader = await member("reader");
  const body = `**Check** the [list](/tasks).\n\n${"More to read.\n\n".repeat(50)}End`;
  const task = await add({ assigneeId: reader.id, handoffNote: body });
  const read = await detail(task.id, reader.credentials);
  expect(read.currentHandoff).toEqual({
    actorId: writer,
    at: read.holderSince,
    body,
  });
  expect(read.comments).toEqual([]);
  expect(await noteFor(task.id, admin)).toBeUndefined();
  expect(await detail(task.id, reader.credentials, "")).toMatchObject({
    currentHandoff: { actorId: writer, at: read.holderSince, body },
  });
  expect(await detail(task.id, reader.credentials, "relay")).toMatchObject({
    currentHandoff: { actorId: writer, at: read.holderSince, body },
  });
  await patch(
    task.id,
    { statusId: await statusOf("started") },
    reader.credentials,
  );
  expect(await noteFor(task.id, reader.credentials)).toBeUndefined();
});

test("a hand-off without a note gives nothing, also when an earlier one had a note", async () => {
  const { writer, member, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const task = await add({ assigneeId: reader.id, handoffNote: "First" });
  await patch(task.id, { assigneeId: writer });
  await patch(task.id, { assigneeId: reader.id });
  expect(await noteFor(task.id, reader.credentials)).toBeUndefined();
});

test("a later change of the assignee leaves the note of the delegate who holds the task", async () => {
  const { writer, member, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const other = await member("other");
  const task = await add({ assigneeId: writer });
  await patch(task.id, { delegateId: reader.id, handoffNote: "For you" });
  await patch(task.id, { assigneeId: other.id, handoffNote: "Not for you" });
  expect(await noteFor(task.id, reader.credentials)).toMatchObject({
    actorId: writer,
    body: "For you",
  });
});

test("a task handed back shows the note of the delegate to the assignee", async () => {
  const { admin, member, writer, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const task = await add({ assigneeId: writer });
  await patch(task.id, { delegateId: reader.id, handoffNote: "Please start" });
  await patch(
    task.id,
    { delegateId: null, handoffNote: "Which color?" },
    reader.credentials,
  );
  expect(await noteFor(task.id, admin)).toMatchObject({
    actorId: reader.id,
    body: "Which color?",
  });
});

test("reopening gives nothing, unless the same change hands the task to the reader", async () => {
  const { writer, member, statusOf, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const other = await member("other");
  const open = await statusOf("unstarted");
  const completed = await statusOf("completed");
  const task = await add({ assigneeId: writer });
  await patch(task.id, { delegateId: reader.id, handoffNote: "Early note" });
  const close = () => patch(task.id, { statusId: completed });
  const note = () => noteFor(task.id, reader.credentials);
  await close();
  await patch(task.id, { statusId: open });
  expect(await note()).toBeUndefined();
  await close();
  await patch(task.id, {
    statusId: open,
    assigneeId: other.id,
    handoffNote: "For the new assignee",
  });
  expect(await note()).toBeUndefined();
  await close();
  await patch(task.id, {
    statusId: open,
    assigneeId: reader.id,
    delegateId: null,
    handoffNote: "Now yours alone",
  });
  expect(await note()).toBeUndefined();
  await patch(task.id, { statusId: completed, assigneeId: writer });
  await patch(task.id, {
    statusId: open,
    assigneeId: reader.id,
    handoffNote: "Open again",
  });
  expect(await note()).toMatchObject({ body: "Open again" });
});

test("an edited note shows its new text, and a deleted one gives nothing", async () => {
  const { workspace, admin, member, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const task = await add();
  const { change } = await patch(task.id, {
    assigneeId: reader.id,
    handoffNote: "Early wording",
  });
  const path = `/api/v1/comments/${change?.handoff?.id}`;
  await act(workspace, admin, "PATCH", path, { body: "Final wording" });
  expect(await noteFor(task.id, reader.credentials)).toMatchObject({
    at: change?.change.createdAt,
    body: "Final wording",
  });
  await act(workspace, admin, "DELETE", path);
  expect(await noteFor(task.id, reader.credentials)).toBeUndefined();
});

test("two changes of one instant give nothing when both hand the task to the reader", async () => {
  const { workspace, writer, member, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const task = await add();
  const handOver = async (body: Record<string, unknown>) => {
    const { change } = await patch(task.id, body);
    if (!change) throw new Error("Expected a change");
    return change.change.id;
  };
  const together = async (ids: string[]) => {
    const client = await workspace.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "update task_change set created_at = now() where id = any($1)",
        [ids],
      );
      await client.query("update task set holder_since = now() where id = $1", [
        task.id,
      ]);
      await client.query("commit");
    } finally {
      client.release();
    }
  };
  const first = await handOver({ assigneeId: reader.id, handoffNote: "One" });
  const away = await handOver({ assigneeId: writer, handoffNote: "Not yours" });
  const again = await handOver({ assigneeId: reader.id, handoffNote: "Two" });
  await together([away, again]);
  expect(await noteFor(task.id, reader.credentials)).toMatchObject({
    body: "Two",
  });
  await together([first, away, again]);
  expect(await noteFor(task.id, reader.credentials)).toBeUndefined();
});

test("the note follows the access to a private team", async () => {
  const { workspace, admin, project, member, add, patch, read, noteFor } =
    await team();
  const reader = await member("reader");
  const stranger = await person(workspace, "stranger");
  const task = await add();
  await patch(task.id, { assigneeId: reader.id, handoffNote: "Team only" });
  expect((await read(task.id, stranger.credentials)).status).toBe(404);
  await changeVisibility(workspace, admin, project.key, "public");
  expect(await noteFor(task.id, stranger.credentials)).toBeUndefined();
  await changeVisibility(workspace, admin, project.key, "private");
  expect(await noteFor(task.id, reader.credentials)).toMatchObject({
    body: "Team only",
  });
  await workspace.pool.query("delete from project_member where actor_id = $1", [
    reader.id,
  ]);
  const refused = await read(task.id, reader.credentials);
  expect(refused.status).toBe(404);
  expect(JSON.stringify(refused.body)).not.toContain("Team only");
  const { rows } = await workspace.pool.query(
    "select id, kind from actor where id = $1",
    [reader.id],
  );
  const asking = { actor: rows[0], owner: false, authority: "full" } as const;
  const db = database(workspace.pool);
  expect(await currentHandoffOf(db, task.id, asking)).toEqual({});
});

test("an agent reads the note of the task it holds", async () => {
  const { workspace, admin, project, writer, add, patch, noteFor } =
    await team();
  const agent = await addAgent(workspace, "builder");
  await setMember(workspace, project.key, agent.id);
  const token = await agentToken(workspace, agent);
  const task = await add({ assigneeId: writer });
  await patch(task.id, {
    delegateId: agent.id,
    handoffNote: "Build it",
  });
  expect(await noteFor(task.id, token)).toMatchObject({
    actorId: writer,
    body: "Build it",
  });
  expect(await noteFor(task.id, admin)).toBeUndefined();
});

test("a task with 500 hand-offs gives the latest note with one statement over its own hand-offs", {
  timeout: 20_000,
}, async () => {
  const { workspace, writer, member, add, patch, noteFor } = await team();
  const reader = await member("reader");
  const task = await add();
  const others = [await add(), await add()];
  await workspace.pool.query(
    `with written as (
      insert into task_change (task_id, actor_id, changes, created_at)
      select of_task, $2, jsonb_build_object('assigneeId', case when n % 2 = 0
        then jsonb_build_object('from', $2::uuid, 'to', $3::uuid)
        else jsonb_build_object('from', $3::uuid, 'to', $2::uuid) end),
        now() - n * interval '1 minute'
      from unnest($1::uuid[]) as of_task, generate_series(1, 500) as n
      returning id, task_id, created_at
    ) insert into comment (task_id, author_id, author_kind, type, change_id, body, created_at)
      select task_id, $2, (select kind from actor where id = $2), 'handoff', id, 'Earlier note', created_at from written`,
    [[task, ...others].map(({ id }) => id), writer, reader.id],
  );
  await workspace.pool.query("analyze");
  await patch(task.id, { assigneeId: reader.id, handoffNote: "The latest" });
  const note = await noteFor(task.id, reader.credentials);
  expect(note).toMatchObject({ body: "The latest" });
  const db = database(workspace.pool);
  const actor = await findUser(db, reader.id);
  if (!actor) throw new Error("Expected the reader");
  const asking = { actor, owner: false, authority: "full" } as const;
  const queries = vi.spyOn(workspace.pool, "query");
  expect(await currentHandoffOf(db, task.id, asking)).toEqual({
    currentHandoff: note,
  });
  const calls = queries.mock.calls as unknown as [
    { text: string },
    unknown[],
  ][];
  const [asked, ...more] = calls;
  queries.mockRestore();
  expect(more).toEqual([]);
  if (!asked) throw new Error("Expected a statement");
  const { rows } = await workspace.pool.query(
    `explain (analyze, format json) ${asked[0].text}`,
    asked[1],
  );
  type Node = Record<string, unknown> & { Plans?: Node[] };
  const nodesOf = (node: Node): Node[] => [
    node,
    ...(node.Plans ?? []).flatMap(nodesOf),
  ];
  const read = nodesOf(rows[0]["QUERY PLAN"][0].Plan)
    .filter(
      (node) =>
        node["Relation Name"] === "task_change" && node["Actual Loops"] !== 0,
    )
    .map((node) => [node["Actual Rows"], node["Rows Removed by Filter"] ?? 0]);
  expect(read).toEqual([[1, 0]]);
});
