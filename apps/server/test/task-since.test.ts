import { readFileSync } from "node:fs";
import {
  type StatusType,
  Task,
  type TaskChange,
  TaskListPage,
} from "@resolay/schema";
import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import {
  claimPullRequest,
  type ReadValues,
  storeRead,
} from "../src/db/pull-requests.ts";
import { type Standing, standingAfter } from "../src/domain/task-since.ts";
import type { Writer } from "../src/domain/tasks.ts";
import { systemActor } from "../src/events/log.ts";
import { githubLink } from "../src/github/client.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import {
  type Credentials,
  loopbackAllowed,
  secretKey,
  send,
} from "./client.ts";
import {
  addAgent,
  agentToken,
  createProject,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { startGitHubWithApp, storeGitHubApp } from "./github-fixtures.ts";
import {
  act,
  addStatus,
  commentOn,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  projectStatuses,
  readTask,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

vi.setConfig({ testTimeout: 60_000 });

const fill = readFileSync(
  new URL("../drizzle/0061_task_since.sql", import.meta.url),
  "utf8",
)
  .split("--> statement-breakpoint")
  .at(-1) as string;

async function team() {
  const workspace = await setUpWorkspace();
  const ada = await person(workspace, "ada");
  const bo = await person(workspace, "bo");
  const agent = await addAgent(workspace, "coder");
  const coder = {
    id: agent.id as string,
    credentials: await agentToken(workspace, agent),
  };
  const teams = {
    ENG: await createProject(workspace, workspace.admin, "ENG"),
    OPS: await createProject(workspace, workspace.admin, "OPS"),
  };
  for (const key of ["ENG", "OPS"])
    for (const { id } of [ada, bo, coder]) await setMember(workspace, key, id);
  const inEng = async (type: StatusType) => statusIdOf(workspace, "ENG", type);
  const ids = {
    backlog: await inEng("backlog"),
    todo: await inEng("unstarted"),
    doing: await inEng("started"),
    done: await inEng("completed"),
  };
  const by = (as: { credentials: Credentials }) => ({
    write: async (task: Task, fields: Record<string, unknown>) => {
      const sent = await patchTask(workspace, as.credentials, task.id, fields);
      const { change } = written(sent);
      return change?.change.createdAt as string;
    },
    create: (fields: Record<string, unknown>) =>
      newTask(workspace, as.credentials, {
        projectId: teams.ENG.id,
        title: "Work",
        statusId: ids.todo,
        ...fields,
      }),
  });
  const times = async ({ id }: Task) => {
    const { statusSince, holderSince, isWaiting } = await readTask(
      workspace,
      workspace.admin,
      id,
    );
    return { statusSince, holderSince, isWaiting };
  };
  return { workspace, ada, bo, coder, teams, ids, by, times };
}

test("a task waits for the person who got it from somebody else until that person changes its status, and nothing else restarts or ends it", async () => {
  const { workspace, ada, bo, coder, ids, by, times } = await team();
  const own = await by(ada).create({ assigneeId: ada.id });
  const created = own.createdAt;
  expect(own).toMatchObject({
    statusSince: created,
    holderSince: created,
    isWaiting: false,
  });
  expect(await times(await by(ada).create({}))).toMatchObject({
    holderSince: null,
    isWaiting: false,
  });

  const delegated = await by(ada).write(own, { delegateId: coder.id });
  const handedBack = await by(coder).write(own, { delegateId: null });
  expect(handedBack > delegated).toBe(true);
  const waiting = {
    statusSince: created,
    holderSince: handedBack,
    isWaiting: true,
  };
  expect(await times(own)).toEqual(waiting);

  await commentOn(workspace, ada.credentials, own.id, "I will look tomorrow");
  await by(ada).write(own, { title: "Renamed" });
  const { name } = (await projectStatuses(workspace, "ENG")).find(
    ({ id }) => id === ids.todo,
  ) ?? { name: "" };
  await act(
    workspace,
    workspace.admin,
    "PATCH",
    `/api/v1/statuses/${ids.todo}`,
    {
      name: `${name} next`,
    },
  );
  expect(await times(own)).toEqual(waiting);

  const startedByOther = await by(bo).write(own, { statusId: ids.doing });
  expect(await times(own)).toEqual({ ...waiting, statusSince: startedByOther });
  const takenUp = await by(ada).write(own, { statusId: ids.todo });
  expect(await times(own)).toEqual({
    statusSince: takenUp,
    holderSince: handedBack,
    isWaiting: false,
  });
});

test("a new assignee under the same delegate keeps the time with the delegate", async () => {
  const { ada, bo, coder, by, times } = await team();
  const task = await by(ada).create({ delegateId: coder.id });
  const before = await times(task);
  expect(before.isWaiting).toBe(true);
  await by(bo).write(task, { assigneeId: ada.id });
  expect(await times(task)).toEqual(before);
});

test("a reopened task starts again for its holder and waits when somebody else reopened it, and moving between closed statuses does not reopen it", async () => {
  const { workspace, ada, bo, ids, by, times } = await team();
  const task = await by(bo).create({ assigneeId: ada.id });
  const canceled = await statusIdOf(workspace, "ENG", "canceled");
  await by(ada).write(task, { statusId: ids.done });
  const closedAt = await by(bo).write(task, { statusId: canceled });
  expect(await times(task)).toEqual({
    statusSince: closedAt,
    holderSince: task.createdAt,
    isWaiting: false,
  });
  const byOther = await by(bo).write(task, { statusId: ids.todo });
  expect(await times(task)).toEqual({
    statusSince: byOther,
    holderSince: byOther,
    isWaiting: true,
  });
  await by(bo).write(task, { statusId: ids.done });
  const byHolder = await by(ada).write(task, { statusId: ids.todo });
  expect(await times(task)).toEqual({
    statusSince: byHolder,
    holderSince: byHolder,
    isWaiting: false,
  });
});

test("a move to another team starts the status again, keeps the time with the holder, and does not end the waiting unless the holder picks a status, and its sub-tasks follow the same rule", async () => {
  const { workspace, ada, bo, teams, by, times } = await team();
  const task = await by(bo).create({ assigneeId: ada.id });
  const child = await by(bo).create({ assigneeId: ada.id, parentId: task.id });
  const picked = await by(bo).create({ assigneeId: ada.id });
  const movedAt = await by(ada).write(task, { projectId: teams.OPS.id });
  expect(await times(task)).toEqual({
    statusSince: movedAt,
    holderSince: task.createdAt,
    isWaiting: true,
  });
  const moved = await times(child);
  expect(moved).toMatchObject({
    holderSince: child.createdAt,
    isWaiting: true,
  });
  expect(moved.statusSince).not.toBe(child.createdAt);

  const pickedAt = await by(ada).write(picked, {
    projectId: teams.OPS.id,
    statusId: await statusIdOf(workspace, "OPS", "started"),
  });
  expect(await times(picked)).toEqual({
    statusSince: pickedAt,
    holderSince: picked.createdAt,
    isWaiting: false,
  });
});

test("deleting a status starts the status of its tasks again, and ends the waiting only for the holder who deleted it", async () => {
  const { workspace, ada, bo, ids, by, times } = await team();
  await setMember(workspace, "ENG", ada.id, "admin");
  const review = await addStatus(workspace, "ENG", "Review", "started");
  const forAda = await by(bo).create({
    assigneeId: ada.id,
    statusId: review.id,
  });
  const forBo = await by(ada).create({
    assigneeId: bo.id,
    statusId: review.id,
  });
  await act(
    workspace,
    ada.credentials,
    "DELETE",
    `/api/v1/statuses/${review.id}?moveTo=${ids.doing}`,
  );
  for (const [task, isWaiting] of [
    [forAda, false],
    [forBo, true],
  ] as const) {
    const now = await times(task);
    expect(now).toMatchObject({ holderSince: task.createdAt, isWaiting });
    expect(now.statusSince).not.toBe(task.createdAt);
  }
});

test("a task that returns to its assignee because the delegate left, or was deactivated, waits for the assignee from then on", async () => {
  const { workspace, ada, bo, coder, by, times } = await team();
  for (const [delegate, method, path, body] of [
    [bo, "DELETE", `/api/v1/projects/ENG/members/${bo.id}`, undefined],
    [coder, "PATCH", `/api/v1/agents/${coder.id}`, { deactivated: true }],
  ] as const) {
    const task = await by(ada).create({
      assigneeId: ada.id,
      delegateId: delegate.id,
    });
    await act(workspace, workspace.admin, method, path, body);
    const now = await times(task);
    expect(now).toMatchObject({
      statusSince: task.createdAt,
      isWaiting: true,
    });
    expect(now.holderSince).not.toBe(task.createdAt);
  }
});

test("a task in the backlog, a blocked one, and an archived one do not wait, and waiting=true and waiting=false split the list as isWaiting does", async () => {
  const { workspace, ada, bo, ids, by, times } = await team();
  const forAda = { assigneeId: ada.id };
  const waits = await by(bo).create(forAda);
  const filed = await by(bo).create({ ...forAda, statusId: ids.backlog });
  const blocked = await by(bo).create(forAda);
  const archived = await by(bo).create(forAda);
  const closed = await by(bo).create({ ...forAda, statusId: ids.done });
  const blocker = await by(bo).create({});
  await link(workspace, bo.credentials, blocked.id, blocker.id);
  const answered = await taskAction(
    workspace,
    bo.credentials,
    archived.id,
    "archive",
  );
  expect(answered.body).toMatchObject({
    isWaiting: false,
    holderSince: archived.createdAt,
  });
  const matching = async (query: string) =>
    (await listTasks(workspace, ada.credentials, query)).data
      .map((task) => [task.id, task.isWaiting])
      .sort();
  expect(await matching("waiting=true")).toEqual([[waits.id, true]]);
  expect(await matching("waiting=false")).toEqual(
    [filed, blocked, closed, blocker].map(({ id }) => [id, false]).sort(),
  );
  expect(await matching("archived=true&waiting=true")).toEqual([]);
  expect(await matching("archived=true&waiting=false")).toEqual([
    [archived.id, false],
  ]);

  await by(bo).write(blocker, { statusId: ids.done });
  await by(bo).write(filed, { statusId: ids.todo });
  await taskAction(workspace, bo.credentials, archived.id, "restore");
  for (const task of [filed, blocked, archived]) {
    expect(await times(task)).toMatchObject({
      holderSince: task.createdAt,
      isWaiting: true,
    });
  }
});

test("a task that an agent hands back waits in every open status, and one that is only filed or passed on in the backlog does not", async () => {
  const { workspace, ada, bo, coder, ids, by } = await team();
  const triage = (await addStatus(workspace, "ENG", "Triage", "triage")).id;
  const withCoder = { assigneeId: ada.id, delegateId: coder.id };
  const returned: string[] = [];
  for (const statusId of [triage, ids.backlog, ids.todo, ids.doing]) {
    const task = await by(ada).create({ ...withCoder, statusId });
    const back = { delegateId: null };
    const sent = await patchTask(workspace, coder.credentials, task.id, back);
    expect(written(sent).task).toMatchObject({ statusId, isWaiting: true });
    returned.push(task.id);
  }
  const owned = await by(ada).create({
    assigneeId: coder.id,
    statusId: ids.backlog,
  });
  await by(coder).write(owned, { assigneeId: ada.id });
  returned.push(owned.id);
  for (const statusId of [triage, ids.backlog]) {
    const kept = await by(ada).create({ assigneeId: coder.id, statusId });
    const asked = { delegateId: ada.id };
    const sent = await patchTask(workspace, coder.credentials, kept.id, asked);
    expect(written(sent).task).toMatchObject({ statusId, isWaiting: true });
    await by(bo).write(kept, { assigneeId: bo.id });
    returned.push(kept.id);
  }

  const filed = { statusId: ids.backlog };
  await by(bo).create({ ...filed, assigneeId: ada.id });
  await by(coder).create({ ...filed, assigneeId: ada.id });
  const passedOn = await by(bo).create(filed);
  await by(coder).write(passedOn, { assigneeId: ada.id });
  const takenBack = await by(ada).create({ ...withCoder, ...filed });
  await by(bo).write(takenBack, { delegateId: null });
  const notHeld = await by(ada).create({
    ...filed,
    assigneeId: coder.id,
    delegateId: bo.id,
  });
  await by(coder).write(notHeld, { assigneeId: null, delegateId: ada.id });
  const byPerson = await by(ada).create({
    ...filed,
    assigneeId: ada.id,
    delegateId: bo.id,
  });
  await by(bo).write(byPerson, { delegateId: null });
  const done = await by(ada).create({ ...withCoder, statusId: ids.done });
  await by(coder).write(done, { delegateId: null });

  const waiting = async (value: boolean) =>
    (
      await listTasks(
        workspace,
        ada.credentials,
        `holder=me&waiting=${value}&sort=holderSince`,
      )
    ).data;
  const listed = await waiting(true);
  expect(listed.map(({ id }) => id)).toEqual(returned);
  expect(listed.every(({ isWaiting }) => isWaiting)).toBe(true);
  const others = await waiting(false);
  expect(others).toHaveLength(7);
  expect(others.some(({ isWaiting }) => isWaiting)).toBe(false);
});

test("a task handed back by an agent keeps waiting when others move it in and out of the backlog, until its holder moves it, and a reopened one starts again", async () => {
  const { ada, bo, coder, ids, by, times } = await team();
  const task = await by(ada).create({
    assigneeId: ada.id,
    delegateId: coder.id,
  });
  await by(coder).write(task, { delegateId: null });
  const waits = async () => (await times(task)).isWaiting;
  for (const statusId of [ids.backlog, ids.doing, ids.backlog]) {
    await by(bo).write(task, { statusId });
    expect(await waits()).toBe(true);
  }
  await by(bo).write(task, { statusId: ids.done });
  expect(await waits()).toBe(false);
  await by(bo).write(task, { statusId: ids.backlog });
  expect(await waits()).toBe(false);
  await by(bo).write(task, { statusId: ids.todo });
  expect(await waits()).toBe(true);
  await by(ada).write(task, { statusId: ids.backlog });
  expect(await waits()).toBe(false);
});

test("statusSince and holderSince sort the longest first, also over pages of equal times and over all holders that waiting=true keeps, and holderSince alone is a 400", async () => {
  const { workspace, ada, bo, by } = await team();
  const tasks: Task[] = [];
  for (let n = 0; n < 7; n += 1)
    tasks.push(
      n < 5
        ? await by(bo).create({ assigneeId: ada.id })
        : await by(ada).create({ assigneeId: bo.id }),
    );
  const at = (n: number) => `2026-12-0${1 + Math.floor(n / 3)}T00:00:00.000Z`;
  for (const [n, { id }] of tasks.entries()) {
    await workspace.pool.query(
      "UPDATE task SET status_since = $2, holder_since = $3 WHERE id = $1",
      [id, at(n), at(6 - n)],
    );
  }
  const ids = tasks.map(({ id }) => id);
  const holderOrder = [4, 5, 6, 1, 2, 3, 0].map((n) => ids[n]);
  for (const [query, expected] of [
    ["sort=statusSince", ids],
    ["sort=-statusSince", ids.toReversed()],
    ["waiting=true&sort=holderSince", holderOrder],
    [
      `holder=${ada.id}&sort=-holderSince`,
      holderOrder
        .toReversed()
        .filter((id) => ids.indexOf(id as Task["id"]) < 5),
    ],
  ] as const) {
    const visited: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listTasks>> = await listTasks(
        workspace,
        ada.credentials,
        `${query}&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      );
      visited.push(...page.data.map(({ id }) => id));
      expect(visited.length).toBeLessThanOrEqual(tasks.length);
      cursor = page.nextCursor;
    } while (cursor);
    expect([query, visited]).toEqual([query, expected]);
  }
  for (const query of ["sort=holderSince", "waiting=false&sort=-holderSince"]) {
    const { errors } = refused(
      await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
        as: ada.credentials,
      }),
      "validation",
    );
    expect(errors).toMatchObject([
      { pointer: "/sort", detail: expect.stringContaining("`waiting=true`") },
    ]);
  }
});

test("a held task that an earlier version stored without a time with its holder still lists by holderSince", async () => {
  const { workspace, ada, bo, by } = await team();
  const tasks = [
    await by(bo).create({ assigneeId: ada.id }),
    await by(bo).create({ assigneeId: ada.id }),
  ];
  await workspace.pool.query("UPDATE task SET holder_since = NULL");
  const query = "holder=me&sort=holderSince&limit=1";
  const first = await listTasks(workspace, ada.credentials, query);
  const second = await listTasks(
    workspace,
    ada.credentials,
    `${query}&cursor=${first.nextCursor}`,
  );
  expect([...first.data, ...second.data]).toMatchObject(
    tasks.map(({ id }) => ({ id, holderSince: null })),
  );
});

test.each(["statusSince", "holderSince"])(
  "a task inserted with the default time appears once when paging by %s",
  async (sort) => {
    const { workspace, ada, bo, by } = await team();
    const { pool } = workspace;
    const { id } = await by(bo).create({ assigneeId: ada.id });
    const insert = () =>
      pool.query<{ id: string }>(
        `WITH place AS (
          INSERT INTO task_alias (project_id, number, task_id)
          SELECT project_id, number + 1, uuidv7() FROM task
          WHERE id = $1 AND now() <> date_trunc('milliseconds', now())
          RETURNING project_id, number, task_id
        )
        INSERT INTO task (id, project_id, number, title, status_id, creator_id, assignee_id)
        SELECT place.task_id, place.project_id, place.number, 'Inserted task', status_id, creator_id, assignee_id
        FROM place CROSS JOIN task WHERE task.id = $1
        RETURNING id`,
        [id],
      );
    let inserted: { id: string } | undefined;
    for (let attempt = 0; attempt < 10 && !inserted; attempt++)
      [inserted] = (await insert()).rows;
    if (!inserted) throw new Error("Expected an insert within a millisecond");
    await pool.query(
      "UPDATE task SET status_since = '2100-01-01', holder_since = NULL WHERE id = $1",
      [id],
    );

    const query = `holder=me&sort=${sort}&limit=1`;
    const first = await listTasks(workspace, ada.credentials, query);
    expect(first.data.map(({ id }) => id)).toEqual([inserted.id]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listTasks(
      workspace,
      ada.credentials,
      `${query}&cursor=${first.nextCursor}`,
    );
    expect(second.data.map((task) => task.id)).toEqual([id]);
    expect(second.nextCursor).toBeNull();
  },
);

test("tasks without history whose creation time has microseconds come once each over the pages of both sorts", async () => {
  const { workspace, ada, bo, by } = await team();
  const { pool } = workspace;
  const ids = [
    (await by(bo).create({ assigneeId: ada.id })).id,
    (await by(bo).create({ assigneeId: ada.id })).id,
  ];
  await pool.query("DELETE FROM task_change");
  for (const [index, id] of ids.entries())
    await pool.query("UPDATE task SET created_at = $2 WHERE id = $1", [
      id,
      `2026-01-0${index + 1} 01:23:45.123456Z`,
    ]);
  await pool.query(fill);
  for (const sort of ["statusSince", "holderSince"]) {
    const query = `holder=me&sort=${sort}&limit=1`;
    const first = await listTasks(workspace, ada.credentials, query);
    const second = await listTasks(
      workspace,
      ada.credentials,
      `${query}&cursor=${first.nextCursor}`,
    );
    const visited = [...first.data, ...second.data].map(({ id }) => id);
    expect([sort, visited, second.nextCursor]).toEqual([sort, ids, null]);
  }
});

test("the waiting tasks of a team stay hidden from a person who cannot open it", async () => {
  const { workspace, ada, bo, by } = await team();
  await by(bo).create({ assigneeId: ada.id });
  const outsider = await person(workspace, "cy");
  const query = `holder=${ada.id}&waiting=true&sort=holderSince`;
  expect(await listTasks(workspace, outsider.credentials, query)).toEqual({
    data: [],
    nextCursor: null,
  });
});

test("a write answers the times that the next read answers, and a repeated request answers the first ones again", async () => {
  const { workspace, ada, bo, coder, ids, teams, by, times } = await team();
  const body = {
    projectId: teams.ENG.id,
    title: "Once",
    statusId: ids.todo,
    assigneeId: ada.id,
  };
  const key = { "Idempotency-Key": "once" };
  const create = () => postTask(workspace, bo.credentials, body, key);
  const first = written(await create(), 201).task;
  expect(await times(first)).toEqual({
    statusSince: first.statusSince,
    holderSince: first.holderSince,
    isWaiting: true,
  });
  await by(ada).write(first, { statusId: ids.doing, delegateId: coder.id });
  expect(written(await create(), 201).task).toEqual(first);
});

test("events carry none of the times", async () => {
  const { workspace, ada, bo, coder, ids, by } = await team();
  const task = await by(bo).create({ assigneeId: ada.id });
  const blocker = await by(bo).create({ parentId: task.id });
  await link(workspace, bo.credentials, task.id, blocker.id);
  await by(ada).write(task, { delegateId: coder.id, statusId: ids.doing });
  await by(ada).write(blocker, { statusId: ids.done });
  await taskAction(workspace, bo.credentials, task.id, "archive");
  const { rows } = await workspace.pool.query<{ type: string; data: object }>(
    "SELECT type, data FROM event WHERE task_id IS NOT NULL",
  );
  expect(new Set(rows.map(({ type }) => type))).toEqual(
    new Set([
      "task.created",
      "task.updated",
      "task.assigned",
      "task.delegated",
      "task.unblocked",
      "task.children_resolved",
      "task.archived",
      "dependency.created",
    ]),
  );
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/events?types=task.*&limit=500",
    { as: workspace.admin },
  );
  for (const text of [JSON.stringify(rows), sent.text]) {
    expect(text).toContain(task.id);
    expect(text).not.toMatch(/statusSince|holderSince|isWaiting|awaitsHolder/);
  }
});

test("an answer without the times is still a valid task and page", async () => {
  const { ada, by } = await team();
  const { statusSince, holderSince, isWaiting, ...earlier } = await by(
    ada,
  ).create({});
  expect(Task.parse(earlier)).not.toHaveProperty("statusSince");
  const page = { data: [earlier], nextCursor: null };
  expect(TaskListPage.parse(page).data).toHaveLength(1);
});

type Entry = { by: Writer; at: string } & Pick<TaskChange, "changes">;
type Place = Parameters<typeof standingAfter>[1];

const eitherType = ["backlog", "completed"] as const;

function replay(
  entries: readonly Entry[],
  typeOf: (id: string) => StatusType | undefined,
  mapped: ReadonlySet<string> = new Set(),
) {
  let held = { assigneeId: null, delegateId: null } as Pick<
    Task,
    "assigneeId" | "delegateId"
  >;
  let last = null as (Place & Standing) | null;
  for (const { by, at, changes } of entries) {
    held = {
      assigneeId: changes.assigneeId ? changes.assigneeId.to : held.assigneeId,
      delegateId: changes.delegateId ? changes.delegateId.to : held.delegateId,
    };
    const before = last;
    const statusId = changes.statusId?.to ?? before?.statusId;
    if (!statusId) throw new Error("A history starts with a status");
    const holderId = held.delegateId ?? held.assigneeId;
    const typesOf = (id: string) => {
      const type = typeOf(id);
      return type ? [type] : eitherType;
    };
    const possible = typesOf(statusId).flatMap((statusType): Standing[] => {
      const after = { statusId, statusType, holderId };
      const picked = !mapped.has(at);
      const write = { by, at };
      if (!before) return [standingAfter(null, after, write, picked)];
      if (before.statusId === statusId)
        return [standingAfter({ ...before, statusType }, after, write, picked)];
      return typesOf(before.statusId).map((left) =>
        standingAfter({ ...before, statusType: left }, after, write, picked),
      );
    });
    const [first] = possible;
    if (!first) throw new Error("A status has at least one possible type");
    last = {
      ...first,
      statusId,
      holderId,
      holderSince:
        possible
          .map(({ holderSince }) => holderSince)
          .sort()
          .at(-1) ?? null,
      awaitsHolder: possible.every(({ awaitsHolder }) => awaitsHolder),
      handedBack: possible.every(({ handedBack }) => handedBack),
    };
  }
  if (!last) throw new Error("A task has a history");
  return last;
}

function returnedByAgent(
  entries: readonly Entry[],
  types: ReadonlyMap<string, StatusType>,
) {
  const closed = (id = "") =>
    ["completed", "canceled"].includes(types.get(id) ?? "");
  const now: Record<string, string | null | undefined> = {};
  let returned = false;
  for (const { by, changes } of entries) {
    const holder = now.delegateId ?? now.assigneeId;
    const wasClosed = closed(now.statusId ?? "");
    for (const field of ["assigneeId", "delegateId", "statusId"] as const)
      if (changes[field]) now[field] = changes[field].to;
    const next = now.delegateId ?? now.assigneeId;
    if (next !== holder || (wasClosed && !closed(now.statusId ?? "")))
      returned = !!next && by.kind === "agent" && by.id === holder;
  }
  return returned;
}

const values: ReadValues = {
  state: "open",
  draft: false,
  reviewRequested: false,
  reviewDecision: "none",
  checkRuns: "none",
  commitStatus: "none",
  closedAt: null,
};
const pullRequestReads: ReadValues[] = [
  { ...values, draft: true },
  values,
  { ...values, reviewRequested: true },
  { ...values, state: "merged", closedAt: new Date("2100-01-01") },
];

const somebody = fc.nat({ max: 2 });
const holder = fc.option(somebody, { nil: null });
const anyStatus = fc.nat({ max: 20 });
const step = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("write" as const),
      by: somebody,
      fields: fc.record(
        { status: anyStatus, assignee: holder, delegate: holder },
        { requiredKeys: [] },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      by: somebody,
      fields: fc.record({ status: anyStatus }, { requiredKeys: [] }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("deleteStatus" as const),
      by: somebody,
      type: fc.constantFrom<StatusType>("started", "completed"),
      to: anyStatus,
      leavesFirst: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("leave" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("agentGives" as const) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("pullRequest" as const) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("archive" as const) }),
  },
);

type Step = typeof step extends fc.Arbitrary<infer Value> ? Value : never;
const everyKind: Step[] = [
  { kind: "write", by: 0, fields: { status: 0, assignee: null, delegate: 2 } },
  { kind: "leave" },
  ...pullRequestReads.map(() => ({ kind: "pullRequest" as const })),
  { kind: "write", by: 0, fields: { status: 0 } },
  { kind: "deleteStatus", by: 0, type: "started", to: 0, leavesFirst: true },
  { kind: "move", by: 0, fields: {} },
  { kind: "write", by: 0, fields: { assignee: 1 } },
];

test("over generated histories the stored times are those that the history replays to, and the migration fills the same ones", {
  timeout: 300_000,
}, async () => {
  const { workspace, ada, bo, coder, teams } = await team();
  const { pool } = workspace;
  const people = [ada, bo, coder];
  for (const key of ["ENG", "OPS"])
    for (const { id } of [ada, bo])
      await setMember(workspace, key, id, "admin");
  const hosted = await startGitHubWithApp();
  hosted.repositories = [
    { id: 42, name: "web", private: true, owner: { login: "Acme" } },
  ];
  await storeGitHubApp(workspace, hosted.pem);
  const db = database(pool);
  const github = githubLink(loopbackAllowed, { apiUrl: hosted.github.url });
  await repositoryLister({ db, secretKey, github, now: () => new Date() })();
  const server = await systemActor(db);

  const types = new Map<string, StatusType>();
  for (const key of ["ENG", "OPS"])
    for (const { id, type } of await projectStatuses(workspace, key))
      types.set(id, type);
  const seen = new Map<string, number>();
  const count = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  const historyOf = async (id: string) =>
    (
      await pool.query<Omit<Entry, "at"> & { at: Date }>(
        `SELECT json_build_object('id', actor.id, 'kind', actor.kind) AS by, changes, task_change.created_at AS at
         FROM task_change JOIN actor ON actor.id = actor_id WHERE task_id = $1 ORDER BY task_change.id`,
        [id],
      )
    ).rows.map((row) => ({ ...row, at: row.at.toISOString() }));
  const stored = async () =>
    new Map(
      (
        await pool.query<{
          id: string;
          status_since: Date;
          holder_since: Date | null;
          awaits_holder: boolean;
        }>("SELECT id, status_since, holder_since, awaits_holder FROM task")
      ).rows.map((row) => [
        row.id,
        {
          statusSince: row.status_since.toISOString(),
          holderSince: row.holder_since?.toISOString() ?? null,
          awaitsHolder: row.awaits_holder,
        },
      ]),
    );

  let run = 0;
  const tasks: string[] = [];
  await fc.assert(
    fc.asyncProperty(
      somebody,
      holder,
      fc.array(step, { minLength: 4, maxLength: 14 }),
      async (creator, assignee, steps) => {
        run += 1;
        let key: "ENG" | "OPS" = "ENG";
        const statusesOf = async () => {
          const found = await projectStatuses(workspace, key);
          for (const { id, type } of found) types.set(id, type);
          return found;
        };
        const at = async (n: number) => {
          const all = await statusesOf();
          return all[n % all.length]?.id;
        };
        const idOf = (n: number | null) =>
          n === null ? null : (people[n]?.id ?? null);
        const as = (n: number) => people[n]?.credentials as Credentials;
        const task = await newTask(workspace, as(creator), {
          projectId: teams.ENG.id,
          title: "Work",
          assigneeId: idOf(assignee),
          pullRequests: [{ url: `https://github.com/acme/web/pull/${run}` }],
        });
        tasks.push(task.id);
        const mapped = new Set<string>();
        let reads = 0;
        const compare = async () => {
          await statusesOf();
          const history = await historyOf(task.id);
          const kept = (await stored()).get(task.id);
          const replayed = replay(history, (id) => types.get(id), mapped);
          expect(replayed).toMatchObject(kept ?? {});
          const handed = returnedByAgent(history, types);
          expect(replayed.handedBack).toBe(handed);
          const read = await readTask(workspace, workspace.admin, task.id);
          const type = types.get(read.statusId) ?? "completed";
          const isDue = handed
            ? type !== "completed" && type !== "canceled"
            : type === "unstarted" || type === "started";
          expect(read.isWaiting).toBe(Boolean(kept?.awaitsHolder && isDue));
          const { data } = await listTasks(
            workspace,
            workspace.admin,
            "waiting=true&limit=200",
          );
          expect(data.some(({ id }) => id === task.id)).toBe(read.isWaiting);
          return { history, kept };
        };
        for (const next of steps) {
          if (next.kind === "write" || next.kind === "move") {
            const { status, assignee, delegate } = {
              assignee: undefined,
              delegate: undefined,
              ...next.fields,
            };
            const moves = next.kind === "move";
            if (moves) key = key === "ENG" ? "OPS" : "ENG";
            const { change, task: answered } = written(
              await patchTask(workspace, as(next.by), task.id, {
                ...(moves && { projectId: teams[key].id }),
                ...(status !== undefined && { statusId: await at(status) }),
                ...(assignee !== undefined && { assigneeId: idOf(assignee) }),
                ...(delegate !== undefined && { delegateId: idOf(delegate) }),
              }),
            );
            if (moves && status === undefined && change)
              mapped.add(change.change.createdAt);
            const read = await readTask(workspace, workspace.admin, task.id);
            expect(read.isWaiting).toBe(answered.isWaiting);
          } else if (next.kind === "deleteStatus") {
            const target = (await at(next.to)) as string;
            const { id } = await addStatus(workspace, key, "Gone", next.type);
            types.set(id, next.type);
            written(
              await patchTask(workspace, as(next.by), task.id, {
                statusId: id,
              }),
            );
            if (next.leavesFirst)
              written(
                await patchTask(workspace, as(2), task.id, {
                  statusId: target,
                }),
              );
            await act(
              workspace,
              next.by === 2 ? workspace.admin : as(next.by),
              "DELETE",
              `/api/v1/statuses/${id}?moveTo=${target}`,
            );
          } else if (next.kind === "leave") {
            const { delegateId } = await readTask(
              workspace,
              workspace.admin,
              task.id,
            );
            if (!delegateId) continue;
            const role = delegateId === coder.id ? "member" : "admin";
            const path = `/api/v1/projects/${key}/members/${delegateId}`;
            await act(workspace, workspace.admin, "DELETE", path);
            await setMember(workspace, key, delegateId, role);
          } else if (next.kind === "agentGives") {
            const mine = { assigneeId: coder.id, delegateId: null };
            await patchTask(workspace, as(0), task.id, mine);
            await patchTask(workspace, as(2), task.id, { delegateId: ada.id });
            await compare();
          } else if (next.kind === "pullRequest") {
            const read = pullRequestReads[reads];
            if (!read) continue;
            reads += 1;
            await pool.query(
              "UPDATE pull_request SET claimed_until = NULL, next_read_at = CASE WHEN number = $1 THEN now() END",
              [run],
            );
            const claimed = await claimPullRequest(db, github);
            if (!claimed || !("row" in claimed))
              throw new Error("No pull request to read");
            await storeRead(db, claimed.row, read, null, server);
          } else {
            for (const action of ["archive", "restore"] as const)
              await taskAction(workspace, as(0), task.id, action);
          }
          count(next.kind);
        }
        await compare();
        const backlog = (await statusesOf()).find(
          ({ type }) => type === "backlog",
        );
        await patchTask(workspace, as(0), task.id, {
          statusId: backlog?.id,
          assigneeId: ada.id,
          delegateId: coder.id,
        });
        const { task: returned } = written(
          await patchTask(workspace, as(2), task.id, { delegateId: null }),
        );
        const read = await readTask(workspace, workspace.admin, task.id);
        expect([returned.isWaiting, read.isWaiting]).toEqual([true, true]);
        const { history, kept } = await compare();
        for (const { by, changes } of history) {
          const { from, to } = changes.statusId ?? {};
          if (by.id === server.id)
            count(changes.pullRequest ? "by a pull request" : "by the server");
          if (from && to && /completed|canceled/.test(types.get(from) ?? ""))
            if (!/completed|canceled/.test(types.get(to) ?? ""))
              count("reopened");
        }
        if (kept?.awaitsHolder) count("awaits its holder");
      },
    ),
    {
      numRuns: 30,
      examples: [0, 1, 2].map((by): [number, number, Step[]] => [
        by,
        1,
        everyKind,
      ]),
    },
  );
  for (const what of [
    "write",
    "move",
    "deleteStatus",
    "leave",
    "by a pull request",
    "by the server",
    "reopened",
    "awaits its holder",
    "agentGives",
  ])
    expect([what, (seen.get(what) ?? 0) > 2]).toEqual([what, true]);

  await pool.query(
    "UPDATE task SET status_since = '2000-01-01', holder_since = '2000-01-01', awaits_holder = NOT awaits_holder",
  );
  await pool.query(fill);
  const { rows: left } = await pool.query<{ id: string; type: StatusType }>(
    "SELECT id, type FROM status",
  );
  const known = new Map(left.map(({ id, type }) => [id, type]));
  const filled = await stored();
  const hidden = (await Promise.all(tasks.map(historyOf)))
    .flat()
    .filter(({ changes: { statusId } }) => statusId && !known.has(statusId.to));
  expect(hidden.length).toBeGreaterThan(2);
  for (const id of tasks)
    expect(
      replay(await historyOf(id), (type) => known.get(type)),
    ).toMatchObject(filled.get(id) ?? {});
});
