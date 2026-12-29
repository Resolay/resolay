import { randomUUID } from "node:crypto";
import { TaskDetail, TeamDeletionPreview } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { purgeDueTeams } from "../src/db/team-purge.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { send } from "./client.ts";
import {
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import {
  act,
  eventsOf,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  storedRows,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function setup() {
  const w = await setUpWorkspace();
  const { admin, app } = w;
  const eng = await createProject(w, admin, "ENG");
  const ops = await createProject(w, admin, "OPS");
  const make = (projectId = eng.id, fields = {}) =>
    newTask(w, admin, { projectId, title: "Check exports", ...fields });
  const detail = async (id: string, as = admin) => {
    const sent = await send(app, "GET", `/api/v1/tasks/${id}`, { as });
    expect(sent.status, sent.text).toBe(200);
    return TaskDetail.parse(sent.body);
  };
  const edit = (
    id: string,
    body: { related?: string[]; removeRelated?: string[]; title?: string },
    as = admin,
    headers = {},
  ) => patchTask(w, as, id, body, headers);
  return { w, admin, eng, ops, make, detail, edit };
}

test("related links show on both ends, repeat cleanly, and write no history, event, notification, or block", async () => {
  const { w, ops, make, detail, edit } = await setup();
  const a = await make();
  const b = await make(ops.id, { title: "Follow up" });
  const reader = await personalToken(w, w.admin, ["read"]);
  expect((await edit(a.id, { related: [b.id] }, reader)).status).toBe(403);

  const first = written(await edit(a.identifier, { related: [b.identifier] }));
  expect(first).toEqual({ task: a, change: null });
  expect(written(await edit(a.id, { related: [b.id] }))).toEqual({
    task: a,
    change: null,
  });

  const detailA = await detail(a.id);
  const detailB = await detail(b.id);
  expect(detailA.isBlocked).toBe(false);
  expect(detailB.isBlocked).toBe(false);
  expect(detailA.related).toEqual([
    expect.objectContaining({
      id: b.id,
      identifier: b.identifier,
      projectId: ops.id,
      title: "Follow up",
      isBlocked: false,
    }),
  ]);
  expect(detailB.related).toEqual([
    expect.objectContaining({
      id: a.id,
      identifier: a.identifier,
      projectId: a.projectId,
    }),
  ]);
  const wire = await send(w.app, "GET", `/api/v1/tasks/${a.id}`, {
    as: w.admin,
  });
  expect(wire.body).toMatchObject({
    related: [expect.objectContaining({ id: b.id, teamId: ops.id })],
  });

  expect((await eventsOf(w, a.id)).map((e) => e.type)).toEqual([
    "task.created",
  ]);
  expect((await eventsOf(w, b.id)).map((e) => e.type)).toEqual([
    "task.created",
  ]);
  expect(await storedRows(w, "task_change", a.id)).toBe(1);
  expect(await storedRows(w, "task_change", b.id)).toBe(1);
  await fanOut(database(w.pool));
  expect(
    (
      await w.pool.query(
        "select id from notification where task_id = any($1::uuid[])",
        [[a.id, b.id]],
      )
    ).rows,
  ).toEqual([]);

  expect(written(await edit(b.id, { removeRelated: [a.identifier] }))).toEqual({
    task: b,
    change: null,
  });
  expect(written(await edit(b.id, { removeRelated: [a.id] }))).toEqual({
    task: b,
    change: null,
  });
  expect((await detail(a.id)).related).toEqual([]);
  expect((await detail(b.id)).related).toEqual([]);

  written(await edit(a.id, { removeRelated: [b.id], related: [b.id] }));
  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([b.id]);
});

test("a task cannot be related to itself", async () => {
  const { make, edit, detail } = await setup();
  const a = await make();
  for (const ref of [a.id, a.identifier]) {
    const answer = await edit(a.id, { related: [ref] });
    expect(answer.status, answer.text).toBe(400);
    refused(answer, "validation");
  }
  expect((await detail(a.id)).related).toEqual([]);
});

test("100 links in one request succeed, 101 fail, and reading 100 links uses no statement per link", async () => {
  const { w, eng, make, edit, detail } = await setup();
  const anchor = await make();
  const inserted = await w.pool.query<{ id: string }>(
    `with aliases as (
      insert into task_alias (project_id, number, task_id)
        select $1, n, uuidv7() from generate_series(10, 110) n returning *
    )
    insert into task (id, project_id, number, creator_id, title, status_id)
      select task_id, project_id, number, $2, 'Task ' || number, $3 from aliases
      returning id`,
    [eng.id, anchor.creatorId, await statusIdOf(w, "ENG", "unstarted")],
  );
  const allIds = inserted.rows.map((row) => row.id);
  expect(allIds).toHaveLength(101);
  const hundred = allIds.slice(0, 100);

  const tooMany = await edit(anchor.id, { related: allIds });
  expect(tooMany.status).toBe(400);
  refused(tooMany, "validation");
  const tooManyRemovals = await edit(anchor.id, { removeRelated: allIds });
  expect(tooManyRemovals.status).toBe(400);
  refused(tooManyRemovals, "validation");

  const oneTask = await make();
  written(await edit(oneTask.id, { related: [hundred[0] ?? ""] }));
  written(await edit(anchor.id, { related: hundred }));

  const queryCount = async (id: string, expected: number) => {
    using queries = vi.spyOn(pg.Client.prototype, "query");
    const got = await detail(id);
    expect(got.related).toHaveLength(expected);
    return queries.mock.calls.length;
  };
  expect(await queryCount(anchor.id, 100)).toBe(
    await queryCount(oneTask.id, 1),
  );
});

test("a hidden end is invisible to reads, writes, removals, and replays", async () => {
  const { w, admin, ops, make, edit, detail } = await setup();
  const a = await make();
  const hidden = await make(ops.id);
  const viewer = await person(w, "viewer");
  const as = viewer.credentials;
  await setMember(w, "ENG", viewer.id);

  const readByteSnapshot = async () => {
    const response = await send(w.app, "GET", `/api/v1/tasks/${a.id}`, { as });
    expect(response.status, response.text).toBe(200);
    return response.text;
  };
  const before = await readByteSnapshot();

  written(await edit(a.id, { related: [hidden.id] }));
  expect(await readByteSnapshot()).toBe(before);
  expect((await detail(a.id, as)).related).toEqual([]);

  for (const body of [
    { related: [hidden.id] },
    { related: [hidden.identifier] },
    { removeRelated: [hidden.id] },
    { removeRelated: [hidden.identifier] },
  ]) {
    refused(await edit(a.id, body, as), "not-found");
  }
  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([hidden.id]);

  await setMember(w, "OPS", viewer.id);
  const key = randomUUID();
  const link = () =>
    edit(a.id, { related: [hidden.id] }, as, { "Idempotency-Key": key });
  written(await link());
  await act(w, admin, "DELETE", `/api/v1/teams/OPS/members/${viewer.id}`);
  refused(await link(), "not-found");
});

test("archived tasks keep readable links, refuse new links, and allow removal from an unarchived task", async () => {
  const { w, admin, make, edit, detail } = await setup();
  const a = await make();
  const b = await make();
  const c = await make();
  written(await edit(a.id, { related: [b.id] }));
  await taskAction(w, admin, b.id, "archive");

  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([b.id]);
  expect((await detail(b.id)).related?.map((t) => t.id)).toEqual([a.id]);

  refused(await edit(c.id, { related: [b.id] }), "task-archived");
  refused(await edit(b.id, { related: [c.id] }), "task-archived");

  written(await edit(a.id, { removeRelated: [b.id] }));
  expect((await detail(a.id)).related).toEqual([]);
  expect((await detail(b.id)).related).toEqual([]);
});

test("links survive a task move and cascade on team purge without blocking team deletion", async () => {
  const { w, admin, make, edit, detail } = await setup();
  const team = await createProject(w, admin, "NEW");
  const a = await make();
  const b = await make();
  written(await edit(a.id, { related: [b.id] }));

  const moved = written(
    await patchTask(w, admin, b.id, { teamId: team.id }),
  ).task;
  expect((await detail(a.id)).related).toEqual([
    expect.objectContaining({
      id: moved.id,
      identifier: moved.identifier,
      projectId: team.id,
    }),
  ]);
  expect((await detail(moved.id)).related?.map((t) => t.id)).toEqual([a.id]);

  const previewRes = await send(
    w.app,
    "GET",
    "/api/v1/teams/NEW/deletion-preview",
    { as: admin },
  );
  expect(previewRes.status, previewRes.text).toBe(200);
  const preview = TeamDeletionPreview.parse(previewRes.body);
  expect(preview.reasons).toEqual([]);
  expect(preview.blockers.taskLinks).toEqual([]);

  const changeTeam = async (path: string, body: object) => {
    const res = await send(w.app, "POST", path, {
      as: admin,
      body,
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(res.status, res.text).toBeLessThan(300);
  };
  await changeTeam("/api/v1/teams/NEW/delete", {
    key: "NEW",
    token: preview.token,
  });
  expect((await detail(a.id)).related).toEqual([]);

  await changeTeam(`/api/v1/deleted-teams/${team.id}/restore`, {
    generation: 1,
  });
  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([moved.id]);

  const preview2 = TeamDeletionPreview.parse(
    (
      await send(w.app, "GET", "/api/v1/teams/NEW/deletion-preview", {
        as: admin,
      })
    ).body,
  );
  await changeTeam("/api/v1/teams/NEW/delete", {
    key: "NEW",
    token: preview2.token,
  });
  await w.pool.query(
    "update project set deleted_at = now() - interval '720 hours', deletion_deadline = now() where id = $1",
    [team.id],
  );
  await purgeDueTeams(database(w.pool));
  expect((await w.pool.query("select 1 from task_relation")).rows).toEqual([]);
  expect((await detail(a.id)).related).toEqual([]);
});

test("concurrent writes from opposite ends and concurrent add/remove settle cleanly without 500", async () => {
  const { make, edit, detail } = await setup();
  const a = await make();
  const b = await make();

  const bothAdd = await Promise.all([
    edit(a.id, { related: [b.id] }),
    edit(b.id, { related: [a.id] }),
  ]);
  expect(bothAdd.map((r) => r.status)).toEqual([200, 200]);
  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([b.id]);
  expect((await detail(b.id)).related?.map((t) => t.id)).toEqual([a.id]);

  const addAndRemove = await Promise.all([
    edit(a.id, { related: [b.id] }),
    edit(b.id, { removeRelated: [a.id] }),
  ]);
  expect(addAndRemove.map((r) => r.status)).toEqual([200, 200]);
  const [seenA, seenB] = await Promise.all([detail(a.id), detail(b.id)]);
  expect(seenA.related?.length).toBe(seenB.related?.length);
});

test("stale If-Match is refused and idempotent replays return the stored answer", async () => {
  const { make, edit, detail } = await setup();
  const a = await make();
  const b = await make();

  refused(
    await edit(a.id, { related: [b.id] }, undefined, { "If-Match": '"2"' }),
    "precondition-failed",
  );
  expect((await detail(a.id)).related).toEqual([]);

  const key = randomUUID();
  const first = await edit(a.id, { related: [b.id] }, undefined, {
    "If-Match": '"1"',
    "Idempotency-Key": key,
  });
  expect(first.status).toBe(200);
  expect(first.headers.get("Idempotency-Replayed")).toBeNull();

  const replay = await edit(a.id, { related: [b.id] }, undefined, {
    "If-Match": '"1"',
    "Idempotency-Key": key,
  });
  expect(replay.status).toBe(200);
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(replay.body).toEqual(first.body);

  refused(
    await edit(a.id, { removeRelated: [b.id] }, undefined, {
      "If-Match": '"2"',
    }),
    "precondition-failed",
  );
  expect((await detail(a.id)).related?.map((t) => t.id)).toEqual([b.id]);
});
