import { ActivityPage, type Task, Timeline } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  agentToken,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import {
  act,
  addStatus,
  commentOn,
  listTasks,
  patchTask,
  person,
  postTask,
  projectWithStatuses,
  refused,
  storedRows,
  type TestProject,
  written,
} from "./task-fixtures.ts";

async function environment() {
  const workspace = await setUpWorkspace();
  const reader = await person(workspace, "reader");
  const writer = await person(workspace, "writer");
  const shared = await projectWithStatuses(
    workspace,
    reader.credentials,
    "SHR",
  );
  const hidden = await projectWithStatuses(
    workspace,
    writer.credentials,
    "HID",
  );
  await setMember(
    workspace,
    shared.key,
    writer.id,
    "member",
    reader.credentials,
  );
  const raw = (query = "", as = reader.credentials) =>
    send(workspace.app, "GET", `/api/v1/activity?${query}`, { as });
  const feed = async (query = "", as = reader.credentials) => {
    const response = await raw(query, as);
    expect(response.status, response.text).toBe(200);
    return ActivityPage.parse(response.body);
  };
  const create = async (title: string, team = shared, extra = {}) =>
    written(
      await postTask(workspace, writer.credentials, {
        projectId: team.id,
        title,
        ...extra,
      }),
      201,
    );
  const change = async (task: Task, body: Record<string, unknown>) =>
    written(await patchTask(workspace, writer.credentials, task.id, body));
  const comment = (task: Task, body: string, as = writer.credentials) =>
    commentOn(workspace, as, task.id, body);
  const remove = (team: TestProject) =>
    act(
      workspace,
      reader.credentials,
      "DELETE",
      `/api/v1/projects/${team.key}/members/${reader.id}`,
    );
  return {
    workspace,
    reader,
    writer,
    shared,
    hidden,
    raw,
    feed,
    create,
    change,
    comment,
    remove,
  };
}

test("existing task writes and comments appear without backfill, duplicate creation, or feed writes", async () => {
  const { workspace, writer, create, change, comment, feed } =
    await environment();
  async function unrelatedRowCounts() {
    const { rows: tables } = await workspace.pool.query<{ name: string }>(
      `select quote_ident(tablename) as name from pg_tables
       where schemaname = 'public' and tablename not in (
         'task', 'task_alias', 'task_change', 'comment', 'task_subscriber',
         'event', 'event_log_head', 'rate_limit_bucket'
       ) order by tablename`,
    );
    const counts = new Map<string, number>();
    for (const { name } of tables) {
      const { rows } = await workspace.pool.query<{ count: number }>(
        `select count(*)::integer as count from ${name}`,
      );
      counts.set(name, rows[0]?.count ?? 0);
    }
    return counts;
  }
  const before = await unrelatedRowCounts();
  const { task, change: creation } = await create("Before");
  const edited = await change(task, { title: "After" });
  const discussion = await comment(task, "Existing discussion");
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
  expect(await storedRows(workspace, "comment", task.id)).toBe(1);
  const { data } = await feed();
  expect(data.map(({ kind, id }) => [kind, id])).toEqual([
    ["comment", discussion.id],
    ["change", edited.change?.change.id],
    ["created", creation?.change.id],
  ]);
  for (const entry of data) {
    expect(entry.actor).toMatchObject({
      id: writer.id,
      kind: "human",
      name: "writer",
    });
    expect(entry.task).toEqual({
      id: task.id,
      identifier: task.identifier,
      projectId: task.projectId,
      title: "After",
    });
  }
  expect(data.find((item) => item.kind === "change")?.changes).toEqual(
    edited.change?.change.changes,
  );
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
  expect(await storedRows(workspace, "comment", task.id)).toBe(1);
  expect(await unrelatedRowCounts()).toEqual(before);
});

test("SQL visibility fills pages before ordering and limiting across hidden creations, changes and hundreds of comments, with admin parity to GET /tasks", async () => {
  const {
    workspace,
    reader,
    writer,
    shared,
    hidden,
    create,
    change,
    feed,
    raw,
  } = await environment();
  const visible = await create("Visible");
  await workspace.pool.query(
    `insert into comment (task_id, author_id, author_kind, type, body, created_at)
     select $1, $2, 'human', 'comment', 'Visible note', $3::timestamptz + i * interval '1 millisecond'
     from generate_series(1, 7) i`,
    [visible.task.id, writer.id, visible.task.createdAt],
  );
  const secret = await create("Hidden", hidden);
  const status = await change(secret.task, {
    statusId: hidden.statuses.started,
  });
  const assignment = await change(secret.task, { assigneeId: writer.id });
  const handoff = await change(secret.task, {
    assigneeId: null,
    handoffNote: "Hidden handoff note",
  });
  const hiddenChangeIds = [status, assignment, handoff].map(({ change }) => {
    if (!change) throw new Error("Expected a hidden task change");
    return change.change.id;
  });
  await workspace.pool.query(
    `insert into comment (task_id, author_id, author_kind, type, body, created_at)
     select $1, $2, 'human', 'comment', 'Hidden note', $3::timestamptz + i * interval '1 millisecond'
     from generate_series(100, 400) i`,
    [secret.task.id, writer.id, secret.task.createdAt],
  );
  const visiblePages = [];
  let cursor: string | null = null;
  do {
    const response = await raw(`limit=4${cursor ? `&cursor=${cursor}` : ""}`);
    expect(response.status, response.text).toBe(200);
    for (const secretValue of [
      ...hiddenChangeIds,
      hidden.id,
      "HID project",
      secret.task.id,
      secret.task.identifier,
      secret.task.title,
      "Hidden note",
      "Hidden handoff note",
    ]) {
      expect(response.text).not.toContain(secretValue);
    }
    const page = ActivityPage.parse(response.body);
    expect(page.data).toHaveLength(4);
    expect(page.data.every(({ task }) => task.id === visible.task.id)).toBe(
      true,
    );
    visiblePages.push(...page.data);
    expect(visiblePages.length).toBeLessThanOrEqual(8);
    cursor = page.nextCursor;
  } while (cursor);
  expect(visiblePages).toHaveLength(8);
  for (const team of [shared, hidden])
    await act(
      workspace,
      workspace.admin,
      "POST",
      `/api/v1/teams/${team.key}/join`,
    );
  for (const as of [reader.credentials, workspace.admin]) {
    const taskIds = (await listTasks(workspace, as)).data
      .map(({ id }) => id)
      .sort();
    const projects = (await feed("kind=created", as)).data
      .map(({ task }) => task.projectId)
      .sort();
    expect(
      (await feed("kind=created", as)).data.map(({ task }) => task.id).sort(),
    ).toEqual(taskIds);
    expect(projects).toEqual(
      (as === workspace.admin ? [shared.id, hidden.id] : [shared.id]).sort(),
    );
  }
});

test("removing project membership immediately removes entries from fresh pages and old cursors", async () => {
  const {
    writer,
    reader,
    workspace,
    create,
    comment,
    hidden,
    feed,
    raw,
    remove,
  } = await environment();
  await setMember(
    workspace,
    hidden.key,
    reader.id,
    "member",
    writer.credentials,
  );
  const privateTask = (await create("Revoked", hidden)).task;
  const publicTask = (await create("Kept")).task;
  const middle = await comment(privateTask, "Hidden middle");
  const recent = await comment(publicTask, "Visible newest");
  const first = await feed("limit=2");
  expect(first.data.map(({ id }) => id)).toEqual([recent.id, middle.id]);
  expect(first.nextCursor).toBeTruthy();
  await remove(hidden);
  for (const [query, ids] of [
    ["", [publicTask.id, publicTask.id]],
    [`cursor=${first.nextCursor}`, [publicTask.id]],
  ] as const) {
    const response = await raw(query);
    expect(response.status, response.text).toBe(200);
    expect(
      ActivityPage.parse(response.body).data.map(({ task }) => task.id),
    ).toEqual(ids);
    for (const value of [
      hidden.id,
      "HID project",
      privateTask.id,
      privateTask.identifier,
      privateTask.title,
      middle.id,
      "Hidden middle",
    ]) {
      expect(response.text).not.toContain(value);
    }
  }
});

test("a moved task keeps timeline changes while the unreadable old status side is null and old team metadata stays private", async () => {
  const {
    workspace,
    reader,
    writer,
    shared,
    hidden,
    create,
    change,
    feed,
    raw,
  } = await environment();
  const oldStatus = await addStatus(
    workspace,
    hidden.key,
    "Confidential status name",
    "started",
    writer.credentials,
  );
  const { task } = await create("Moved task", hidden, {
    statusId: oldStatus.id,
  });
  const moved = await change(task, {
    projectId: shared.id,
    statusId: shared.statuses.started,
  });
  const response = await feed("kind=status");
  expect(response.data).toEqual([
    expect.objectContaining({
      id: moved.change?.change.id,
      changes: moved.change?.change.changes,
      task: {
        id: task.id,
        projectId: shared.id,
        identifier: moved.task.identifier,
        title: task.title,
      },
      status: {
        from: null,
        to: {
          id: shared.statuses.started,
          name: "In Progress",
          type: "started",
          color: expect.any(String),
        },
      },
    }),
  ]);
  const timeline = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${task.id}/timeline`,
    { as: reader.credentials },
  );
  expect(Timeline.parse(timeline.body).data).toContainEqual(
    expect.objectContaining({ change: moved.change?.change }),
  );
  const rawFeed = await raw();
  expect(rawFeed.status, rawFeed.text).toBe(200);
  for (const value of [oldStatus.name, "HID project"]) {
    expect(rawFeed.text).not.toContain(value);
  }
  for (const value of [hidden.id, task.identifier]) {
    expect(rawFeed.text.split(JSON.stringify(value))).toHaveLength(2);
  }
});

test("shared project changes name visible sides and hide both the name and ID of unreadable sides for members and MCP callers", async () => {
  const { workspace, writer, reader, shared, hidden, create, change } =
    await environment();
  await act(
    workspace,
    workspace.admin,
    "POST",
    `/api/v1/teams/${shared.key}/join`,
  );
  const projects = outcomes(workspace, writer.credentials);
  const outcome = result(
    await projects.create({
      name: "Confidential shared project",
      leadTeamId: hidden.id,
      teamIds: [shared.id],
    }),
    201,
  );
  const visible = result(
    await projects.create({
      name: "Visible shared project",
      leadTeamId: shared.id,
    }),
    201,
  );
  const { task } = await create("Task with shared project history");
  const linked = await change(task, { outcomeId: outcome.id });
  const switched = await change(task, { outcomeId: visible.id });
  const unlinked = await change(task, { outcomeId: null });
  result(await projects.edit(outcome.id, { teamIds: [hidden.id] }));
  const adminToken = await personalToken(workspace, workspace.admin, ["read"]);
  for (const [request, canSeeProject] of [
    [{ as: reader.credentials }, false],
    [{ as: writer.credentials }, true],
    [{ as: workspace.admin }, false],
    [{ as: adminToken, headers: { "Resolay-Client": "mcp" } }, false],
  ] as const) {
    const timeline = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks/${task.id}/timeline`,
      request,
    );
    expect(timeline.status, timeline.text).toBe(200);
    const history = Timeline.parse(timeline.body).data.flatMap((item) =>
      item.kind === "change" && item.change.changes.outcomeId
        ? [{ id: item.change.id, changes: item.change.changes }]
        : [],
    );
    const response = await send(
      workspace.app,
      "GET",
      "/api/v1/activity",
      request,
    );
    expect(response.status, response.text).toBe(200);
    const changes = ActivityPage.parse(response.body).data.filter(
      (entry) => entry.kind === "change",
    );
    expect(changes.map(({ id, changes }) => ({ id, changes }))).toEqual(
      history.toReversed(),
    );
    const visibleSide = { id: visible.id, name: visible.name };
    const confidentialSide = canSeeProject
      ? { id: outcome.id, name: outcome.name }
      : null;
    expect(changes).toMatchObject([
      {
        id: unlinked.change?.change.id,
        changes: { outcomeId: { from: visible.id, to: null } },
        outcome: { from: visibleSide, to: null },
      },
      {
        id: switched.change?.change.id,
        changes: {
          outcomeId: canSeeProject
            ? { from: outcome.id, to: visible.id }
            : { from: null, to: visible.id, fromHidden: { hidden: true } },
        },
        outcome: { from: confidentialSide, to: visibleSide },
      },
      {
        id: linked.change?.change.id,
        changes: {
          outcomeId: canSeeProject
            ? { from: null, to: outcome.id }
            : { from: null, to: null, toHidden: { hidden: true } },
        },
        outcome: { from: null, to: confidentialSide },
      },
    ]);
    if (!canSeeProject) {
      expect(response.text).not.toContain(outcome.id);
      expect(response.text).not.toContain(outcome.name);
    }
  }
});

test("deleted discussion is excluded, deleted handoff is null, and serialized JSON never contains deleted bodies", async () => {
  const { workspace, writer, reader, create, change, comment, raw, feed } =
    await environment();
  const { task } = await create("Deletion");
  const note = await comment(task, "Deleted discussion body");
  const handoff = await change(task, {
    assigneeId: reader.id,
    handoffNote: "Deleted handoff body",
  });
  for (const id of [note.id, handoff.change?.handoff?.id]) {
    expect(id).toBeTruthy();
    await act(
      workspace,
      writer.credentials,
      "DELETE",
      `/api/v1/comments/${id}`,
    );
  }
  expect((await feed()).data).toEqual([
    expect.objectContaining({
      id: handoff.change?.change.id,
      kind: "change",
      handoff: null,
    }),
    expect.objectContaining({ kind: "created" }),
  ]);
  expect((await raw()).text).not.toMatch(
    /Deleted discussion body|Deleted handoff body/,
  );
});

test("a handoff note folds into its single change with an excerpt and resolved assignment names", async () => {
  const { reader, writer, create, change, feed } = await environment();
  const { task } = await create("Handoff");
  const result = await change(task, {
    assigneeId: reader.id,
    delegateId: writer.id,
    handoffNote: "**Take** this over.",
  });
  const { data } = await feed("kind=assignment,comment");
  expect(data).toEqual([
    expect.objectContaining({
      id: result.change?.change.id,
      kind: "change",
      handoff: { id: result.change?.handoff?.id, excerpt: "Take this over." },
      assignee: {
        from: null,
        to: expect.objectContaining({ id: reader.id, name: "reader" }),
      },
      delegate: {
        from: null,
        to: expect.objectContaining({ id: writer.id, name: "writer" }),
      },
    }),
  ]);
  expect((await feed("kind=comment")).data).toEqual([]);
});

test("a creation handoff appears once as a created excerpt and deletion removes the note from the raw response", async () => {
  const { workspace, reader, writer, create, feed, raw } = await environment();
  const body = "**Take** the initial handoff.";
  const creation = await create("Assigned at creation", undefined, {
    assigneeId: reader.id,
    handoffNote: body,
  });
  const note = creation.change?.handoff;
  if (!note) throw new Error("Expected a creation handoff");
  const expected = {
    id: creation.change?.change.id,
    kind: "created",
    handoff: { id: note.id, excerpt: "Take the initial handoff." },
  };
  expect((await feed()).data).toEqual([expect.objectContaining(expected)]);
  const discussions = await raw("kind=comment");
  expect(discussions.status, discussions.text).toBe(200);
  expect(ActivityPage.parse(discussions.body).data).toEqual([]);
  expect(discussions.text).not.toContain(note.id);
  expect(discussions.text).not.toContain("initial handoff");

  await act(
    workspace,
    writer.credentials,
    "DELETE",
    `/api/v1/comments/${note.id}`,
  );
  const response = await raw();
  expect(response.status, response.text).toBe(200);
  expect(ActivityPage.parse(response.body).data).toEqual([
    expect.objectContaining({ ...expected, handoff: null }),
  ]);
  expect(response.text).not.toContain(note.id);
  expect(response.text).not.toContain("initial handoff");
});

test("identical timestamps mix creation, change and comment rows in descending ID order exactly once with limit 1, 2 and 3", async () => {
  const { workspace, create, change, comment, feed } = await environment();
  const at = "2026-01-02T03:04:05.678000Z";
  const expected = [];
  for (const title of ["One", "Two", "Three"]) {
    const made = await create(title);
    const edited = await change(made.task, { title: `${title} edited` });
    const note = await comment(made.task, title);
    expected.push(
      [made.change?.change.id, "created"],
      [edited.change?.change.id, "change"],
      [note.id, "comment"],
    );
  }
  for (const table of ["task", "task_change", "comment"]) {
    await workspace.pool.query(`update ${table} set created_at = $1`, [at]);
  }
  for (const limit of [1, 2, 3]) {
    const actual = [];
    let cursor: string | null = null;
    do {
      const next: ActivityPage = await feed(
        `limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
      );
      for (const entry of next.data) {
        expect(entry.at).toBe(at);
        actual.push([entry.id, entry.kind]);
      }
      expect(actual.length).toBeLessThanOrEqual(expected.length);
      cursor = next.nextCursor;
    } while (cursor);
    expect(actual).toEqual(
      expected.sort(([a], [b]) => String(b).localeCompare(String(a))),
    );
  }
});

test("response timestamps keep distinct microseconds within one millisecond and limit one pages tied timestamps in ID order", async () => {
  const { workspace, writer, create, feed } = await environment();
  const { task, change: creation } = await create("Precise activity");
  const db = await workspace.pool.connect();
  const params = [task.id, writer.id];
  let expected: { id: string; kind: string; at: string }[];
  try {
    await db.query("begin");
    await db.query(
      "update task_change set created_at = '2000-01-01T00:00:00Z'",
    );
    await db.query(
      `insert into task_change (task_id, actor_id, changes, created_at)
       values ($1, $2, '{"priority":{"from":0,"to":1}}', '2000-01-01T00:00:00.123456Z')`,
      params,
    );
    await db.query(
      `insert into comment (task_id, author_id, author_kind, type, body, created_at)
       values ($1, $2, 'human', 'comment', 'Precise note', '2000-01-01T00:00:00.123455Z')`,
      params,
    );
    const change = await db.query(
      `insert into task_change (task_id, actor_id, changes)
       values ($1, $2, '{"priority":{"from":1,"to":2}}')
       returning created_at::text as at`,
      params,
    );
    const discussion = await db.query(
      `insert into comment (task_id, author_id, author_kind, type, body)
       values ($1, $2, 'human', 'comment', 'Default timestamp note')
       returning created_at::text as at`,
      params,
    );
    expect(change.rows[0]?.at).toBeTruthy();
    expect(change.rows[0]?.at).toBe(discussion.rows[0]?.at);
    const order = await db.query<{ id: string; kind: string; at: string }>(
      `select id, kind, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
       from (
         select id, case when id = $1 then 'created' else 'change' end as kind, created_at
         from task_change
         union all
         select id, 'comment', created_at from comment
       ) as history
       order by created_at desc, id desc`,
      [creation?.change.id],
    );
    expected = order.rows;
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }

  expect(expected).toHaveLength(5);
  const { data } = await feed();
  expect(data.map(({ id, kind, at }) => ({ id, kind, at }))).toEqual(expected);
  expect(data.slice(2, 4).map(({ at }) => at)).toEqual([
    "2000-01-01T00:00:00.123456Z",
    "2000-01-01T00:00:00.123455Z",
  ]);
  const seen = [];
  let cursor: string | null = null;
  do {
    const page: ActivityPage = await feed(
      `limit=1${cursor ? `&cursor=${cursor}` : ""}`,
    );
    expect(page.data).toHaveLength(1);
    seen.push(...page.data.map(({ id, kind, at }) => ({ id, kind, at })));
    expect(seen.length).toBeLessThanOrEqual(expected.length);
    cursor = page.nextCursor;
  } while (cursor);
  expect(seen).toEqual(expected);
});

test("a scoped activity cursor rejects a year-zero timestamp", async () => {
  const { create, comment, feed, raw } = await environment();
  const { task } = await create("Cursor scope");
  await comment(task, "A second entry");
  const { nextCursor } = await feed("limit=1");
  expect(nextCursor).toBeTypeOf("string");
  if (nextCursor === null) throw new Error("Expected another activity page");
  expect((await feed(`limit=1&cursor=${nextCursor}`)).data).toHaveLength(1);
  const yearZero = Buffer.from(nextCursor, "base64url")
    .toString("utf8")
    .replace(/^\S+/, "0000-01-01T00:00:00.000000Z");
  const cursor = Buffer.from(yearZero).toString("base64url");
  expect(refused(await raw(`cursor=${cursor}`), "validation")).toMatchObject({
    errors: [{ in: "query", pointer: "/cursor", detail: "Unknown cursor." }],
  });
});

test("an activity cursor returns unknown cursor validation after a change of reader, actor filter, kind filter or joined filter", async () => {
  const { reader, writer, create, comment, feed, raw } = await environment();
  const { task } = await create("Cursor scope");
  await comment(task, "First note");
  await comment(task, "Second note");
  const kinds = "kind=created,comment";
  const actor = `actorId=${writer.id}`;
  const { nextCursor } = await feed(`limit=1&${kinds}&${actor}`);
  expect(nextCursor).toBeTruthy();
  const cursor = `cursor=${nextCursor}`;
  expect(
    (await feed(`${cursor}&${actor}&kind=comment&kind=created`)).data,
  ).toHaveLength(2);

  const changes = ["reader", "actor filter", "kind filter", "joined filter"];
  for (const changed of changes) {
    const query = [
      cursor,
      changed === "kind filter" ? "kind=comment" : kinds,
      changed === "actor filter" ? `actorId=${reader.id}` : actor,
      changed === "joined filter" ? "joined=true" : "",
    ].join("&");
    const response = await raw(
      query,
      changed === "reader" ? writer.credentials : reader.credentials,
    );
    expect([changed, refused(response, "validation")]).toMatchObject([
      changed,
      {
        errors: [
          { in: "query", pointer: "/cursor", detail: "Unknown cursor." },
        ],
      },
    ]);
  }
});

test("joined=true keeps the entries of the teams the caller has joined, also for a workspace owner visiting public teams", async () => {
  const { workspace, reader, shared, hidden, create, feed } =
    await environment();
  const owner = workspace.admin;
  const { task: open } = await create("Shared work");
  await create("Hidden work", hidden);
  await act(
    workspace,
    reader.credentials,
    "PATCH",
    `/api/v1/teams/${shared.key}`,
    { visibility: "public" },
  );
  const tasksOf = async (query: string) =>
    (await feed(query, owner)).data.map((entry) => entry.task.id);
  expect(await tasksOf("")).toEqual([open.id]);
  expect(await tasksOf("joined=true")).toEqual([]);
  await act(workspace, owner, "POST", `/api/v1/teams/${shared.key}/join`);
  expect(await tasksOf("joined=true")).toEqual([open.id]);
  await create("More shared work");
  const first = await feed("joined=true&limit=1", owner);
  const rest = await feed(`joined=true&cursor=${first.nextCursor}`, owner);
  expect(rest.data.map((entry) => entry.task.id)).toEqual([open.id]);
}, 30_000);

test("an existing cursor continues without repeats or gaps after new writes, which appear on a fresh first page", async () => {
  const { workspace, create, change, comment, feed } = await environment();
  const { task } = await create("Before");
  await change(task, { title: "After" });
  await comment(task, "First note");
  await workspace.pool.query(
    "update task_change set created_at = created_at - interval '1 day'",
  );
  await workspace.pool.query(
    "update task set created_at = created_at - interval '1 day'",
  );
  await workspace.pool.query(
    "update comment set created_at = created_at - interval '1 day'",
  );
  const all = await feed();
  const first = await feed("limit=1");
  const newer = await comment(task, "Newest");
  expect(first.nextCursor).toBeTruthy();
  expect((await feed(`cursor=${first.nextCursor}`)).data).toEqual(
    all.data.slice(1),
  );
  expect((await feed("limit=1")).data[0]?.id).toBe(newer.id);
});

test("actor filters work for people and agents, every kind and combination matches once, and invalid filters return validation", {
  timeout: 20_000,
}, async () => {
  const {
    workspace,
    reader,
    writer,
    shared,
    create,
    change,
    comment,
    feed,
    raw,
  } = await environment();
  const agent = await addAgent(workspace, "reporter");
  await setMember(
    workspace,
    shared.key,
    agent.id,
    "member",
    reader.credentials,
  );
  const { task, change: created } = await create("Filter");
  const other = await change(task, { title: "Retitled", priority: 1 });
  const status = await change(task, { statusId: shared.statuses.started });
  const assignment = await change(task, { delegateId: agent.id });
  const both = await change(task, {
    statusId: shared.statuses.done,
    assigneeId: reader.id,
  });
  const humanNote = await comment(task, "Human note");
  const agentAs = await agentToken(workspace, agent);
  const progress = await send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${task.id}/comments`,
    {
      as: agentAs,
      body: {
        body: "Progress note",
        type: "agent_progress",
        parentId: humanNote.id,
      },
    },
  );
  expect(progress.status, progress.text).toBe(201);
  const agentNote = progress.body as { id: string };
  const cases = [
    ["kind=created", [created?.change.id]],
    ["kind=other", [other.change?.change.id]],
    ["kind=status", [status.change?.change.id, both.change?.change.id]],
    ["kind=assignment", [assignment.change?.change.id, both.change?.change.id]],
    ["kind=comment", [humanNote.id, agentNote.id]],
    [
      "kind=status,assignment&kind=comment",
      [
        status.change?.change.id,
        assignment.change?.change.id,
        both.change?.change.id,
        humanNote.id,
        agentNote.id,
      ],
    ],
    [
      `actorId=${writer.id}`,
      [
        created?.change.id,
        other.change?.change.id,
        status.change?.change.id,
        assignment.change?.change.id,
        both.change?.change.id,
        humanNote.id,
      ],
    ],
    [`actorId=${writer.id}&kind=comment`, [humanNote.id]],
    [`actorId=${agent.id}`, [agentNote.id]],
  ] as const;
  for (const [query, ids] of cases) {
    expect((await feed(query)).data.map(({ id }) => id).sort()).toEqual(
      [...ids].sort(),
    );
  }
  expect((await feed(`actorId=${agent.id}`)).data[0]).toMatchObject({
    kind: "comment",
    commentId: agentNote.id,
    commentType: "agent_progress",
    parentId: humanNote.id,
    actor: {
      id: agent.id,
      kind: "agent",
      handle: agent.handle,
      name: "reporter",
    },
  });
  for (const query of [
    "kind=unknown",
    "kind=status,unknown",
    "actorId=bad",
    "cursor=bad",
    "cursor=",
    "limit=0",
    "limit=201",
  ]) {
    refused(await raw(query), "validation");
  }
});

test("excerpts strip Markdown, collapse whitespace and cut to 200 code points with an intact emoji and ellipsis", async () => {
  const { create, comment, feed, raw } = await environment();
  const { task } = await create("Excerpts");
  const markdown =
    "## A **strong** [link](https://example.test)\n\n- `code`   here\n- next";
  const plain = await comment(task, markdown);
  const long = await comment(task, `${"x".repeat(198)}😀trailing body`);
  const exact = await comment(task, "😀".repeat(200));
  const { data } = await feed("kind=comment");
  const excerpts = new Map(
    data
      .filter((item) => item.kind === "comment")
      .map((item) => [item.id, item.excerpt]),
  );
  expect(excerpts.get(plain.id)).toBe("A strong link code here next");
  expect(excerpts.get(long.id)).toBe(`${"x".repeat(198)}😀…`);
  expect(excerpts.get(exact.id)).toBe("😀".repeat(200));
  expect((await raw()).text).not.toMatch(
    /https:\/\/example.test|trailing body|"body":/,
  );
});

test("read-scoped agents see the same visible tasks as people and an agent token without read receives forbidden", async () => {
  const { workspace, reader, shared, hidden, create, feed, raw } =
    await environment();
  const agent = await addAgent(workspace, "helper");
  await setMember(
    workspace,
    shared.key,
    agent.id,
    "member",
    reader.credentials,
  );
  await create("Shared");
  const privateTask = (await create("Private", hidden)).task;
  const read = await agentToken(workspace, agent, ["read"]);
  expect(await feed("", read)).toEqual(await feed());
  const response = await raw("", read);
  expect(response.status, response.text).toBe(200);
  for (const value of [
    hidden.id,
    "HID project",
    privateTask.id,
    privateTask.identifier,
    privateTask.title,
  ]) {
    expect(response.text).not.toContain(value);
  }
  const writeOnly = await agentToken(workspace, agent, ["comments:write"]);
  refused(await raw("", writeOnly), "forbidden");
});

test("SQL query count is bounded independently of tasks and shared projects, with visible outcome names", {
  timeout: 20_000,
}, async () => {
  const { workspace, create, change, feed, reader, shared } =
    await environment();
  const projects = outcomes(workspace, reader.credentials);
  const expectedOutcomes = new Map<string, string>();
  async function seed(title: string) {
    const outcomeName = `Shared project for ${title}`;
    const outcome = result(
      await projects.create({ name: outcomeName, leadTeamId: shared.id }),
      201,
    );
    const { task } = await create(title);
    await change(task, {
      statusId: shared.statuses.started,
      assigneeId: reader.id,
      outcomeId: outcome.id,
    });
    expectedOutcomes.set(title, outcomeName);
  }
  await seed("First");
  const query = vi.spyOn(pg.Client.prototype, "query");
  async function page(limit: number) {
    query.mockClear();
    const data = (await feed(`limit=${limit}&kind=status`)).data;
    expect(data).toHaveLength(limit);
    return { data, queries: query.mock.calls.length };
  }
  try {
    const one = await page(1);
    for (let index = 2; index <= 12; index += 1) {
      await seed(`Task ${index}`);
    }
    const many = await page(12);
    const changes = many.data.filter((entry) => entry.kind === "change");
    expect(changes).toHaveLength(expectedOutcomes.size);
    expect(
      changes.map((entry) => [entry.task.title, entry.outcome?.to?.name]),
    ).toEqual(expect.arrayContaining([...expectedOutcomes]));
    expect(one.queries).toBeGreaterThan(0);
    expect(many.queries).toBe(one.queries);
  } finally {
    query.mockRestore();
  }
});
