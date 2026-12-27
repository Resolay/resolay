import { type StatusType, Task, TaskSpansPage } from "@resolay/schema";
import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { type Credentials, send } from "./client.ts";
import { createProject, setMember, setUpWorkspace } from "./fixtures.ts";
import {
  act,
  addStatus,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 60_000 });

const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

async function team() {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const bo = await person(workspace, "bo");
  const teams = {
    ENG: await createProject(workspace, workspace.admin, "ENG"),
    OPS: await createProject(workspace, workspace.admin, "OPS"),
  };
  for (const key of ["ENG", "OPS"])
    for (const { id } of [ada, bo])
      await setMember(workspace, key, id, "admin");
  const inEng = (type: StatusType) => statusIdOf(workspace, "ENG", type);
  const ids = {
    todo: await inEng("unstarted"),
    doing: await inEng("started"),
    done: await inEng("completed"),
  };
  const create = (as: Credentials, fields: Record<string, unknown> = {}) =>
    newTask(workspace, as, {
      projectId: teams.ENG.id,
      title: "Work",
      statusId: ids.todo,
      ...fields,
    });
  const write = async (
    as: Credentials,
    id: string,
    fields: Record<string, unknown>,
  ) => {
    const sent = await patchTask(workspace, as, id, fields);
    return written(sent).change?.change.createdAt as string;
  };
  const request = (query: string, as: Credentials = ada.credentials) =>
    send(workspace.app, "GET", `/api/v1/task-spans?${query}`, { as });
  const page = async (query = "", since = daysAgo(1), as?: Credentials) => {
    const sent = await request(`since=${since}&${query}`, as);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return TaskSpansPage.parse(sent.body);
  };
  const spans = async (id: string, query = "", since = daysAgo(1)) =>
    (await page(query, since)).data.find(({ taskId }) => taskId === id)?.spans;
  const age = (id: string, days: number) =>
    workspace.pool.query(
      `WITH aged AS (UPDATE task_change SET created_at = created_at - make_interval(days => $2) WHERE task_id = $1)
       UPDATE task SET created_at = created_at - make_interval(days => $2), status_since = status_since - make_interval(days => $2), holder_since = holder_since - make_interval(days => $2) WHERE id = $1`,
      [id, days],
    );
  return {
    ...{ workspace, ada, bo, teams, ids },
    ...{ create, write, request, page, spans, age },
  };
}

test("spans follow the status and the holder through a hand-off, a reopening and a move to another team, and other writes start none", async () => {
  const { workspace, ada, bo, teams, ids, create, write, spans } = await team();
  const task = await create(ada.credentials, { assigneeId: bo.id });
  const taken = await write(bo.credentials, task.id, { statusId: ids.doing });
  await write(bo.credentials, task.id, { title: "Renamed" });
  const passed = await write(bo.credentials, task.id, { delegateId: ada.id });
  await write(bo.credentials, task.id, { assigneeId: null });
  const closed = await write(ada.credentials, task.id, { statusId: ids.done });
  const again = await write(bo.credentials, task.id, { statusId: ids.todo });
  const moved = await write(bo.credentials, task.id, {
    projectId: teams.OPS.id,
  });
  await workspace.pool.query(
    "UPDATE task_change SET changes = changes WHERE id = (SELECT id FROM task_change WHERE task_id = $1 ORDER BY id LIMIT 1)",
    [task.id],
  );
  for (const plan of ["indexscan", "bitmapscan"])
    await workspace.pool.query(`SET enable_${plan} = off`);
  const inOps = await statusIdOf(workspace, "OPS", "unstarted");
  const [todo, doing, done] = [ids.todo, ids.doing, ids.done];
  expect(await spans(task.id)).toEqual(
    [
      [task.createdAt, taken, todo, "unstarted", bo.id, true],
      [taken, passed, doing, "started", bo.id, false],
      [passed, closed, doing, "started", ada.id, true],
      [closed, again, done, "completed", ada.id, false],
      [again, moved, todo, "unstarted", ada.id, true],
      [moved, null, inOps, "unstarted", ada.id, true],
    ].map(([from, to, statusId, statusType, holderId, waiting]) => ({
      ...{ from, to, statusId, statusType, holderId, waiting },
    })),
  );
});

test("a span that began before since starts at since, and one that ended before it or in the moment it began is left out", async () => {
  const { workspace, ada, bo, ids, create, write, spans, age } = await team();
  const task = await create(ada.credentials, { assigneeId: bo.id });
  await write(bo.credentials, task.id, { statusId: ids.doing });
  await age(task.id, 20);
  const changed = await write(bo.credentials, task.id, { statusId: ids.done });
  const since = daysAgo(7);
  expect(await spans(task.id, "", since.replace("Z", "%2B00:00"))).toEqual([
    expect.objectContaining({ from: since, to: changed, statusId: ids.doing }),
    expect.objectContaining({ from: changed, to: null, statusId: ids.done }),
  ]);
  expect(await spans(task.id, "", daysAgo(30))).toHaveLength(3);

  const at = await write(bo.credentials, task.id, { statusId: ids.todo });
  await write(bo.credentials, task.id, { statusId: ids.doing });
  await workspace.pool.query(
    "UPDATE task_change SET created_at = $2 WHERE task_id = $1 AND created_at >= $2",
    [task.id, at],
  );
  expect((await spans(task.id))?.slice(-2)).toMatchObject([
    { to: at, statusId: ids.done },
    { from: at, statusId: ids.doing },
  ]);
});

test("a deleted status keeps its span without waiting, its unknown type counts as no reopening, and the last span still follows the task", async () => {
  const { workspace, ada, bo, ids, create, write, spans } = await team();
  const gone = await addStatus(workspace, "ENG", "Gone", "started");
  const task = await create(ada.credentials, { assigneeId: bo.id });
  await write(ada.credentials, task.id, { statusId: gone.id });
  await write(ada.credentials, task.id, { statusId: ids.doing });
  const own = await create(bo.credentials, { assigneeId: bo.id });
  await write(ada.credentials, own.id, { statusId: ids.done });
  await write(ada.credentials, own.id, { statusId: gone.id });
  await write(ada.credentials, own.id, { statusId: ids.doing });
  await write(ada.credentials, own.id, { statusId: ids.todo });
  const path = `/api/v1/statuses/${gone.id}?moveTo=${ids.todo}`;
  await act(workspace, workspace.admin, "DELETE", path);
  const shown = async (id: string) =>
    (await spans(id))?.map(({ statusId, waiting }) => [statusId, waiting]);
  expect((await spans(task.id))?.map(({ statusType }) => statusType)).toEqual([
    "unstarted",
    null,
    "started",
  ]);
  expect(await shown(task.id)).toEqual([
    [ids.todo, true],
    [gone.id, false],
    [ids.doing, true],
  ]);
  expect(await shown(own.id)).toEqual([
    [ids.todo, false],
    [ids.done, false],
    [gone.id, false],
    [ids.doing, false],
    [ids.todo, true],
  ]);

  const closed = await addStatus(workspace, "ENG", "Closed", "completed");
  const left = await create(bo.credentials, { assigneeId: bo.id });
  await write(bo.credentials, left.id, { statusId: closed.id });
  const closedPath = `/api/v1/statuses/${closed.id}?moveTo=${ids.todo}`;
  await act(workspace, ada.credentials, "DELETE", closedPath);
  expect(await shown(left.id)).toEqual([
    [ids.todo, false],
    [closed.id, false],
    [ids.todo, true],
  ]);
  const before = (await spans(left.id))?.at(-1);
  await taskAction(workspace, ada.credentials, left.id, "archive");
  const restored = Task.parse(
    (await taskAction(workspace, ada.credentials, left.id, "restore")).body,
  );
  expect((await spans(left.id))?.slice(-2)).toMatchObject([
    {
      statusId: ids.todo,
      from: before?.from,
      to: restored.updatedAt,
      waiting: false,
    },
    { statusId: ids.todo, from: restored.updatedAt, to: null, waiting: true },
  ]);
});

test("a departure hands the task back, and it waits for its assignee from then on", async () => {
  const { workspace, ada, bo, create, spans } = await team();
  const task = await create(ada.credentials, {
    assigneeId: ada.id,
    delegateId: bo.id,
  });
  const path = `/api/v1/projects/ENG/members/${bo.id}`;
  await act(workspace, workspace.admin, "DELETE", path);
  expect(await spans(task.id)).toMatchObject([
    { holderId: bo.id, waiting: true },
    { holderId: ada.id, waiting: true, to: null },
  ]);
});

test("an archived task shows with archived=true only and does not wait until it is restored, and a blocked one does not wait now", async () => {
  const { workspace, ada, bo, ids, create, write, spans } = await team();
  const task = await create(ada.credentials, { assigneeId: bo.id });
  const blocked = await create(ada.credentials, { assigneeId: bo.id });
  const blocker = await create(ada.credentials);
  await link(workspace, ada.credentials, blocked.id, blocker.id);
  expect(await spans(blocked.id)).toMatchObject([{ to: null, waiting: false }]);
  const change = async (id: string, action: "archive" | "restore") =>
    Task.parse((await taskAction(workspace, ada.credentials, id, action)).body)
      .updatedAt;
  const archivedAt = await change(task.id, "archive");
  expect(await spans(task.id)).toBeUndefined();
  const waited = { from: task.createdAt, to: archivedAt, waiting: true };
  expect(await spans(task.id, "archived=true")).toMatchObject([
    waited,
    { from: archivedAt, to: null, waiting: false },
  ]);
  const restoredAt = await change(task.id, "restore");
  const doneAt = await write(bo.credentials, task.id, { statusId: ids.done });
  expect(await spans(task.id)).toMatchObject([
    waited,
    { from: archivedAt, to: restoredAt, waiting: false },
    { from: restoredAt, to: doneAt, waiting: true },
    { from: doneAt, to: null, waiting: false },
  ]);
  await change(blocker.id, "archive");
  expect(await spans(blocker.id, "archived=true")).toHaveLength(1);
});

test("a reader of the team that a task moved to sees the statuses of a private team it came from without their type and waiting", async () => {
  const { workspace, ada, bo, teams, ids, create, write, page } = await team();
  const cy = await person(workspace, "cy");
  await setMember(workspace, "OPS", cy.id);
  const task = await create(ada.credentials, { assigneeId: bo.id });
  await write(ada.credentials, task.id, { statusId: ids.doing });
  await write(ada.credentials, task.id, { projectId: teams.OPS.id });
  const waits = async (as: Credentials) =>
    (await page("", daysAgo(1), as)).data[0]?.spans.map(
      ({ statusId, statusType, waiting }) => [statusId, statusType, waiting],
    );
  const inOps = await statusIdOf(workspace, "OPS", "started");
  expect(await waits(ada.credentials)).toEqual([
    [ids.todo, "unstarted", true],
    [ids.doing, "started", true],
    [inOps, "started", true],
  ]);
  expect(await waits(cy.credentials)).toEqual([
    [ids.todo, null, false],
    [ids.doing, null, false],
    [inOps, "started", true],
  ]);
});

test("ids answers the named tasks on one page, archived ones too, and leaves out unknown tasks and those of a hidden team alike", async () => {
  const { workspace, ada, create, page, spans } = await team();
  const [open, archived, other] = [
    await create(ada.credentials),
    await create(ada.credentials),
    await create(ada.credentials),
  ];
  await taskAction(workspace, ada.credentials, archived.id, "archive");
  const cy = await person(workspace, "cy");
  const named = [open.id, archived.id, open.id, crypto.randomUUID()];
  const answer = await page(`ids=${named}`);
  expect(answer.nextCursor).toBeNull();
  expect(answer.data.map(({ taskId }) => taskId).sort()).toEqual(
    [open.id, archived.id].sort(),
  );
  expect(await spans(other.id, `ids=${other.id.toUpperCase()}`)).toEqual(
    await spans(other.id),
  );
  expect(await page(`ids=${named}`, daysAgo(1), cy.credentials)).toEqual({
    data: [],
    nextCursor: null,
  });
});

test("ids takes 1 to 50 task IDs and nothing beside since", async () => {
  const { ada, ids, create, request, page } = await team();
  const { id } = await create(ada.credentials);
  const since = `since=${daysAgo(1)}`;
  const many = (count: number) =>
    Array.from({ length: count }, () => crypto.randomUUID()).join();
  const repeated = (count: number) => Array(count).fill(id).join();
  await page(`ids=${many(50)}`);
  expect((await page(`ids=${repeated(50)}`)).data).toHaveLength(1);
  for (const query of [
    "ids=",
    "ids=ENG-1",
    `ids=${id},`,
    `ids=${many(51)}`,
    `ids=${repeated(51)}`,
  ]) {
    const { errors } = refused(
      await request(`${since}&${query}`),
      "validation",
    );
    expect(JSON.stringify(errors)).toContain('"pointer":"/ids');
  }
  for (const other of [
    `status=${ids.todo}`,
    "team=ENG",
    "archived=false",
    "sort=-updatedAt",
    "limit=50",
    `cursor=${(await page("limit=1")).nextCursor ?? "x"}`,
  ]) {
    const answer = await request(`${since}&ids=${id}&${other}`);
    const pointer = `/${other.split("=")[0]}`;
    expect(refused(answer, "validation").errors).toMatchObject([
      { in: "query", pointer },
    ]);
  }
  refused(await request(`ids=${id}`), "validation");
});

test("a private team stays hidden, and naming it or a task in it answers 404 as the task list does", async () => {
  const { workspace, ada, create, request, page } = await team();
  const task = await create(ada.credentials);
  const { credentials } = await person(workspace, "cy");
  const since = daysAgo(1);
  expect((await page()).data).toHaveLength(1);
  expect(await page("", since, credentials)).toEqual({
    data: [],
    nextCursor: null,
  });
  for (const filter of ["project=ENG", "team=ENG", `parent=${task.id}`])
    refused(
      await request(`since=${since}&${filter}`, credentials),
      "not-found",
    );
});

test("the cursor pages through the tasks in the order of the task list, and either route takes the cursor of the other", async () => {
  const { ada, workspace, create, page } = await team();
  for (let n = 0; n < 5; n += 1) await create(ada.credentials);
  const query = "sort=createdAt&limit=2";
  const listed = await listTasks(workspace, ada.credentials, "sort=createdAt");
  const expected = listed.data.map(({ id }) => id);
  const first = await page(query);
  const second = await page(`${query}&cursor=${first.nextCursor}`);
  const third = await listTasks(
    workspace,
    ada.credentials,
    `${query}&cursor=${second.nextCursor}`,
  );
  expect([
    ...[...first.data, ...second.data].map(({ taskId }) => taskId),
    ...third.data.map(({ id }) => id),
  ]).toEqual(expected);
  expect(third.nextCursor).toBeNull();
});

test("a since that is missing, ahead or more than 90 days ago, a larger page and a wrong cursor answer 400", async () => {
  const { request, page } = await team();
  await page("limit=50", daysAgo(89.9));
  const since = `since=${daysAgo(1)}`;
  for (const [query, pointer] of [
    ["", "/since"],
    [`since=${daysAgo(-1)}`, "/since"],
    [`since=${daysAgo(90.1)}`, "/since"],
    [`${since}&limit=51`, "/limit"],
    [`${since}&cursor=wrong`, "/cursor"],
    [`${since}&sort=holderSince`, "/sort"],
  ] as const) {
    const { errors } = refused(await request(query), "validation");
    expect(errors).toMatchObject([{ in: "query", pointer }]);
  }
});

const somebody = fc.nat({ max: 1 });
const holder = fc.option(somebody, { nil: null });
const step = fc.record({
  by: somebody,
  kind: fc.constantFrom("write", "write", "write", "move", "delete", "archive"),
  fields: fc.record(
    {
      status: fc.constantFrom<StatusType>("unstarted", "started", "completed"),
      assignee: holder,
      delegate: holder,
    },
    { requiredKeys: [] },
  ),
});

test("over generated histories the spans have no gap and no overlap, and the last one holds the times and the waiting of the task list", async () => {
  const { workspace, ada, bo, teams, create, page, write, ids } = await team();
  const people = [ada, bo];
  const idOf = (n: number | null) => (n === null ? null : people[n]?.id);
  const as = (n: number) => people[n]?.credentials as Credentials;
  await fc.assert(
    fc.asyncProperty(
      somebody,
      holder,
      fc.boolean(),
      fc.array(step, { minLength: 3, maxLength: 10 }),
      async (creator, assignee, blocked, steps) => {
        const blocker =
          blocked && assignee !== null && creator !== assignee
            ? await create(as(creator))
            : null;
        const { id, createdAt } = await create(as(creator), {
          assigneeId: idOf(assignee),
          ...(blocker && { blockedBy: [blocker.id] }),
        });
        const unblocked =
          blocker &&
          (await write(as(creator), blocker.id, { statusId: ids.done }));
        let key: "ENG" | "OPS" = "ENG";
        for (const { by, kind, fields } of steps) {
          if (kind === "delete") {
            const gone = await addStatus(workspace, key, "Gone", "completed");
            const to = await statusIdOf(workspace, key, "started");
            const patch = { statusId: gone.id };
            written(await patchTask(workspace, as(by), id, patch));
            const path = `/api/v1/statuses/${gone.id}?moveTo=${to}`;
            await act(workspace, as(by), "DELETE", path);
            continue;
          }
          if (kind === "archive") {
            for (const action of ["archive", "restore"] as const)
              Task.parse(
                (await taskAction(workspace, as(by), id, action)).body,
              );
            continue;
          }
          if (kind === "move") key = key === "ENG" ? "OPS" : "ENG";
          const { status, assignee, delegate } = fields;
          written(
            await patchTask(workspace, as(by), id, {
              ...(kind === "move" && { projectId: teams[key].id }),
              ...(status && {
                statusId: await statusIdOf(workspace, key, status),
              }),
              ...(assignee !== undefined && { assigneeId: idOf(assignee) }),
              ...(delegate !== undefined && { delegateId: idOf(delegate) }),
            }),
          );
        }
        const query = "sort=-createdAt&limit=1";
        const [task] = (await listTasks(workspace, as(0), query)).data;
        const [answer] = (await page(query)).data;
        if (!task || !answer) throw new Error("The task is not listed");
        const { spans } = answer;
        expect([answer.taskId, spans[0]?.from]).toEqual([id, createdAt]);
        if (unblocked) {
          expect(spans[0]).toMatchObject({ to: unblocked, waiting: false });
          expect(spans[1]).toMatchObject({ from: unblocked, waiting: true });
        }
        expect(spans.map(({ to }) => to)).toEqual([
          ...spans.slice(1).map(({ from }) => from),
          null,
        ]);
        for (const { from, to } of spans)
          expect(to === null || from < to).toBe(true);
        const last = spans.at(-1);
        expect(last).toMatchObject({
          statusId: task.statusId,
          holderId: task.holderId,
          waiting: task.isWaiting,
        });
        const sinceOf = (field: "statusId" | "holderId") =>
          spans[
            spans.findLastIndex((span) => span[field] !== last?.[field]) + 1
          ]?.from;
        expect(sinceOf("statusId")).toBe(task.statusSince);
        const { rows } = await workspace.pool.query<{ at: Date }>(
          `SELECT change.created_at AS at FROM task_change AS change
           LEFT JOIN status AS source ON source.id = (changes #>> '{statusId,from}')::uuid
           LEFT JOIN status AS target ON target.id = (changes #>> '{statusId,to}')::uuid
           WHERE task_id = $1 AND changes #>> '{statusId,from}' IS NOT NULL
             AND coalesce(source.type, 'completed') = 'completed' AND target.type <> 'completed'
           ORDER BY change.id DESC LIMIT 1`,
          [id],
        );
        const reopened = rows[0]?.at.toISOString() ?? "";
        const times = [sinceOf("holderId") ?? "", reopened].sort();
        expect(task.holderId && times[1]).toBe(task.holderSince);
      },
    ),
    { numRuns: 25 },
  );
});
