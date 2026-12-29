import { randomUUID } from "node:crypto";
import {
  StatusType,
  TaskDetail,
  TeamDeletionPreview,
  UpdateTask,
} from "@resolay/schema";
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
  addStatus,
  eventsOf,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  refused,
  statusIdOf,
  storedRows,
  taskAction,
  written,
} from "./task-fixtures.ts";

test("a page of duplicates uses one list query at either page size", async () => {
  const { w, eng, original } = await setup();
  await w.pool.query(
    `with aliases as (
      insert into task_alias (project_id, number, task_id)
        select $1, n, uuidv7() from generate_series(1, 300) n returning *
    ), copies as (
      insert into task (id, project_id, number, creator_id, title, status_id, canceled_at)
      select task_id, project_id, number, $2, 'Task ' || number, $3, now() from aliases returning id
    )
    insert into task_duplicate(source_id,target_id) select id,$4 from copies`,
    [
      eng.id,
      original.creatorId,
      await statusIdOf(w, "ENG", "canceled"),
      original.id,
    ],
  );
  const read = async (limit: number) => {
    using queries = vi.spyOn(pg.Client.prototype, "query");
    const page = await listTasks(
      w,
      w.admin,
      `statusType=canceled&limit=${limit}`,
    );
    expect(page.data.map((t) => t.duplicateOf)).toEqual(
      Array(limit).fill(original.identifier),
    );
    const statements = queries.mock.calls.map(
      ([query]: [string | { text: string }, ...unknown[]]) =>
        typeof query === "string" ? query : query.text,
    );
    expect(
      statements.filter((text) => text.includes("task_duplicate")),
    ).toHaveLength(1);
    return statements.length;
  };
  expect(await read(100)).toBe(await read(1));
});

test("undefined values do not count as edits beside duplicateOf", () => {
  for (const duplicateOf of ["ENG-1", null]) {
    expect(
      UpdateTask.safeParse({
        duplicateOf,
        title: undefined,
        statusId: undefined,
      }).success,
    ).toBe(true);
    expect(UpdateTask.safeParse({ duplicateOf, priority: 0 }).success).toBe(
      false,
    );
  }
});

async function setup() {
  const w = await setUpWorkspace();
  const { admin, app } = w;
  const eng = await createProject(w, admin, "ENG");
  const ops = await createProject(w, admin, "OPS");
  const make = (projectId = eng.id, fields = {}) =>
    newTask(w, admin, { projectId, title: "Check exports", ...fields });
  const original = await make(ops.id);
  const detail = async (id: string, as = admin) => {
    const sent = await send(app, "GET", `/api/v1/tasks/${id}`, { as });
    expect(sent.status, sent.text).toBe(200);
    return TaskDetail.parse(sent.body);
  };
  const edit = (
    id: string,
    duplicateOf: string | null,
    as = admin,
    headers = {},
  ) => patchTask(w, as, id, { duplicateOf }, headers);
  return { w, admin, eng, ops, original, make, detail, edit };
}

test("marking and undoing each status records just the normal status changes", async () => {
  const { w, eng, original, make, detail, edit } = await setup();
  const by = await person(w, "editor");
  await setMember(w, "ENG", by.id);
  await setMember(w, "OPS", by.id);
  const canceled = await statusIdOf(w, "ENG", "canceled");
  await addStatus(w, "ENG", "Intake", "triage");
  const other = await addStatus(w, "ENG", "Withdrawn", "canceled");
  for (const type of StatusType.options) {
    const closed = type === "canceled";
    const statusId = closed ? other.id : await statusIdOf(w, "ENG", type);
    const copy = await make(eng.id, { statusId });
    const check = async (changes: number, notices: number) => {
      expect((await eventsOf(w, copy.id)).map((e) => e.type)).toEqual([
        "task.created",
        ...Array(changes).fill("task.updated"),
      ]);
      expect(await storedRows(w, "task_change", copy.id)).toBe(changes + 1);
      await fanOut(database(w.pool));
      expect(
        (
          await w.pool.query("select type from notification where task_id=$1", [
            copy.id,
          ])
        ).rows,
      ).toEqual(Array(notices).fill({ type: "taskStatusChanged" }));
    };
    const mark = await edit(
      copy.identifier,
      original.identifier,
      by.credentials,
    );
    const result = written(mark);
    expect(mark.body).not.toHaveProperty("task.duplicateOf");
    expect(result.task).toMatchObject({
      version: closed ? 1 : 2,
      statusId: closed ? other.id : canceled,
    });
    if (closed) expect(result.task.updatedAt).toBe(copy.updatedAt);
    expect(result.change?.change.actorId ?? null).toBe(closed ? null : by.id);
    expect(await detail(copy.id)).toMatchObject({
      duplicateOf: original.identifier,
      duplicates: [],
    });
    expect(await detail(original.id)).toMatchObject({
      duplicateOf: null,
      duplicates: [copy.identifier],
      version: 1,
    });
    expect(written(await edit(copy.id, original.id)).task.version).toBe(
      result.task.version,
    );
    await check(closed ? 0 : 1, closed ? 0 : 1);
    expect(
      written(await edit(copy.id, null, by.credentials)).task,
    ).toMatchObject({ statusId, version: closed ? 1 : 3 });
    expect(written(await edit(copy.id, null))).toMatchObject({
      task: { version: closed ? 1 : 3 },
      change: null,
    });
    await check(closed ? 0 : 2, closed ? 0 : type === "completed" ? 2 : 1);
  }
});

test("each mark stands alone and a visible original must be removed before replacement", async () => {
  const { w, admin, eng, original, make, edit } = await setup();
  const copy = await make();
  const third = await make();
  const duplicateOf = original.id;
  const reader = await personalToken(w, admin, ["read"]);
  expect((await edit(copy.id, duplicateOf, reader)).status).toBe(403);
  expect(
    (
      await postTask(w, admin, {
        projectId: eng.id,
        title: "Copy",
        duplicateOf,
      })
    ).status,
  ).toBe(400);
  expect(
    (await patchTask(w, admin, copy.id, { duplicateOf: null, title: "Copy" }))
      .status,
  ).toBe(400);
  expect((await edit(copy.id, copy.identifier)).status).toBe(422);
  expect((await edit(copy.id, "ENG-999")).status).toBe(404);
  written(await edit(copy.id, original.id));
  expect((await edit(copy.id, third.id)).status).toBe(422);
  expect((await edit(third.id, copy.id)).status).toBe(422);
  await taskAction(w, admin, copy.id, "archive");
  expect((await edit(copy.id, null)).status).toBe(422);
  await taskAction(w, admin, third.id, "archive");
  expect((await edit(original.id, third.id)).status).toBe(422);
});

test("only one competing mark wins and the same write can be replayed", async () => {
  const { original, make, edit, detail } = await setup();
  const copy = await make();
  const other = await make();
  const mark = (id: string) =>
    edit(copy.id, id, undefined, { "If-Match": '"1"', "Idempotency-Key": id });
  const targets = [original, other];
  const results = await Promise.all(targets.map((t) => mark(t.id)));
  expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
  const winner = targets.find((_, i) => results[i]?.status === 200);
  if (!winner) throw Error("No winning mark");
  const replay = await mark(winner.id);
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(written(replay).task.version).toBe(2);
  expect((await detail(copy.id)).duplicateOf).toBe(winner.identifier);
  for (const value of [winner.id, null])
    expect(
      (await edit(copy.id, value, undefined, { "If-Match": '"1"' })).status,
    ).toBe(412);
  written(await edit(copy.id, null));
  expect(
    (await edit(copy.id, null, undefined, { "If-Match": '"2"' })).status,
  ).toBe(412);
});

test("opposite marks leave one direct link and no cycle", async () => {
  const { original, make, edit, detail } = await setup();
  const copy = await make();
  const answers = await Promise.all([
    edit(copy.id, original.id),
    edit(original.id, copy.id),
  ]);
  expect(answers.map((r) => r.status).sort()).toEqual([200, 422]);
  const pair = await Promise.all([detail(original.id), detail(copy.id)]);
  expect(pair.filter((t) => t.duplicateOf)).toHaveLength(1);
});

test("a hidden mark and its removal leave the canceled copy, timeline and list byte-identical", async () => {
  const { w, admin, original, make, detail, edit } = await setup();
  const copy = await make(undefined, {
    statusId: await statusIdOf(w, "ENG", "canceled"),
  });
  const viewer = await person(w, "viewer");
  await setMember(w, "ENG", viewer.id);
  const read = async () => {
    const path = `/api/v1/tasks/${copy.id}`;
    return Promise.all(
      [path, `${path}/timeline`, "/api/v1/tasks"].map(async (url) => {
        const response = await send(w.app, "GET", url, {
          as: viewer.credentials,
        });
        expect(response.status, response.text).toBe(200);
        return response.text;
      }),
    );
  };
  const before = await read();
  for (const duplicateOf of [original.identifier, null]) {
    refused(
      await edit(copy.id, duplicateOf, admin, { "If-Match": '"2"' }),
      "precondition-failed",
    );
    const result = written(
      await edit(copy.id, duplicateOf, admin, { "If-Match": '"1"' }),
    );
    expect((await detail(copy.id)).duplicateOf).toBe(duplicateOf);
    expect(await read()).toEqual(before);
    expect(result).toEqual({ task: copy, change: null });
  }
});

test("a hidden link behaves like no link for reads, undo, replay and replacement", async () => {
  const { w, admin, original, make, edit, detail } = await setup();
  const copy = await make();
  const other = await make();
  const viewer = await person(w, "viewer");
  const as = viewer.credentials;
  await setMember(w, "ENG", viewer.id);
  await setMember(w, "OPS", viewer.id);
  const mark = () =>
    edit(copy.id, original.id, as, { "Idempotency-Key": "mark" });
  written(await mark());
  await act(w, admin, "DELETE", `/api/v1/teams/OPS/members/${viewer.id}`);
  refused(await mark(), "not-found");
  refused(await edit(copy.id, original.id, as), "not-found");
  refused(await edit(original.id, null, as), "not-found");
  expect((await detail(copy.id, as)).duplicateOf).toBeNull();
  expect(
    (await listTasks(w, as)).data.find((t) => t.id === copy.id)?.duplicateOf,
  ).toBeNull();
  expect(written(await edit(copy.id, null, as)).task.version).toBe(2);
  expect((await detail(copy.id)).duplicateOf).toBe(original.identifier);
  const reader = await person(w, "reader");
  await setMember(w, "OPS", reader.id);
  expect((await detail(original.id, reader.credentials)).duplicates).toEqual(
    [],
  );
  refused(await edit(original.id, copy.id, reader.credentials), "not-found");
  written(await edit(copy.id, other.id, as));
  expect((await detail(original.id)).duplicates).toEqual([]);
  expect(written(await edit(copy.id, null, as))).toMatchObject({
    task: { version: 2, canceledAt: expect.any(String) },
    change: null,
  });
});

test("undo uses the current team's first unstarted status after a move or status removal", async () => {
  const { w, admin, ops, original, make, detail, edit } = await setup();
  const saved = await addStatus(w, "ENG", "Review", "started");
  const copy = await make(undefined, { statusId: saved.id });
  written(await edit(copy.id, original.id));
  const todo = await statusIdOf(w, "ENG", "unstarted");
  await act(w, admin, "DELETE", `/api/v1/statuses/${saved.id}?moveTo=${todo}`);
  expect(written(await edit(copy.id, null)).task.statusId).toBe(todo);
  written(await edit(copy.id, original.id));
  const moved = written(
    await patchTask(w, admin, copy.id, { teamId: ops.id }),
  ).task;
  expect((await detail(original.id)).duplicates).toEqual([moved.identifier]);
  expect(written(await edit(copy.id, null)).task.statusId).toBe(
    await statusIdOf(w, "OPS", "unstarted"),
  );
});

test("a writer that only changes status clears the outgoing link on reopening", async () => {
  const { w, admin, original, make, edit, detail } = await setup();
  const middle = await make();
  const copy = await make();
  written(await edit(copy.id, middle.id));
  written(await edit(middle.id, original.id));
  await w.pool.query(
    "update task set canceled_at=null,status_id=$2 where id=$1",
    [middle.id, middle.statusId],
  );
  written(
    await patchTask(w, admin, middle.id, {
      statusId: await statusIdOf(w, "ENG", "canceled"),
    }),
  );
  expect(await detail(middle.id)).toMatchObject({
    duplicateOf: null,
    duplicates: [copy.identifier],
  });
  written(
    await patchTask(w, admin, copy.id, {
      statusId: await statusIdOf(w, "ENG", "completed"),
    }),
  );
  expect((await detail(middle.id)).duplicates).toEqual([]);
});

test("marking the last open child releases its dependents once", async () => {
  const { w, admin, original, make, edit } = await setup();
  const parent = await make();
  const copy = await make(undefined, { parentId: parent.id });
  const waiting = await make();
  expect((await link(w, admin, waiting.id, copy.id)).status).toBeLessThan(300);
  written(await edit(copy.id, original.id));
  written(await edit(copy.id, original.id));
  written(await edit(copy.id, null));
  expect(
    (await eventsOf(w, parent.id)).filter(
      (e) => e.type === "task.children_resolved",
    ),
  ).toHaveLength(1);
  expect(
    (await eventsOf(w, waiting.id)).filter((e) => e.type === "task.unblocked"),
  ).toHaveLength(1);
});

test("links follow a completed original through a move, archive, team restoration and purge", async () => {
  const { w, admin, original, make, detail, edit } = await setup();
  const team = await createProject(w, admin, "NEW");
  const first = await make();
  written(await edit(first.id, original.id));
  const moved = written(
    await patchTask(w, admin, original.id, {
      teamId: team.id,
      statusId: await statusIdOf(w, "NEW", "completed"),
    }),
  ).task;
  const second = await make();
  written(await edit(second.id, original.identifier));
  await taskAction(w, admin, original.id, "archive");
  const copies = [first, second].sort((a, b) => a.id.localeCompare(b.id));
  expect((await detail(moved.id)).duplicates).toEqual(
    copies.map((t) => t.identifier),
  );
  expect((await listTasks(w, admin)).data.map((t) => t.duplicateOf)).toEqual([
    moved.identifier,
    moved.identifier,
  ]);
  const changeTeam = async (path: string, body: object) => {
    const result = await send(w.app, "POST", path, {
      as: admin,
      body,
      headers: { "Idempotency-Key": randomUUID() },
    });
    expect(result.status, result.text).toBeLessThan(300);
  };
  const remove = async () => {
    const preview = await send(
      w.app,
      "GET",
      "/api/v1/teams/NEW/deletion-preview",
      { as: admin },
    );
    const { token } = TeamDeletionPreview.parse(preview.body);
    await changeTeam("/api/v1/teams/NEW/delete", {
      key: "NEW",
      token,
    });
  };
  await remove();
  expect((await detail(first.id)).duplicateOf).toBeNull();
  expect(written(await edit(first.id, null)).task.version).toBe(2);
  await changeTeam(`/api/v1/deleted-teams/${team.id}/restore`, {
    generation: 1,
  });
  expect((await detail(first.id)).duplicateOf).toBe(moved.identifier);
  await remove();
  await w.pool.query(
    "update project set deleted_at=now()-interval '720 hours',deletion_deadline=now() where id=$1",
    [team.id],
  );
  await purgeDueTeams(database(w.pool));
  expect(
    (await w.pool.query("select id from task where id=$1", [moved.id])).rows,
  ).toEqual([]);
  expect(await detail(first.id)).toMatchObject({
    duplicateOf: null,
    canceledAt: expect.any(String),
    version: 2,
  });
});
