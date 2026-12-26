import { EventsPage, TaskDetail, TaskListPage } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  changeVisibility,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  act,
  commentOn,
  link,
  newTask,
  patchTask,
  person,
  statusIdOf,
  taskAction,
  unlink,
  written,
} from "./task-fixtures.ts";

const end = Number.MAX_SAFE_INTEGER;

async function changesAfter(
  { app }: Workspace,
  as: Credentials,
  after: number,
) {
  const sent = await send(
    app,
    "GET",
    `/api/v1/events?changesOnly=true&after=${after}`,
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  const page = EventsPage.parse(sent.body);
  expect(page.data).toEqual([]);
  return page;
}

async function setUp() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  await setMember(workspace, "ENG", bob.id);
  const seenBy = async (as: Credentials, change: () => Promise<unknown>) => {
    const { lastSeq } = await changesAfter(workspace, as, end);
    await change();
    const answer = await changesAfter(workspace, as, lastSeq);
    expect(answer.lastSeq).toBeGreaterThan(lastSeq);
    const listed = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${lastSeq}`,
      { as },
    );
    const events = EventsPage.parse(listed.body).data;
    expect(answer.changed).toBe(events.length > 0);
    return answer.changed;
  };
  return { workspace, alice, bob, eng, ops, seenBy };
}

test("changesOnly names the end of the log and whether a readable event follows", async () => {
  const { workspace, alice, bob, eng, ops, seenBy } = await setUp();
  const start = await changesAfter(workspace, bob.credentials, end);
  expect(start).toEqual({
    data: [],
    lastSeq: expect.any(Number),
    changed: false,
  });
  expect(await changesAfter(workspace, bob.credentials, start.lastSeq)).toEqual(
    start,
  );
  const create = (projectId: string) => () =>
    newTask(workspace, alice.credentials, { projectId, title: "Work" });
  expect(await seenBy(bob.credentials, create(eng.id))).toBe(true);
  expect(await seenBy(bob.credentials, create(ops.id))).toBe(false);
});

test("changesOnly tells no more than the list of events about a task that moves away, a public team that closes and a lost membership", async () => {
  const { workspace, alice, bob, eng, ops, seenBy } = await setUp();
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  expect(
    await seenBy(bob.credentials, async () =>
      written(
        await patchTask(workspace, alice.credentials, task.id, {
          projectId: ops.id,
        }),
      ),
    ),
  ).toBe(false);
  await changeVisibility(workspace, alice.credentials, "OPS", "public");
  expect(
    await seenBy(bob.credentials, () =>
      changeVisibility(workspace, alice.credentials, "OPS", "private"),
    ),
  ).toBe(false);
  expect(
    await seenBy(bob.credentials, () =>
      act(
        workspace,
        alice.credentials,
        "DELETE",
        `/api/v1/projects/ENG/members/${bob.id}`,
      ),
    ),
  ).toBe(true);
});

async function related() {
  const all = await setUp();
  const { workspace, alice, eng, ops } = all;
  const add = (projectId: string, body = {}) =>
    newTask(workspace, alice.credentials, { projectId, title: "Old", ...body });
  const parent = await add(ops.id);
  const child = await add(eng.id, { parentId: parent.id });
  const near = await add(eng.id);
  const waiting = await add(ops.id);
  await link(workspace, alice.credentials, waiting.id, child.id);
  const patch = (body: object, ref: string = child.id) =>
    patchTask(workspace, alice.credentials, ref, { ...body });
  const rows = async (key: string, as = alice.credentials) => {
    const query = `project=${key}&sort=priority&rowContext=true`;
    const path = `/api/v1/tasks?${query}`;
    const sent = await send(workspace.app, "GET", path, { as });
    return TaskListPage.parse(sent.body).data;
  };
  return { ...all, add, parent, child, near, waiting, patch, rows };
}

type Related = Awaited<ReturnType<typeof related>>;

for (const [name, write, teams, tasks] of [
  ["a title", ({ patch }) => patch({ title: "New" }), 2, 3],
  [
    "a title without relations",
    ({ patch, near }) => patch({ title: "New" }, near.id),
    1,
    1,
  ],
  [
    "a status that a parent counts and a blocked task waits for",
    async ({ patch, workspace }) =>
      patch({ statusId: await statusIdOf(workspace, "ENG", "completed") }),
    2,
    3,
  ],
  [
    "a comment",
    ({ workspace, alice, near }) =>
      commentOn(workspace, alice.credentials, near.id, "Done"),
    1,
    1,
  ],
  [
    "a new blocker",
    ({ workspace, alice, near, parent }) =>
      link(workspace, alice.credentials, near.id, parent.id),
    2,
    2,
  ],
  [
    "a removed blocker",
    ({ workspace, alice, waiting, child }) =>
      unlink(workspace, alice.credentials, waiting.id, child.id),
    2,
    3,
  ],
  [
    "an assignment with a note",
    ({ patch, alice, near }) =>
      patch({ assigneeId: alice.id, handoffNote: "Yours" }, near.id),
    1,
    1,
  ],
  ["a priority", ({ patch, near }) => patch({ priority: 1 }, near.id), 1, null],
  ["a new task", ({ add, eng }) => add(eng.id), 1, null],
  [
    "an archived task",
    ({ workspace, alice, near }) =>
      taskAction(workspace, alice.credentials, near.id, "archive"),
    1,
    null,
  ],
  ["a parent", ({ patch }) => patch({ parentId: null }), null, null],
  ["a move", ({ patch, ops }) => patch({ projectId: ops.id }), null, null],
  [
    "the name of a team",
    ({ workspace, alice }) =>
      act(workspace, alice.credentials, "PATCH", "/api/v1/projects/ENG", {
        name: "New",
      }),
    null,
    null,
  ],
] satisfies [
  string,
  (each: Related) => Promise<unknown>,
  number | null,
  number | null,
][]) {
  test(`changesOnly names every list and row that ${name} changes`, async () => {
    const each = await related();
    const { workspace, alice, eng, ops, rows } = each;
    const lists = async () =>
      new Map([
        [eng.id, await rows("ENG")],
        [ops.id, await rows("OPS")],
      ]);
    const { lastSeq } = await changesAfter(workspace, alice.credentials, end);
    const before = await lists();
    await write(each);
    const after = await lists();
    const answer = await changesAfter(workspace, alice.credentials, lastSeq);
    expect(answer.teamIds?.length ?? null).toBe(teams);
    expect(answer.taskIds?.length ?? null).toBe(tasks);
    for (const [id, list] of after) {
      const old = before.get(id) ?? [];
      if (answer.teamIds?.includes(id) === false) expect(list).toEqual(old);
      if (!answer.taskIds) continue;
      expect(list.map((row) => row.id)).toEqual(old.map((row) => row.id));
      const others = (row: { id: string }) =>
        !(answer.taskIds as string[]).includes(row.id);
      expect(list.filter(others)).toEqual(old.filter(others));
    }
  });
}

test("changesOnly names nothing next to an event the caller may not read, and no task of a team they cannot read", async () => {
  const each = await related();
  const { workspace, bob, eng, ops, near, child, patch, add } = each;
  const as = bob.credentials;
  const { lastSeq } = await changesAfter(workspace, as, end);
  written(await patch({ title: "New" }));
  expect(await changesAfter(workspace, as, lastSeq)).toMatchObject({
    teamIds: [eng.id],
    taskIds: [child.id],
  });
  written(await patch({ title: "New" }, near.id));
  await add(ops.id);
  expect(await changesAfter(workspace, as, lastSeq)).toEqual({
    data: [],
    lastSeq: expect.any(Number),
    changed: true,
  });
});

test("a task read alone has the values of its row in the list", async () => {
  const { workspace, alice, rows } = await related();
  for (const { parentIdentifier: _, ...row } of await rows("ENG")) {
    const path = `/api/v1/tasks/${row.id}`;
    const sent = await send(workspace.app, "GET", path, {
      as: alice.credentials,
    });
    expect(TaskDetail.parse(sent.body)).toEqual(row);
  }
});

test("changesOnly reports pruned events as a change without a search for one", async () => {
  const { workspace, bob } = await setUp();
  const { lastSeq } = await changesAfter(workspace, bob.credentials, end);
  await workspace.pool.query("DELETE FROM event");
  const query = vi.spyOn(pg.Client.prototype, "query");
  const searches = async (after: number) => {
    query.mockClear();
    const page = await changesAfter(workspace, bob.credentials, after);
    const sent = query.mock.calls.map(([first]) => JSON.stringify(first));
    const found = sent.filter((sql) => /from \\"event\\".* order by/.test(sql));
    return { ...page, searches: found.length };
  };
  const answer = { data: [], lastSeq };
  expect(await searches(0)).toEqual({ ...answer, changed: true, searches: 0 });
  expect(await searches(lastSeq)).toEqual({
    ...answer,
    changed: false,
    searches: 1,
  });
  query.mockRestore();
});
