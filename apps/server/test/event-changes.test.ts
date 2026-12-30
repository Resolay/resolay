import { EventsPage, Notification, page } from "@resolay/schema";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { fanOutNotifications } from "../src/events/inbox.ts";
import { type Credentials, send } from "./client.ts";
import {
  changeVisibility,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  act,
  commentOn,
  lastSeq,
  newTask,
  patchTask,
  person,
  written,
} from "./task-fixtures.ts";

const end = Number.MAX_SAFE_INTEGER;
const NotificationPage = page(Notification);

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
  await joinAsOwner(workspace, "ENG");
  await joinAsOwner(workspace, "OPS");
  await setMember(workspace, "ENG", bob.id);
  const seenBy = async (as: Credentials, change: () => Promise<unknown>) => {
    await fanOutNotifications(database(workspace.pool));
    const { lastSeq } = await changesAfter(workspace, as, end);
    await change();
    await fanOutNotifications(database(workspace.pool));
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

test("changesOnly reports whether a readable event follows", async () => {
  const { workspace, alice, bob, eng, ops, seenBy } = await setUp();
  await fanOutNotifications(database(workspace.pool));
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

test("changesOnly refreshes the Inbox again after delayed fan-out", async () => {
  const { workspace, alice, bob, eng } = await setUp();
  const db = database(workspace.pool);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  const inbox = async () => {
    const response = await send(
      workspace.app,
      "GET",
      "/api/v1/notifications?unreadOnly=true",
      {
        as: bob.credentials,
      },
    );
    expect(response.status).toBe(200);
    return NotificationPage.parse(response.body).data;
  };
  await fanOutNotifications(db);
  const start = await lastSeq(workspace);
  const comment = await commentOn(
    workspace,
    alice.credentials,
    task.id,
    "@bob please review",
  );
  const head = await lastSeq(workspace);
  const first = await changesAfter(workspace, bob.credentials, start);
  expect(first).toEqual({ data: [], lastSeq: start, changed: true });
  expect(head).toBeGreaterThan(first.lastSeq);
  expect(await inbox()).toEqual([]);
  await fanOutNotifications(db);
  const next = await changesAfter(workspace, bob.credentials, first.lastSeq);
  expect(next).toEqual({ data: [], lastSeq: head, changed: true });
  expect(await inbox()).toMatchObject([{ unreadMentionCommentId: comment.id }]);
  expect(await changesAfter(workspace, bob.credentials, next.lastSeq)).toEqual({
    data: [],
    lastSeq: head,
    changed: false,
  });
});

test("changesOnly floors the cursor at a valid after and caps a bootstrap cursor", async () => {
  const { workspace, alice, bob, eng } = await setUp();
  await fanOutNotifications(database(workspace.pool));
  const caughtUp = await lastSeq(workspace);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  const between = await lastSeq(workspace);
  await commentOn(workspace, alice.credentials, task.id, "Please review");
  const head = await lastSeq(workspace);
  for (const [after, cursor] of [
    [0, caughtUp],
    [between, between],
    [head, head],
    [end, caughtUp],
  ] as const) {
    expect(
      (await changesAfter(workspace, bob.credentials, after)).lastSeq,
    ).toBe(cursor);
  }
});

test("changesOnly advances past an expired event with fan-out still pending", async () => {
  const { workspace, alice, bob, eng } = await setUp();
  await fanOutNotifications(database(workspace.pool));
  const start = await lastSeq(workspace);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  const older = await lastSeq(workspace);
  await workspace.pool.query(
    "UPDATE event SET occurred_at = now() - interval '61 seconds' WHERE seq > $1",
    [start],
  );
  await commentOn(workspace, alice.credentials, task.id, "Please review");
  const head = await lastSeq(workspace);
  expect(await changesAfter(workspace, bob.credentials, start)).toEqual({
    data: [],
    lastSeq: older,
    changed: true,
  });
  await workspace.pool.query(
    "UPDATE event SET occurred_at = now() - interval '61 seconds' WHERE seq > $1",
    [older],
  );
  expect(await changesAfter(workspace, bob.credentials, older)).toEqual({
    data: [],
    lastSeq: head,
    changed: true,
  });
  expect(await changesAfter(workspace, bob.credentials, head)).toEqual({
    data: [],
    lastSeq: head,
    changed: false,
  });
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
  await fanOutNotifications(database(workspace.pool));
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
  await fanOutNotifications(database(workspace.pool));
  const { lastSeq } = await changesAfter(workspace, bob.credentials, end);
  await workspace.pool.query("DELETE FROM event");
  const query = vi.spyOn(pg.Client.prototype, "query");
  const searches = async (after: number) => {
    query.mockClear();
    const page = await changesAfter(workspace, bob.credentials, after);
    const sent = query.mock.calls.map(([first]) => JSON.stringify(first));
    const found = sent.filter((sql) =>
      sql.includes('select \\"seq\\" from \\"event\\" where'),
    );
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
