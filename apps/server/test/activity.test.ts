import { ActivityPage, type Task, Timeline } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { send } from "./client.ts";
import { addAgent, agentToken, setMember, setUpWorkspace } from "./fixtures.ts";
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
  await setMember(workspace, shared.key, writer.id);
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
      workspace.admin,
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

test("SQL visibility fills pages before ordering and limiting across hundreds of hidden entries, with admin parity to GET /tasks", async () => {
  const { workspace, reader, writer, shared, hidden, create, feed } =
    await environment();
  const visible = await create("Visible");
  await workspace.pool.query(
    `insert into comment (task_id, author_id, author_kind, type, body, created_at)
     select $1, $2, 'human', 'comment', 'Visible note', $3::timestamptz + i * interval '1 millisecond'
     from generate_series(1, 7) i`,
    [visible.task.id, writer.id, visible.task.createdAt],
  );
  const secret = await create("Hidden", hidden);
  await workspace.pool.query(
    `insert into comment (task_id, author_id, author_kind, type, body, created_at)
     select $1, $2, 'human', 'comment', 'Hidden note', $3::timestamptz + i * interval '1 millisecond'
     from generate_series(100, 400) i`,
    [secret.task.id, writer.id, secret.task.createdAt],
  );
  const all = await feed();
  expect(all.data).toHaveLength(8);
  const first = await feed("limit=4");
  expect(first.data).toEqual(all.data.slice(0, 4));
  expect(first.nextCursor).toBeTruthy();
  const second = await feed(`limit=4&cursor=${first.nextCursor}`);
  expect(second.data).toEqual(all.data.slice(4));
  expect(second.nextCursor).toBeNull();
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
  const { reader, workspace, create, comment, hidden, feed, remove } =
    await environment();
  await setMember(workspace, hidden.key, reader.id);
  const privateTask = (await create("Revoked", hidden)).task;
  const publicTask = (await create("Kept")).task;
  const middle = await comment(privateTask, "Hidden middle");
  const recent = await comment(publicTask, "Visible newest");
  const first = await feed("limit=2");
  expect(first.data.map(({ id }) => id)).toEqual([recent.id, middle.id]);
  expect(first.nextCursor).toBeTruthy();
  await remove(hidden);
  expect((await feed()).data.map(({ task }) => task.id)).toEqual([
    publicTask.id,
    publicTask.id,
  ]);
  expect(
    (await feed(`cursor=${first.nextCursor}`)).data.map(({ task }) => task.id),
  ).toEqual([publicTask.id]);
});

test("a moved task keeps timeline changes while the unreadable old status side is null and old team metadata stays private", async () => {
  const { workspace, reader, shared, hidden, create, change, feed } =
    await environment();
  const oldStatus = await addStatus(
    workspace,
    hidden.key,
    "Confidential status name",
    "started",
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
  expect(JSON.stringify(await feed())).not.toContain(oldStatus.name);
  expect(JSON.stringify(await feed())).not.toContain("HID project");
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

test.each([1, 2, 3])(
  "identical timestamps mix creation, change and comment rows in descending ID order exactly once with limit %i",
  async (limit) => {
    const { workspace, create, change, comment, feed } = await environment();
    const at = "2026-01-02T03:04:05.678Z";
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
  },
);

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
  await setMember(workspace, shared.key, agent.id);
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
    `cursor=${Buffer.from(`0000-01-01T00:00:00.000Z ${task.id}`).toString("base64url")}`,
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
  const { workspace, shared, hidden, create, feed, raw } = await environment();
  const agent = await addAgent(workspace, "helper");
  await setMember(workspace, shared.key, agent.id);
  await create("Shared");
  await create("Private", hidden);
  const read = await agentToken(workspace, agent, ["read"]);
  expect(await feed("", read)).toEqual(await feed());
  const writeOnly = await agentToken(workspace, agent, ["comments:write"]);
  refused(await raw("", writeOnly), "forbidden");
});

test("SQL query count is bounded independently of the number of tasks on a page", {
  timeout: 20_000,
}, async () => {
  const { create, change, feed, reader, shared } = await environment();
  async function seed(title: string) {
    const { task } = await create(title);
    await change(task, {
      statusId: shared.statuses.started,
      assigneeId: reader.id,
    });
  }
  await seed("First");
  const query = vi.spyOn(pg.Client.prototype, "query");
  async function count(limit: number) {
    query.mockClear();
    expect((await feed(`limit=${limit}&kind=status`)).data).toHaveLength(limit);
    return query.mock.calls.length;
  }
  try {
    const one = await count(1);
    for (let index = 2; index <= 12; index += 1) {
      await seed(`Task ${index}`);
    }
    const many = await count(12);
    expect(one).toBeGreaterThan(0);
    expect(many).toBe(one);
  } finally {
    query.mockRestore();
  }
});
