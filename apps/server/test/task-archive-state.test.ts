import { TaskArchiveState } from "@resolay/schema";
import { expect, test } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, runInLockOrder } from "./held-locks.ts";
import {
  eventsOf,
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  storedRows,
  taskAction,
} from "./task-fixtures.ts";

let keys = 0;

function setState(
  { app }: Workspace,
  as: Credentials,
  ref: string,
  archived: boolean,
  version: number,
  headers: Record<string, string> = {},
): Promise<Sent> {
  keys += 1;
  return send(app, "POST", `/api/v1/tasks/${ref}/archive-state`, {
    as,
    body: { archived },
    headers: {
      "If-Match": `"${version}"`,
      "Idempotency-Key": `state-${keys}`,
      ...headers,
    },
  });
}

function answered(sent: Sent) {
  expect(sent.status, sent.text).toBe(200);
  const answer = TaskArchiveState.parse(sent.body);
  expect(sent.headers.get("etag")).toBe(`"${answer.task.version}"`);
  return answer;
}

async function team() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Coil the rope",
  });
  return { workspace, alice, bob, ops, task };
}

test("two people who archive the same task: one changes it, and the other gets 412 with the current version", async () => {
  const { workspace, alice, bob, task } = await team();
  const sent = await Promise.all(
    [alice, bob].map(({ credentials }) =>
      setState(workspace, credentials, task.id, true, 1),
    ),
  );
  const [first, second] = sent.toSorted((a, b) => a.status - b.status) as [
    Sent,
    Sent,
  ];
  expect(answered(first)).toMatchObject({
    changed: true,
    task: { version: 2, archivedAt: expect.any(String) },
  });
  expect(refused(second, "precondition-failed").version).toBe(2);
  expect(await storedRows(workspace, "task_change", task.id)).toBe(2);
});

test("a state that the task already has answers changed false and records nothing, and a restore records one entry and one event", async () => {
  const { workspace, alice, task } = await team();
  const as = alice.credentials;
  expect(
    answered(await setState(workspace, as, task.id, false, 1)),
  ).toMatchObject({ changed: false, task: { version: 1 } });
  answered(await setState(workspace, as, task.identifier, true, 1));
  expect(
    answered(await setState(workspace, as, task.id, true, 2)),
  ).toMatchObject({ changed: false, task: { version: 2 } });
  expect(
    answered(await setState(workspace, as, task.id, false, 2)),
  ).toMatchObject({ changed: true, task: { version: 3, archivedAt: null } });
  expect(
    (await eventsOf(workspace, task.id, as)).map(({ type }) => type),
  ).toEqual(["task.created", "task.archived", "task.restored"]);
  expect(await storedRows(workspace, "task_change", task.id)).toBe(3);
});

test("a restore after someone edited the task, or restored and archived it again, gets 412 and leaves it", async () => {
  const { workspace, alice, bob, task } = await team();
  answered(await setState(workspace, alice.credentials, task.id, true, 1));
  await patchTask(workspace, bob.credentials, task.id, { priority: 1 });
  const edited = await setState(
    workspace,
    alice.credentials,
    task.id,
    false,
    2,
  );
  expect(refused(edited, "precondition-failed").version).toBe(3);
  await taskAction(workspace, bob.credentials, task.id, "restore");
  await taskAction(workspace, bob.credentials, task.id, "archive");
  const again = await setState(workspace, alice.credentials, task.id, false, 3);
  expect(refused(again, "precondition-failed").version).toBe(5);
  expect(
    (await readTask(workspace, alice.credentials, task.id)).archivedAt,
  ).not.toBeNull();
});

test.each([
  ["alice", "precondition-failed"],
  ["bob", "not-found"],
] as const)(
  "a move that commits first gives %s %s",
  async (name, slug) => {
    const { workspace, alice, bob, ops, task } = await team();
    const caller = name === "alice" ? alice : bob;
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [task.id]);
    const [moved, archived] = await runInLockOrder(
      workspace,
      gate,
      () =>
        patchTask(workspace, alice.credentials, task.id, { teamId: ops.id }),
      () => setState(workspace, caller.credentials, task.id, true, 1),
    );
    expect(moved.status, moved.text).toBe(200);
    const refusal = refused(archived, slug);
    if (name === "alice") expect(refusal.version).toBe(2);
    expect(
      (await readTask(workspace, alice.credentials, task.id)).archivedAt,
    ).toBeNull();
  },
  30_000,
);

test("the same key replays the answer and writes nothing, another version or state is refused, and a lost Team answers 404", async () => {
  const { workspace, alice, bob, task } = await team();
  const key = { "Idempotency-Key": "archive-once" };
  const archive = (version: number, archived = true) =>
    setState(workspace, bob.credentials, task.id, archived, version, key);
  const first = await archive(1);
  answered(first);
  await taskAction(workspace, alice.credentials, task.id, "restore");
  const again = await archive(1);
  expect(again.headers.get("idempotency-replayed")).toBe("true");
  expect(again.body).toEqual(first.body);
  refused(await archive(3), "idempotency-key-reused");
  refused(await archive(1, false), "idempotency-key-reused");
  expect(await readTask(workspace, alice.credentials, task.id)).toMatchObject({
    version: 3,
    archivedAt: null,
  });
  const left = await send(
    workspace.app,
    "DELETE",
    `/api/v1/teams/ENG/members/${bob.id}`,
    { as: alice.credentials },
  );
  expect(left.status, left.text).toBe(204);
  refused(await archive(1), "not-found");
  refused(
    await setState(workspace, bob.credentials, task.id, true, 3),
    "not-found",
  );
});

test("both headers and a boolean are required, and a wildcard is refused", async () => {
  const { workspace, alice, task } = await team();
  const post = (headers: Record<string, string>, body: unknown) =>
    send(workspace.app, "POST", `/api/v1/tasks/${task.id}/archive-state`, {
      as: alice.credentials,
      headers,
      body,
    });
  const body = { archived: true };
  const key = { "Idempotency-Key": "strict" };
  refused(await post(key, body), "validation");
  refused(await post({ "If-Match": '"1"' }, body), "validation");
  for (const tag of ["*", "1", 'W/"1"'])
    refused(await post({ ...key, "If-Match": tag }, body), "validation");
  refused(await post({ ...key, "If-Match": '"1"' }, {}), "validation");
  expect((await readTask(workspace, alice.credentials, task.id)).version).toBe(
    1,
  );
});
