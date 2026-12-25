import { EventsPage } from "@resolay/schema";
import { expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { fanOutNotifications } from "../src/events/inbox.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  agentToken,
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
    const page = await changesAfter(workspace, as, lastSeq);
    expect(page.lastSeq).toBeGreaterThan(lastSeq);
    return page.changed;
  };
  return { workspace, alice, bob, eng, ops, seenBy };
}

test("changesOnly names the end of the log and whether a readable event follows", async () => {
  const { workspace, alice, bob, eng, ops, seenBy } = await setUp();
  const start = await changesAfter(workspace, bob.credentials, end);
  expect(start).toMatchObject({ changed: false, newestNotificationSeq: 0 });
  expect(await changesAfter(workspace, bob.credentials, start.lastSeq)).toEqual(
    start,
  );
  const create = (projectId: string) => () =>
    newTask(workspace, alice.credentials, { projectId, title: "Work" });
  expect(await seenBy(bob.credentials, create(eng.id))).toBe(true);
  expect(await seenBy(bob.credentials, create(ops.id))).toBe(false);
});

test("changesOnly reports a task that leaves the caller's team, and a lost membership", async () => {
  const { workspace, alice, bob, eng, ops, seenBy } = await setUp();
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
  });
  const patch = (body: object) => async () =>
    written(
      await patchTask(workspace, alice.credentials, task.id, { ...body }),
    );
  expect(await seenBy(bob.credentials, patch({ projectId: ops.id }))).toBe(
    true,
  );
  expect(await seenBy(bob.credentials, patch({ title: "Later" }))).toBe(false);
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

test("changesOnly reports a public team that becomes private to a person who could open it, and not to an agent", async () => {
  const { workspace, alice, seenBy } = await setUp();
  const cara = await person(workspace, "cara");
  const coder = await addAgent(workspace, "coder");
  await changeVisibility(workspace, alice.credentials, "OPS", "public");
  let forTheAgent: boolean | undefined;
  expect(
    await seenBy(cara.credentials, async () => {
      forTheAgent = await seenBy(await agentToken(workspace, coder), () =>
        changeVisibility(workspace, alice.credentials, "OPS", "private"),
      );
    }),
  ).toBe(true);
  expect(forTheAgent).toBe(false);
});

test("changesOnly names a notification only once it is written", async () => {
  const { workspace, alice, bob, eng } = await setUp();
  await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Work",
    assigneeId: bob.id,
  });
  const before = await changesAfter(workspace, bob.credentials, end);
  expect(before.newestNotificationSeq).toBe(0);
  await fanOutNotifications(database(workspace.pool));
  const after = await changesAfter(workspace, bob.credentials, before.lastSeq);
  expect(after.changed).toBe(false);
  expect(after.newestNotificationSeq).toBeGreaterThan(0);
  expect(
    await changesAfter(workspace, alice.credentials, before.lastSeq),
  ).toMatchObject({ newestNotificationSeq: 0 });
});

test("changesOnly reports pruned events as a change", async () => {
  const { workspace, bob } = await setUp();
  const { lastSeq } = await changesAfter(workspace, bob.credentials, end);
  await workspace.pool.query("DELETE FROM event");
  expect(await changesAfter(workspace, bob.credentials, 0)).toMatchObject({
    changed: true,
    lastSeq,
  });
});
