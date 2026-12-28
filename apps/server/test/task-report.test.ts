import { randomUUID } from "node:crypto";
import {
  ChangedTasks,
  listActivityTasksRoute,
  TaskListPage,
  TaskReport,
  TaskSpansPage,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { expect, test, vi } from "vitest";
import { appFor, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  agentToken,
  changeVisibility,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { postMcp, toolCall } from "./mcp-client.ts";
import {
  act,
  addStatus,
  commentOn,
  link,
  newTask,
  patchTask,
  statusIdOf,
  taskAction,
  writeText,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 30000 });
const start = Date.now() - 86_400_000;
const at = (minutes: number) => new Date(start + minutes * 60000).toISOString();
const since = at(0);
const path = "/api/v1/activity/tasks";
const query = `mode=report&since=${since}`;

async function report(w: Workspace, as = w.admin, filters = "", from = since) {
  const response = await send(
    w.app,
    "GET",
    `${path}?mode=report&since=${from}${filters}`,
    { as },
  );
  expect(response.status, response.text).toBe(200);
  return TaskReport.parse(response.body);
}

async function team() {
  const w = await setUpWorkspace();
  const project = await createProject(w, w.admin, "ENG");
  const { id: projectId } = project;
  const todo = await statusIdOf(w, "ENG", "unstarted");
  const done = await statusIdOf(w, "ENG", "completed");
  const create = (fields: Record<string, unknown> = {}) =>
    newTask(w, w.admin, {
      projectId,
      statusId: todo,
      title: "Draft",
      ...fields,
    });
  const write = async (
    id: string,
    body: Record<string, unknown>,
    as = w.admin,
  ) => written(await patchTask(w, as, id, body)).task;
  return { w, projectId, todo, done, create, write };
}

async function ageTasks(w: Workspace, minutes = -1) {
  await w.pool.query(
    "update task set created_at=$1, updated_at=$2, status_since=$1, holder_since=case when holder_id is not null then $1::timestamptz end",
    [at(-60), at(minutes)],
  );
  await w.pool.query("update task_change set created_at=$1", [at(-60)]);
}

test("quiet open tasks have only a count even when an agent waits or a person already acted", async () => {
  const { w, create } = await team();
  const helper = await addAgent(w, "helper");
  await setMember(w, "ENG", helper.id);
  const quiet = [
    await create(),
    await create({ assigneeId: helper.id }),
    await create({ assigneeId: await adminId(w) }),
  ];
  await ageTasks(w);
  const recent = await create();
  const summary = await report(w);
  expect(summary).toMatchObject({
    quietOpen: 3,
    rows: [{ task: { id: recent.id } }],
  });
  const explicit = await report(w, w.admin, "&includeQuiet=false");
  expect(explicit.quietOpen).toBe(summary.quietOpen);
  expect(explicit.rows.map((row) => row.task.id)).toEqual([recent.id]);
  const full = await report(w, w.admin, "&includeQuiet=true");
  expect(full.quietOpen).toBe(0);
  expect(full.rows.every((row) => row.outcome === "open")).toBe(true);
  expect(full.rows.map((row) => row.task.id).sort()).toEqual(
    [recent, ...quiet].map((task) => task.id).sort(),
  );
});

test.each(["updated", "started", "delegated", "waiting for a person"])(
  "an open task gets a row when it is %s",
  async (reason) => {
    const { w, create, todo } = await team();
    const holder = await addUser(w, "reader");
    await setMember(w, "ENG", holder.id);
    const task = await create({
      statusId:
        reason === "started" ? await statusIdOf(w, "ENG", "started") : todo,
      ...(reason === "delegated" && { delegateId: await adminId(w) }),
      ...(reason === "waiting for a person" && { assigneeId: holder.id }),
    });
    await ageTasks(w, reason === "updated" ? 0 : -1);
    expect(await report(w)).toMatchObject({
      quietOpen: 0,
      rows: [
        { task: { id: task.id }, isWaiting: reason === "waiting for a person" },
      ],
    });
  },
);

test("the report rejects 5001 rows and returns all 5000 when one task becomes quiet", async () => {
  const { w, projectId, todo } = await team();
  await w.pool.query(
    `with ids as (
       insert into task_alias (project_id,number,task_id)
       select $1,n,uuidv7() from generate_series(1,5001)n returning *
     )
     insert into task (id,project_id,number,creator_id,title,status_id)
     select task_id,project_id,number,$2,'Draft',$3 from ids`,
    [projectId, await adminId(w), todo],
  );
  const response = await send(w.app, "GET", `${path}?${query}`, {
    as: w.admin,
  });
  expect(response.status).toBe(400);
  expect(response.body).toMatchObject({
    errors: [
      {
        in: "query",
        pointer: "/since",
        detail: expect.stringContaining("Use a saved view or a later start"),
      },
    ],
  });
  await w.pool.query(`insert into task_change(task_id,actor_id,changes)
    select id,creator_id,'{"priority":{"from":1,"to":2}}' from task`);
  const overflow = await send(
    w.app,
    "GET",
    `${path}?mode=changes&since=${since}`,
    { as: w.admin },
  );
  expect(overflow.status).toBe(400);
  expect(overflow.body).toMatchObject({
    errors: [
      { pointer: "/since", detail: expect.stringContaining("later start") },
    ],
  });
  await w.pool.query(
    "update task_change set created_at=$1 where task_id=(select id from task where number=1)",
    [at(-1)],
  );
  expect((await changes(w)).rows).toHaveLength(5000);
  const key = await personalToken(w, w.admin, ["read"]);
  const mcp = await postMcp(
    w.app,
    "/mcp/readonly",
    key,
    toolCall("get_task_report", { since }),
  );
  expect(await mcp.json()).toMatchObject({
    result: { isError: true, structuredContent: { status: 400 } },
  });
  await w.pool.query(
    "update task set created_at=$1, updated_at=$1 where number=1",
    [at(-1)],
  );
  const result = await report(w);
  expect(result.rows).toHaveLength(5000);
  expect(result.quietOpen).toBe(1);
  const included = await send(
    w.app,
    "GET",
    `${path}?${query}&includeQuiet=true`,
    { as: w.admin },
  );
  expect(included.status).toBe(400);
  expect(included.body).toMatchObject({ errors: [{ pointer: "/since" }] });
  await w.pool.query("update task set archived_at=now() where number=5001");
  const full = await report(w, w.admin, "&includeQuiet=true");
  expect(full.quietOpen).toBe(0);
  expect(full.rows).toHaveLength(5000);
});

test("joined and all teams follow task list access for sessions, keys, agents and both MCP routes", async () => {
  const { w, create } = await team();
  const member = await addUser(w, "reader");
  const manager = await addUser(w, "manager", "admin", undefined, false);
  const agent = await addAgent(w, "helper");
  const agentKey = await agentToken(w, agent);
  for (const user of [member, manager, agent])
    await setMember(w, "ENG", user.id);
  await create();
  const other = await addUser(w, "creator");
  const visited = await createProject(w, other.credentials, "VIS");
  const hidden = await createProject(w, other.credentials, "HID");
  for (const project of [visited, hidden])
    await newTask(w, other.credentials, {
      title: "Quiet",
      projectId: project.id,
    });
  await ageTasks(w);
  const joined = await create();
  for (const project of [visited, hidden])
    await newTask(w, other.credentials, {
      title: project.key,
      projectId: project.id,
    });
  expect(
    (await changeVisibility(w, other.credentials, "VIS", "public")).status,
  ).toBe(200);
  const elevated = await personalToken(w, w.admin, ["read", "admin"]);
  const adminKey = await personalToken(w, manager.credentials, [
    "read",
    "admin",
  ]);
  const limited = await personalToken(w, w.admin, ["read"]);
  const read = await personalToken(w, member.credentials, ["read"]);
  const expected = ["ENG-2", "VIS-2"];
  const all = ["ENG-2", "HID-2", "VIS-2"];
  for (const [as, keys] of [
    [w.admin, all],
    [elevated, all],
    [manager.credentials, expected],
    [adminKey, expected],
    [member.credentials, expected],
    [limited, ["ENG-2"]],
    [read, ["ENG-2"]],
    [agentKey, ["ENG-2"]],
  ] as const) {
    expect(await report(w, as)).toMatchObject({
      quietOpen: 1,
      rows: [{ task: { id: joined.id } }],
    });
    const list = await send(w.app, "GET", "/api/v1/tasks", { as });
    const result = await report(w, as, "&joined=false");
    expect(result.quietOpen).toBe(keys.length);
    const actual = result.rows.map((r) => r.task.identifier).sort();
    expect(actual).toEqual(keys);
    for (const suffix of ["", "&after=0"]) {
      const snapshot = await changes(w, as, `&joined=false${suffix}`);
      const expectedKeys = suffix
        ? keys.filter((k) => k !== "VIS-2" || as === w.admin || as === elevated)
        : keys;
      expect(
        snapshot.rows
          .map((r) => r.task.identifier)
          .filter((k) => k.endsWith("-2"))
          .sort(),
      ).toEqual(expectedKeys);
      expect(
        (await changes(w, as, suffix)).rows.every((r) =>
          r.task.identifier.startsWith("ENG-"),
        ),
      ).toBe(true);
    }
    expect(actual).toEqual(
      (list.body as { data: { identifier: string }[] }).data
        .map((t) => t.identifier)
        .filter((id) => id.endsWith("-2"))
        .sort(),
    );
  }
  for (const as of [elevated, agentKey, read])
    for (const route of ["/mcp", "/mcp/readonly"] as const) {
      const result = await postMcp(
        w.app,
        route,
        as,
        toolCall("get_task_report", { since, joined: false }),
      );
      expect(await result.json()).toMatchObject({
        result: {
          structuredContent: {
            quietOpen: 1,
            counts: { open: 2, completed: 0, canceled: 0 },
            rows: [{ identifier: "ENG-2" }],
          },
        },
      });
    }
  await act(w, w.admin, "DELETE", `/api/v1/projects/ENG/members/${member.id}`);
  for (const filter of ["", "&after=0"])
    expect((await changes(w, read, filter)).rows).toEqual([]);
  expect(await report(w, read, "&joined=false")).toMatchObject({
    quietOpen: 0,
    rows: [],
  });
});

test("a saved view uses the current reader, base types and version and hides other readers' private views", async () => {
  const { w, create, projectId, done } = await team();
  const member = await addUser(w, "reader");
  await setMember(w, "ENG", member.id);
  await create();
  const quiet = await newTask(w, member.credentials, {
    title: "Assigned",
    projectId,
    statusId: await statusIdOf(w, "ENG", "unstarted"),
    assigneeId: member.id,
  });
  await ageTasks(w);
  const mine = await create({ assigneeId: member.id });
  await create({ assigneeId: member.id, statusId: done });
  await create();
  const save = async (shared: boolean) => {
    const response = await send(w.app, "POST", "/api/v1/views", {
      as: w.admin,
      body: {
        teamId: projectId,
        name: "Assigned",
        viewType: "activeTasks",
        shared,
        filter: [{ field: "assignee", operator: "is", values: ["me"] }],
      },
    });
    expect(response.status, response.text).toBe(201);
    return (response.body as { id: string }).id;
  };
  const view = await save(true);
  const filters = `&joined=false&view=${view}`;
  expect(await report(w, member.credentials, filters)).toMatchObject({
    quietOpen: 1,
    view: { id: view, version: 1, name: "Assigned" },
    rows: [{ task: { id: mine.id } }],
  });
  expect(
    await report(w, member.credentials, `${filters}&includeQuiet=true`),
  ).toMatchObject({
    quietOpen: 0,
    rows: [{ task: { id: mine.id } }, { task: { id: quiet.id } }],
  });
  expect(await report(w, w.admin, filters)).toMatchObject({
    quietOpen: 0,
    rows: [],
  });
  const key = await personalToken(w, member.credentials, ["read"]);
  for (const id of [await save(false), randomUUID()]) {
    const response = await send(
      w.app,
      "GET",
      `${path}?${query}&joined=false&view=${id}&includeQuiet=true`,
      { as: key },
    );
    expect(response.status).toBe(404);
    const reply = await postMcp(
      w.app,
      "/mcp/readonly",
      key,
      toolCall("get_task_report", { since, joined: false, view: id }),
    );
    expect(await reply.json()).toMatchObject({
      result: { isError: true, structuredContent: { status: 404 } },
    });
  }
});

test("the report requires an explicit mode and bounded instant and rejects unsupported filters", async () => {
  const { w } = await team();
  const now = new Date();
  w.app = appFor(w, { now: () => now });
  for (const input of [
    `since=${since}`,
    "mode=report",
    "mode=report&since=invalid",
    `mode=changes&since=${since}&after=-1`,
    `mode=changes&since=${since}&after=`,
    `mode=changes&since=${since}&after=1.5`,
    `mode=changes&since=${since}&after=99999`,
    `mode=changes&since=${new Date(+now + 1).toISOString()}`,
    `mode=changes&since=${since}&joined=false&view=${randomUUID()}`,
    `mode=changes&since=${since}&includeQuiet=true`,
    `mode=changes&since=${since}&includeQuiet=false`,
    `${query}&after=0`,
    `${query}&joined=1`,
    `${query}&includeQuiet=1`,
    `${query}&view=${randomUUID()}`,
    `${query}&other=true`,
    ...[-90 * 86_400_000 - 1, 1].map(
      (delta) => `mode=report&since=${new Date(+now + delta).toISOString()}`,
    ),
  ]) {
    expect(
      (await send(w.app, "GET", `${path}?${input}`, { as: w.admin })).status,
      input,
    ).toBe(400);
  }
  expect(
    await report(
      w,
      w.admin,
      "",
      new Date(+now - 90 * 86_400_000).toISOString().replace("Z", "%2B00:00"),
    ),
  ).toMatchObject({ asOf: now.toISOString(), pruned: false, rows: [] });
});

test("the timeline and report agree through an agent return, a closed gap and a second finish", async () => {
  const { w, create, write, todo, done } = await team();
  const helper = await addAgent(w, "helper");
  await setMember(w, "ENG", helper.id);
  const key = await agentToken(w, helper);
  const owner = await adminId(w);
  const { id } = await create({
    assigneeId: owner,
    delegateId: helper.id,
    statusId: await statusIdOf(w, "ENG", "backlog"),
  });
  await write(id, { delegateId: null }, key);
  await write(id, { delegateId: helper.id });
  await write(id, { statusId: done }, key);
  await write(id, { statusId: todo });
  await write(id, { statusId: done }, key);
  await w.pool.query(
    `with ordered as (select id,row_number() over(order by id) as n from task_change where task_id=$1)
 update task_change set created_at=($2::timestamptz[])[n] from ordered where task_change.id=ordered.id`,
    [id, [-60, 60, 80, 120, 240, 300].map(at)],
  );
  await w.pool.query(
    "update task set created_at=$2,completed_at=$3,holder_since=$4,status_since=$3 where id=$1",
    [id, at(-60), at(300), at(240)],
  );
  const spans = await send(
    w.app,
    "GET",
    `/api/v1/task-spans?since=${since}&ids=${id}`,
    { as: w.admin },
  );
  expect(
    TaskSpansPage.parse(spans.body).data[0]?.spans.map((s) => [
      s.from,
      s.to,
      s.holderId,
      s.waiting,
    ]),
  ).toEqual([
    [since, at(60), helper.id, false],
    [at(60), at(80), owner, true],
    [at(80), at(120), helper.id, false],
    [at(120), at(240), helper.id, false],
    [at(240), at(300), helper.id, true],
    [at(300), null, helper.id, false],
  ]);
  const row = {
    outcome: "completed",
    finishedAt: at(300),
    closer: { id: helper.id, kind: "agent", name: "helper" },
    openMs: 10800000,
    totalOpenMs: 14400000,
    agentMs: 9600000,
    waitMs: 1200000,
  };
  expect((await report(w)).rows).toMatchObject([row]);
  expect((await report(w, w.admin, "", at(300))).rows).toMatchObject([
    { ...row, openMs: 0, totalOpenMs: 14400000, agentMs: 0, waitMs: 0 },
  ]);
  const fullSpans = await send(
    w.app,
    "GET",
    `/api/v1/task-spans?since=${at(-60)}&ids=${id}`,
    { as: w.admin },
  );
  const openFromSpans = (
    TaskSpansPage.parse(fullSpans.body).data[0]?.spans ?? []
  )
    .filter((s) => s.statusType !== "completed" && s.statusType !== "canceled")
    .reduce(
      (sum, s) => sum + Date.parse(s.to ?? at(300)) - Date.parse(s.from),
      0,
    );
  expect(openFromSpans).toBe(row.totalOpenMs);
  expect((await report(w, w.admin, "", at(301))).rows).toEqual([]);
  w.app = appFor(w, { now: () => new Date(at(300)) });
  expect((await report(w)).rows).toEqual([]);
});

test("totalOpenMs reflects multi-week age before the period while agentMs and waitMs stay inside it", async () => {
  const { w, create, write } = await team();
  const helper = await addAgent(w, "helper");
  await setMember(w, "ENG", helper.id);
  const key = await agentToken(w, helper);
  const owner = await adminId(w);
  const twentyDaysAgo = at(-20 * 24 * 60);
  const { id } = await create({
    assigneeId: owner,
    delegateId: helper.id,
    statusId: await statusIdOf(w, "ENG", "started"),
  });
  await write(id, { delegateId: null }, key);
  await w.pool.query(
    `with ordered as (select id,row_number() over(order by id) as n from task_change where task_id=$1)
     update task_change set created_at=($2::timestamptz[])[n] from ordered where task_change.id=ordered.id`,
    [id, [twentyDaysAgo, at(60)]],
  );
  await w.pool.query(
    "update task set created_at=$2, updated_at=$3, status_since=$2, holder_since=$3 where id=$1",
    [id, twentyDaysAgo, at(60)],
  );
  const now = new Date(at(100));
  w.app = appFor(w, { now: () => now });
  const result = await report(w);
  const row = result.rows.find((r) => r.task.id === id);
  const periodSpans =
    TaskSpansPage.parse(
      (
        await send(
          w.app,
          "GET",
          `/api/v1/task-spans?since=${since}&ids=${id}`,
          {
            as: w.admin,
          },
        )
      ).body,
    ).data[0]?.spans ?? [];
  const fullSpans =
    TaskSpansPage.parse(
      (
        await send(
          w.app,
          "GET",
          `/api/v1/task-spans?since=${twentyDaysAgo}&ids=${id}`,
          { as: w.admin },
        )
      ).body,
    ).data[0]?.spans ?? [];
  const sum = (
    spans: typeof periodSpans,
    keep: (s: (typeof periodSpans)[number]) => boolean,
  ) =>
    spans
      .filter(keep)
      .reduce(
        (acc, s) =>
          acc + Date.parse(s.to ?? now.toISOString()) - Date.parse(s.from),
        0,
      );
  expect(row).toMatchObject({
    openMs: 100 * 60_000,
    totalOpenMs: (20 * 24 * 60 + 100) * 60_000,
    agentMs: 60 * 60_000,
    waitMs: 40 * 60_000,
  });
  expect(row?.totalOpenMs).toBe(sum(fullSpans, () => true));
  expect(row?.openMs).toBe(sum(periodSpans, () => true));
  expect(row?.agentMs).toBe(sum(periodSpans, (s) => s.holderId === helper.id));
  expect(row?.waitMs).toBe(
    sum(periodSpans, (s) => s.waiting && s.holderId === owner),
  );
});

test("one current outcome per task includes creation, cancellation, reopening and restored work", async () => {
  const { w, create, write, todo, done } = await team();
  const owner = await adminId(w);
  const second = await addStatus(w, "ENG", "Released", "completed");
  const finished = await create({ statusId: done });
  const helper = await addAgent(w, "helper");
  await setMember(w, "ENG", helper.id);
  await write(
    finished.id,
    { statusId: second.id },
    await agentToken(w, helper),
  );
  const canceled = await create({ statusId: done });
  await write(canceled.id, {
    statusId: await statusIdOf(w, "ENG", "canceled"),
  });
  const open = await create({ statusId: done });
  await write(open.id, { statusId: todo });
  const archived = await create();
  await taskAction(w, w.admin, archived.id, "archive");
  const restored = await create({ assigneeId: helper.id });
  await taskAction(w, w.admin, restored.id, "archive");
  await taskAction(w, w.admin, restored.id, "restore");
  await link(w, w.admin, restored.id, open.id);
  await w.pool.query(
    "update actor set display_name='Service',deactivated_at=now() where id=$1",
    [helper.id],
  );
  const end = Date.now() + 1000;
  w.app = appFor(w, { now: () => new Date(end) });
  const { rows } = await report(w);
  expect(rows).toHaveLength(4);
  const find = (id: string) => rows.find((r) => r.task.id === id);
  expect(find(finished.id)).toMatchObject({
    outcome: "completed",
    closer: { id: owner },
    finishedAt: finished.createdAt,
    openMs: 0,
  });
  expect(find(canceled.id)).toMatchObject({
    outcome: "canceled",
    closer: { id: owner },
  });
  expect(find(open.id)).toMatchObject({
    outcome: "open",
    closer: null,
    finishedAt: null,
  });
  const elapsed = end - Date.parse(restored.createdAt);
  expect(find(restored.id)).toMatchObject({
    holder: { id: helper.id, name: "Service (suspended)" },
    isBlocked: true,
    isWaiting: false,
    openMs: elapsed,
    agentMs: elapsed,
    waitMs: 0,
  });
});

test("the SDK accepts additional fields on a task report and its rows", async () => {
  const { w, create } = await team();
  await create();
  const current = await report(w);
  const sdk = createClient({
    fetch: async () =>
      Response.json({
        ...current,
        total: current.rows.length,
        rows: current.rows.map((row) => ({ ...row, priority: 1 })),
      }),
  });
  expect(
    await sdk.request(listActivityTasksRoute, {
      query: { mode: "report", since, joined: "true" },
    }),
  ).toEqual(current);
});

test("replacing a deleted completed status preserves the original closer", async () => {
  const { w, create, write, done } = await team();
  const writer = await addUser(w, "writer");
  await setMember(w, "ENG", writer.id);
  const final = await addStatus(w, "ENG", "Published", "completed");
  const task = await create();
  await write(task.id, { statusId: final.id }, writer.credentials);
  await act(
    w,
    w.admin,
    "DELETE",
    `/api/v1/statuses/${final.id}?moveTo=${done}`,
  );
  expect((await report(w)).rows).toMatchObject([
    { task: { id: task.id }, status: { id: done }, closer: { id: writer.id } },
  ]);
});

test("a status change of another type at the finish leaves the closer unknown", async () => {
  const { w, create, done } = await team();
  const task = await create({ statusId: done });
  const canceled = await statusIdOf(w, "ENG", "canceled");
  await w.pool.query(
    "update task_change set changes=jsonb_set(changes,'{statusId,to}',to_jsonb($2::uuid)) where task_id=$1",
    [task.id, canceled],
  );
  expect((await report(w)).rows).toMatchObject([
    { outcome: "completed", closer: null },
  ]);
});

test("moved work has only its current key and unreadable or incomplete history leaves times unknown", async () => {
  const { w, create, write, done } = await team();
  const reader = await addUser(w, "reader");
  const destination = await createProject(w, w.admin, "DST");
  await setMember(w, "DST", reader.id);
  const before = await create({ statusId: done });
  await write(before.id, { projectId: destination.id });
  const moved = await report(w, reader.credentials);
  expect(moved.rows).toMatchObject([
    {
      task: { identifier: "DST-1", projectId: destination.id },
      closer: null,
      openMs: null,
      agentMs: null,
      waitMs: null,
    },
  ]);
  expect(JSON.stringify(moved)).not.toContain(before.statusId);
  for (const suffix of ["", "&after=0"]) {
    const changed = await changes(w, reader.credentials, suffix);
    expect(changed.rows).toMatchObject([
      { task: { identifier: "DST-1" }, closer: null },
    ]);
    expect(JSON.stringify(changed)).not.toContain(before.identifier);
    expect(JSON.stringify(changed)).not.toContain(before.statusId);
  }
  const broken = await create();
  await w.pool.query("delete from task_change where task_id=$1", [broken.id]);
  const tied = await create();
  await write(tied.id, { statusId: done });
  await w.pool.query(
    "update task_change set created_at=(select completed_at from task where id=$1) where task_id=$1",
    [tied.id],
  );
  const former = await create({ assigneeId: await adminId(w) });
  await write(former.id, { assigneeId: null });
  await w.pool.query(
    `update task_change set changes=replace(changes::text,$2,$3)::jsonb where task_id=$1`,
    [former.id, await adminId(w), randomUUID()],
  );
  const { rows, asOf } = await report(w);
  expect(rows.find((r) => r.task.id === former.id)).toMatchObject({
    openMs: Date.parse(asOf) - Date.parse(former.createdAt),
    agentMs: null,
    waitMs: null,
  });
  expect(rows.find((r) => r.task.id === broken.id)).toMatchObject({
    openMs: null,
    agentMs: null,
    waitMs: null,
  });
  expect(rows.find((r) => r.task.id === tied.id)).toMatchObject({
    closer: null,
    openMs: null,
  });
});

async function changes(w: Workspace, as = w.admin, filters = "", from = since) {
  const response = await send(
    w.app,
    "GET",
    `${path}?mode=changes&since=${from}${filters}`,
    { as },
  );
  expect(response.status, response.text).toBe(200);
  return ChangedTasks.parse(response.body);
}

async function listedWait(w: Workspace, as: Workspace["admin"], id: string) {
  const response = await send(
    w.app,
    "GET",
    "/api/v1/tasks?holder=me&waiting=true",
    { as },
  );
  expect(response.status).toBe(200);
  return TaskListPage.parse(response.body).data.find((task) => task.id === id)
    ?.waitingSince;
}

test("changes include an earlier write committed after the snapshot and fall back to dates after pruning", async () => {
  const { w, create } = await team();
  const task = await create();
  const tx = await w.pool.connect();
  try {
    await tx.query("begin");
    await tx.query(
      `with head as (update event_log_head set last_seq=last_seq+1 returning last_seq)
 insert into event(seq,type,occurred_at,actor_id,actor_kind,subject_type,subject_id,task_id,project_id,data)
 select last_seq,'task.updated',$1,actor_id,actor_kind,subject_type,subject_id,task_id,project_id,data from head,event where task_id=$2 and type='task.created'`,
      [at(-1), task.id],
    );
    const mark = await changes(w);
    await tx.query("commit");
    const next = await changes(w, w.admin, `&after=${mark.lastSeq}`, mark.asOf);
    expect(next).toMatchObject({
      lastSeq: mark.lastSeq + 1,
      pruned: false,
      rows: [{ task: { id: task.id }, action: "updated", at: at(-1) }],
    });
    await w.pool.query("delete from event");
    expect(await changes(w, w.admin, `&after=${mark.lastSeq}`)).toMatchObject({
      pruned: true,
      rows: [{ action: "created" }],
    });
    expect(await changes(w, w.admin, `&after=${next.lastSeq}`)).toMatchObject({
      pruned: false,
      rows: [],
    });
  } finally {
    tx.release(true);
  }
});

test("changes keep the holder's hand-off while blocked and show discussion to other readers", async () => {
  const { w, create } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const task = await create();
  const edit = await writeText(
    w,
    w.admin,
    task,
    reader.id,
    "assigneeId",
    "Old request",
  );
  await edit("\n **Which label?**\nAnother line");
  const mark = await changes(w, reader.credentials);
  const ask = await commentOn(w, w.admin, task.id, "@reader Please check.");
  const last = await commentOn(w, w.admin, task.id, "Later");
  const read = async (as = reader.credentials) =>
    (await changes(w, as)).rows.find((r) => r.task.id === task.id);
  expect(await read()).toMatchObject({
    isWaiting: true,
    action: "commented",
    request: { source: "handoff", excerpt: "Which label?" },
    unreadComments: 0,
    waitingSince: expect.any(String),
  });
  await link(w, w.admin, task.id, (await create()).id);
  expect(await read()).toMatchObject({
    isBlocked: true,
    isWaiting: false,
    request: { source: "handoff", excerpt: "Which label?" },
  });
  const detail = await send(
    w.app,
    "GET",
    `/api/v1/tasks/${task.id}?include=comments`,
    { as: reader.credentials },
  );
  expect(detail.body).toMatchObject({
    currentHandoff: { body: expect.stringContaining("**Which label?**") },
  });
  expect(await read(w.admin)).toMatchObject({
    request: { source: "comment", excerpt: last.body },
  });
  await edit(null);
  await w.pool.query(
    `insert into notification (user_id,event_seq,type,task_id,comment_id,created_at)
 select $1,n,case when n=2 then 'taskCommentMention' else 'taskNewComment' end,$2,case when n=3 then $4::uuid else $3::uuid end,now() from generate_series(1,3)n`,
    [reader.id, task.id, ask.id, last.id],
  );
  expect(await read()).toMatchObject({
    unreadComments: 2,
    request: { source: "mention", excerpt: ask.body },
  });
  const after = `&after=${mark.lastSeq}`;
  const next = async () =>
    (await changes(w, reader.credentials, after, mark.asOf)).rows.find(
      (r) => r.task.id === task.id,
    );
  expect(await next()).toMatchObject({
    unreadComments: 2,
    request: { source: "mention", excerpt: ask.body },
  });
  expect(await read(w.admin)).toMatchObject({
    unreadComments: 0,
    request: { source: "comment", excerpt: last.body },
  });
  await w.pool.query(
    "update notification set snoozed_until_at=now()+interval '1 day'",
  );
  expect(await read()).toMatchObject({ snoozed: true, unreadComments: 0 });
  await w.pool.query(
    "update notification set snoozed_until_at=null,read_at=now() where event_seq=3",
  );
  expect(await read()).toMatchObject({ snoozed: false, unreadComments: 0 });
  expect(await read(w.admin)).toMatchObject({ snoozed: false });
  await act(w, w.admin, "DELETE", `/api/v1/comments/${last.id}`);
  await act(w, w.admin, "DELETE", `/api/v1/comments/${ask.id}`);
  expect(await read()).toMatchObject({ request: null });
  expect(await next()).toBeUndefined();
  const limit = await changes(w, reader.credentials);
  const remove = await writeText(
    w,
    w.admin,
    task,
    reader.id,
    "comment",
    "Draft only",
  );
  await remove(null);
  expect(
    (
      await changes(
        w,
        reader.credentials,
        `&after=${limit.lastSeq}`,
        limit.asOf,
      )
    ).rows,
  ).toEqual([]);
});

test("the report and changes count the wait from restoration after a completed status was removed", async () => {
  const { w, create, write, todo } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const closed = await addStatus(w, "ENG", "Published", "completed");
  const task = await create({ assigneeId: reader.id });
  await write(task.id, { statusId: closed.id }, reader.credentials);
  await act(
    w,
    w.admin,
    "DELETE",
    `/api/v1/statuses/${closed.id}?moveTo=${todo}`,
  );
  await taskAction(w, w.admin, task.id, "archive");
  await taskAction(w, w.admin, task.id, "restore");
  const [row] = (await changes(w, reader.credentials)).rows;
  if (!row?.holderSince) throw new Error("Expected a holder");
  expect(row).toMatchObject({
    action: "restored",
    isWaiting: true,
    waitingSince: row.updatedAt,
  });
  expect(row.waitingSince).toBe(
    await listedWait(w, reader.credentials, task.id),
  );
  const period = await report(w, reader.credentials, "", row.holderSince);
  expect(period.rows[0]?.waitMs).toBe(
    Date.parse(period.asOf) - Date.parse(row.updatedAt),
  );
});

test("a wait starts when its last blocker finishes even if the reader cannot see it", async () => {
  const { w, create, done, write } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const first = await create();
  const hidden = await createProject(w, w.admin, "HID");
  expect(
    (await changeVisibility(w, w.admin, hidden.key, "private")).status,
  ).toBe(200);
  const last = await create({
    projectId: hidden.id,
    statusId: await statusIdOf(w, hidden.key, "unstarted"),
    title: "Private review",
  });
  const item = await create({
    assigneeId: reader.id,
    blockedBy: [first.id, last.id],
  });
  await ageTasks(w);
  await w.pool.query("update dependency set created_at=$1", [at(-60)]);
  await write(first.id, { statusId: done });
  await w.pool.query("update task set completed_at=$2 where id=$1", [
    first.id,
    at(10),
  ]);
  const canceled = await statusIdOf(w, hidden.key, "canceled");
  const closed = await write(last.id, { statusId: canceled });
  const openedAt = closed.canceledAt;
  expect(openedAt).toEqual(expect.any(String));

  const detail = await send(w.app, "GET", `/api/v1/tasks/${item.id}`, {
    as: reader.credentials,
  });
  expect(detail.body).toMatchObject({
    isWaiting: true,
    waitingSince: openedAt,
  });
  expect(await listedWait(w, reader.credentials, item.id)).toBe(openedAt);
  await write(item.id, { title: "Ready to check" });
  const { rows } = await changes(w, reader.credentials, "&joined=false");
  expect(rows.find(({ task }) => task.id === item.id)).toMatchObject({
    waitingSince: openedAt,
  });
  expect(rows.map(({ task }) => task.id)).not.toContain(last.id);
  const spans = await send(
    w.app,
    "GET",
    `/api/v1/task-spans?since=${since}&ids=${item.id}`,
    {
      as: reader.credentials,
    },
  );
  expect(TaskSpansPage.parse(spans.body).data[0]?.spans).toMatchObject([
    { from: since, to: openedAt, waiting: false },
    { from: openedAt, to: null, waiting: true },
  ]);
  const period = await report(w, reader.credentials);
  expect(period.rows.find(({ task }) => task.id === item.id)?.waitMs).toBe(
    Date.parse(period.asOf) - Date.parse(openedAt ?? ""),
  );
});

test("a completed task counts only the hour after its last blocker finished", async () => {
  const { w, create, done, write } = await team();
  const helper = await addAgent(w, "helper");
  await setMember(w, "ENG", helper.id);
  const bot = await agentToken(w, helper);
  const morning = new Date(since);
  morning.setUTCHours(9, 0, 0, 0);
  const hour = (n: number) => new Date(+morning + n * 3600000).toISOString();
  const blocker = await create();
  const item = await create({
    assigneeId: await adminId(w),
    delegateId: helper.id,
    blockedBy: [blocker.id],
  });
  await write(
    item.id,
    { delegateId: null, handoffNote: "Ready to approve" },
    bot,
  );
  await w.pool.query(
    `update task_change set created_at = case when changes ? 'title' then $2::timestamptz else $3::timestamptz end where task_id=$1`,
    [item.id, hour(-1), hour(0)],
  );
  await w.pool.query(
    "update task set created_at=$2, status_since=$2, holder_since=$3 where id=$1",
    [item.id, hour(-1), hour(0)],
  );
  await w.pool.query(
    "update dependency set created_at=$2 where blocked_id=$1",
    [item.id, hour(-1)],
  );
  await write(blocker.id, { statusId: done });
  await w.pool.query("update task set completed_at=$2 where id=$1", [
    blocker.id,
    hour(4),
  ]);
  const open = await send(w.app, "GET", `/api/v1/tasks/${item.id}`, {
    as: w.admin,
  });
  expect(open.body).toMatchObject({ waitingSince: hour(4) });
  const url = `/api/v1/task-spans?since=${hour(0)}&ids=${item.id}`;
  const spans = async () =>
    TaskSpansPage.parse((await send(w.app, "GET", url, { as: w.admin })).body)
      .data[0]?.spans;
  expect((await spans())?.at(-1)).toMatchObject({
    from: hour(4),
    waiting: true,
  });
  await write(item.id, { statusId: done });
  await w.pool.query(
    `update task set completed_at=$2, updated_at=$2, status_since=$2 where id=$1`,
    [item.id, hour(5)],
  );
  await w.pool.query(
    `update task_change set created_at=$2 where task_id=$1 and changes #>> '{statusId,to}'=$3`,
    [item.id, hour(5), done],
  );
  const result = await report(w, w.admin, "", hour(0));
  expect(result.rows.find(({ task }) => task.id === item.id)?.waitMs).toBe(
    3600000,
  );
  expect(await spans()).toMatchObject([
    { from: hour(0), to: hour(4), waiting: false },
    { from: hour(4), to: hour(5), waiting: true },
    { from: hour(5), to: null, waiting: false },
  ]);
});

test("changes put the oldest awake request first and keep the latest archive and closure", async () => {
  const { w, create, done, write } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const first = await create({ assigneeId: reader.id });
  await ageTasks(w);
  const second = await create({ assigneeId: reader.id });
  const closed = await create();
  await write(closed.id, { statusId: done });
  await taskAction(w, w.admin, closed.id, "archive");
  await commentOn(w, w.admin, first.id, "Question");
  const result = await changes(w, reader.credentials);
  expect(result.rows).toMatchObject([
    { task: { id: first.id }, waitingSince: at(-60) },
    { task: { id: second.id } },
    {
      task: { id: closed.id },
      action: "archived",
      archivedAt: expect.any(String),
      closer: { id: await adminId(w) },
    },
  ]);
});

test("changes order more than fifty waits by current start and break ties by task ID", async () => {
  const { w, projectId, todo } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const { rows: tasks } = await w.pool.query<{ id: string; number: number }>(
    `with ids as (
       insert into task_alias (project_id,number,task_id)
       select $1,n,uuidv7() from generate_series(1,52)n returning *
     )
     insert into task (id,project_id,number,creator_id,assignee_id,title,status_id,
       awaits_holder,holder_since,status_since)
     select task_id,project_id,number,$2,$3,'Draft',$4,true,$5,
       case when number > 50 then $6::timestamptz else $7::timestamptz end
     from ids returning id,number`,
    [projectId, await adminId(w), reader.id, todo, at(-60), at(10), at(20)],
  );
  await w.pool.query(
    `insert into task_change(task_id,actor_id,changes,created_at)
     select id,creator_id,'{"priority":{"from":1,"to":2}}',$1 from task`,
    [at(30)],
  );
  const expected = [
    ...tasks
      .filter(({ number }) => number > 50)
      .map(({ id }) => id)
      .sort(),
    ...tasks
      .filter(({ number }) => number <= 50)
      .map(({ id }) => id)
      .sort(),
  ];
  expect(
    (await changes(w, reader.credentials)).rows.map(({ task }) => task.id),
  ).toEqual(expected);
});

test("a change counts earlier unread comments but only quotes discussion from the interval", async () => {
  const { w, create, write } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const task = await create();
  const ask = await commentOn(w, w.admin, task.id, "@reader Which size?");
  const removed = await commentOn(w, w.admin, task.id, "Old size");
  await act(w, w.admin, "DELETE", `/api/v1/comments/${removed.id}`);
  await w.pool.query(
    `insert into notification (user_id,event_seq,type,task_id,comment_id,created_at)
     select $1,n,'taskCommentMention',$2,case when n=3 then $4::uuid else $3::uuid end,now() from generate_series(1,3)n`,
    [reader.id, task.id, ask.id, removed.id],
  );
  const mark = await changes(w, reader.credentials);
  await write(task.id, { title: "Print sizes" });
  const read = () =>
    changes(w, reader.credentials, `&after=${mark.lastSeq}`, mark.asOf);
  expect((await read()).rows).toMatchObject([
    { unreadComments: 1, request: null },
  ]);
  const later = await commentOn(w, w.admin, task.id, "A4");
  expect((await read()).rows).toMatchObject([
    { unreadComments: 1, request: { source: "comment", excerpt: later.body } },
  ]);
});

test("starting work lets a new question replace the hand-off note", async () => {
  const { w, create, write } = await team();
  const reader = await addUser(w, "reader");
  await setMember(w, "ENG", reader.id);
  const task = await create({
    assigneeId: reader.id,
    handoffNote: "Print the proof",
  });
  await write(
    task.id,
    { statusId: await statusIdOf(w, "ENG", "started") },
    reader.credentials,
  );
  const ask = await commentOn(w, w.admin, task.id, "Which paper?");
  expect((await changes(w, reader.credentials)).rows).toMatchObject([
    {
      isWaiting: false,
      request: { source: "comment", excerpt: ask.body },
    },
  ]);
});
