import { TimelineItem } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import { createProject, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  eventsAfter,
  lastSeq,
  link,
  newTask,
  person,
  readTask,
  taskAction,
  unlink,
} from "./task-fixtures.ts";

async function changesOf(
  workspace: Workspace,
  as: Credentials,
  ref: string,
): Promise<Record<string, unknown>[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}/timeline`,
    { as },
  );
  expect(sent.status).toBe(200);
  return (sent.body as { data: unknown[] }).data
    .map((item) => TimelineItem.parse(item))
    .flatMap((item) => (item.kind === "change" ? [item.change.changes] : []));
}

async function project() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const task = (title: string) =>
    newTask(workspace, alice.credentials, { projectId: eng.id, title });
  return { workspace, as: alice.credentials, task };
}

describe("archive and resolution", () => {
  test("an archived blocker or child stays unresolved: its dependent stays blocked and its parent gets no task.children_resolved", async () => {
    const { workspace, as, task } = await project();
    const blocked = await task("Blocked");
    const blocker = await task("Blocker");
    await link(workspace, as, blocked.id, blocker.id);
    const parent = await task("Parent");
    const child = await newTask(workspace, as, {
      projectId: parent.projectId,
      title: "Child",
      parentId: parent.id,
    });
    const from = await lastSeq(workspace);
    await taskAction(workspace, as, blocker.id, "archive");
    await taskAction(workspace, as, child.id, "archive");
    expect((await readTask(workspace, as, blocked.id)).isBlocked).toBe(true);
    expect((await readTask(workspace, as, parent.id)).childCounts.backlog).toBe(
      1,
    );
    expect(
      (await eventsAfter(workspace, from, "task.*", as)).map(
        (event) => event.type,
      ),
    ).toEqual(["task.archived", "task.archived"]);
  });
});

describe("task history beyond field writes", () => {
  test("an archive and a restore are each recorded in the task's history", async () => {
    const { workspace, as, task } = await project();
    const created = await task("Old idea");
    const archived = await taskAction(workspace, as, created.id, "archive");
    const restored = await taskAction(workspace, as, created.id, "restore");
    const archivedAt = (archived.body as { archivedAt: string }).archivedAt;
    expect(restored.status).toBe(200);
    expect((await changesOf(workspace, as, created.id)).slice(1)).toEqual([
      { archivedAt: { from: null, to: archivedAt } },
      { archivedAt: { from: archivedAt, to: null } },
    ]);
  });

  test("adding and removing a dependency is recorded on the blocked task and on the blocker, and bumps both versions", async () => {
    const { workspace, as, task } = await project();
    const blocked = await task("Blocked");
    const blocker = await task("Blocker");
    const other = await task("Other blocker");
    await link(workspace, as, blocked.id, other.id);
    await link(workspace, as, blocked.id, blocker.id);
    await unlink(workspace, as, blocked.id, blocker.id);
    const sorted = (ids: string[]) => [...ids].sort();
    expect((await changesOf(workspace, as, blocked.id)).slice(1)).toEqual([
      { blockerIds: { from: [], to: [other.id] } },
      {
        blockerIds: {
          from: [other.id],
          to: sorted([other.id, blocker.id]),
        },
      },
      {
        blockerIds: {
          from: sorted([other.id, blocker.id]),
          to: [other.id],
        },
      },
    ]);
    expect((await changesOf(workspace, as, blocker.id)).slice(1)).toEqual([
      { blockingIds: { from: [], to: [blocked.id] } },
      { blockingIds: { from: [blocked.id], to: [] } },
    ]);
    expect((await readTask(workspace, as, blocked.id)).version).toBe(4);
    expect((await readTask(workspace, as, blocker.id)).version).toBe(3);
  });

  test("a dependency write that changes nothing records nothing", async () => {
    const { workspace, as, task } = await project();
    const blocked = await task("Blocked");
    const blocker = await task("Blocker");
    await link(workspace, as, blocked.id, blocker.id);
    expect((await link(workspace, as, blocked.id, blocker.id)).status).toBe(
      200,
    );
    await unlink(workspace, as, blocked.id, blocker.id);
    expect((await unlink(workspace, as, blocked.id, blocker.id)).status).toBe(
      204,
    );
    expect(await changesOf(workspace, as, blocked.id)).toHaveLength(3);
  });

  test("archive, restore, and dependency history stays in the timeline after event retention prunes the events", async () => {
    const { workspace, as, task } = await project();
    const blocked = await task("Blocked");
    const blocker = await task("Blocker");
    await link(workspace, as, blocked.id, blocker.id);
    await taskAction(workspace, as, blocked.id, "archive");
    await taskAction(workspace, as, blocked.id, "restore");
    const before = await changesOf(workspace, as, blocked.id);
    await workspace.pool.query("DELETE FROM event");
    expect(await changesOf(workspace, as, blocked.id)).toEqual(before);
    expect(before).toHaveLength(4);
  });
});
