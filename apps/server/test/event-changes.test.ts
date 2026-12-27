import { EventsPage } from "@resolay/schema";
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
import { act, newTask, patchTask, person, written } from "./task-fixtures.ts";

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

test("changesOnly reports a task moving away to callers who can still read its source team", async () => {
  const { workspace, alice, bob, eng, ops } = await setUp();
  const outsider = await person(workspace, "outsider");
  const former = await person(workspace, "former-member");
  const inactive = await person(workspace, "inactive-member");
  await setMember(workspace, eng.key, former.id);
  await setMember(workspace, eng.key, inactive.id);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  await act(
    workspace,
    alice.credentials,
    "DELETE",
    `/api/v1/projects/ENG/members/${former.id}`,
  );
  await act(
    workspace,
    workspace.admin,
    "PATCH",
    `/api/v1/users/${inactive.id}`,
    { deactivated: true },
  );
  const { lastSeq } = await changesAfter(workspace, bob.credentials, end);
  written(
    await patchTask(workspace, alice.credentials, task.id, {
      projectId: ops.id,
    }),
  );
  for (const [as, changed] of [
    [bob.credentials, true],
    [outsider.credentials, false],
    [former.credentials, false],
  ] as const) {
    expect((await changesAfter(workspace, as, lastSeq)).changed).toBe(changed);
  }
  const listed = await send(
    workspace.app,
    "GET",
    `/api/v1/events?after=${lastSeq}`,
    {
      as: bob.credentials,
    },
  );
  expect(EventsPage.parse(listed.body).data).toEqual([]);
  const denied = await send(
    workspace.app,
    "GET",
    `/api/v1/events?changesOnly=true&after=${lastSeq}`,
    { as: inactive.credentials },
  );
  expect(denied.status).toBe(401);
});

test("changesOnly skips a public team closing and reports the caller losing membership", async () => {
  const { workspace, alice, bob, seenBy } = await setUp();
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
