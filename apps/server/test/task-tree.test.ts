import type { Task } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import { createProject, setUpWorkspace, type Workspace } from "./fixtures.ts";
import {
  eventsAfter,
  eventsOfType,
  lastSeq,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

let workspace: Workspace;
let alice: Credentials;
let bob: { credentials: Credentials; id: string };
let projects = 0;

beforeAll(async () => {
  workspace = await setUpWorkspace();
  alice = (await person(workspace, "alice")).credentials;
  bob = await person(workspace, "bob");
});

async function project(): Promise<{
  id: string;
  key: string;
  statuses: { started: string; done: string; canceled: string };
}> {
  projects += 1;
  const key = `T${projects}`;
  const created = await createProject(workspace, alice, key);
  return {
    id: created.id,
    key,
    statuses: {
      started: await statusIdOf(workspace, key, "started"),
      done: await statusIdOf(workspace, key, "completed"),
      canceled: await statusIdOf(workspace, key, "canceled"),
    },
  };
}

function task(
  projectId: string,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  return newTask(workspace, alice, { projectId, title, ...fields });
}

const noChildren = {
  triage: 0,
  backlog: 0,
  unstarted: 0,
  started: 0,
  completed: 0,
  canceled: 0,
};

describe("the task tree", () => {
  test("a parent is set on create or by PATCH, by UUID or identifier, and the change records the parent's id", async () => {
    const { id } = await project();
    const parent = await task(id, "Ship CSV export");
    const created = written(
      await postTask(workspace, alice, {
        projectId: id,
        title: "Export API",
        parentId: parent.identifier,
      }),
      201,
    );
    expect(created.task.parentId).toBe(parent.id);
    expect(created.change?.change.changes.parentId).toEqual({
      from: null,
      to: parent.id,
    });

    const other = await task(id, "Export button");
    const moved = written(
      await patchTask(workspace, alice, created.task.identifier, {
        parentId: other.id,
      }),
    );
    expect(moved.change?.change.changes).toEqual({
      parentId: { from: parent.id, to: other.id },
    });
    const detached = written(
      await patchTask(workspace, alice, created.task.id, { parentId: null }),
    );
    expect(detached.task.parentId).toBeNull();
    expect(
      (await readTask(workspace, alice, created.task.id)).parentId,
    ).toBeNull();
  });

  test("a parent that is the task itself or one of its descendants is refused with task-tree-cycle", async () => {
    const { id } = await project();
    const top = await task(id, "Top");
    const middle = await task(id, "Middle", { parentId: top.id });
    const bottom = await task(id, "Bottom", { parentId: middle.id });

    refused(
      await patchTask(workspace, alice, top.id, { parentId: top.id }),
      "task-tree-cycle",
    );
    refused(
      await patchTask(workspace, alice, top.id, { parentId: bottom.id }),
      "task-tree-cycle",
    );
    refused(
      await patchTask(workspace, alice, middle.id, {
        parentId: bottom.identifier,
      }),
      "task-tree-cycle",
    );
    expect((await readTask(workspace, alice, top.id)).version).toBe(1);

    const regrafted = written(
      await patchTask(workspace, alice, bottom.id, { parentId: top.id }),
    );
    expect(regrafted.task.parentId).toBe(top.id);
    written(await patchTask(workspace, alice, middle.id, { parentId: null }));
    written(await patchTask(workspace, alice, top.id, { parentId: middle.id }));
  });

  test("a parent may be in another project the caller reads, and a parent the caller cannot read is a 404", async () => {
    const { id } = await project();
    const other = await project();
    const hidden = await newTask(workspace, bob.credentials, {
      projectId: (await createProject(workspace, bob.credentials, "HID")).id,
      title: "Hidden",
    });
    const elsewhere = await task(other.id, "Elsewhere");
    const child = await task(id, "Child", { parentId: elsewhere.identifier });
    expect(child.parentId).toBe(elsewhere.id);
    expect(
      (await readTask(workspace, alice, elsewhere.id)).childCounts,
    ).toEqual({ ...noChildren, backlog: 1 });

    refused(
      await patchTask(workspace, alice, child.id, { parentId: hidden.id }),
      "not-found",
    );
    refused(
      await postTask(workspace, alice, {
        projectId: id,
        title: "Orphan",
        parentId: hidden.identifier,
      }),
      "not-found",
    );
    refused(
      await patchTask(workspace, alice, child.id, {
        parentId: "00000000-0000-7000-8000-000000000000",
      }),
      "not-found",
    );
  });

  test("child counts by status type appear on every read and follow the children's moves", async () => {
    const { id, key, statuses } = await project();
    const parent = await task(id, "Parent");
    const first = await task(id, "First", { parentId: parent.id });
    await task(id, "Second", {
      parentId: parent.id,
      statusId: statuses.started,
    });
    await task(id, "Third", { parentId: parent.id, statusId: statuses.done });
    const expected = { ...noChildren, backlog: 1, started: 1, completed: 1 };
    expect((await readTask(workspace, alice, parent.id)).childCounts).toEqual(
      expected,
    );
    const listed = await listTasks(workspace, alice, `project=${key}`);
    expect(
      listed.data.find((row) => row.id === parent.id)?.childCounts,
    ).toEqual(expected);

    written(
      await patchTask(workspace, alice, first.id, {
        statusId: statuses.canceled,
      }),
    );
    written(await patchTask(workspace, alice, first.id, { parentId: null }));
    expect((await readTask(workspace, alice, parent.id)).childCounts).toEqual({
      ...noChildren,
      started: 1,
      completed: 1,
    });
  });

  test("task.children_resolved fires once the parent's last unresolved child resolves, archived children included", async () => {
    const { id, statuses } = await project();
    const parent = await task(id, "Ship CSV export");
    const api = await task(id, "Export API", { parentId: parent.id });
    const button = await task(id, "Export button", { parentId: parent.id });
    const docs = await task(id, "Docs", { parentId: parent.id });
    expect(
      (await taskAction(workspace, alice, docs.id, "archive")).status,
    ).toBe(200);
    const from = await lastSeq(workspace);
    const resolvedEvents = async () =>
      eventsOfType(
        await eventsAfter(workspace, from, "task.children_resolved"),
        "task.children_resolved",
      ).filter((event) => event.taskId === parent.id);

    written(
      await patchTask(workspace, alice, api.id, { statusId: statuses.done }),
    );
    written(
      await patchTask(workspace, alice, button.id, {
        statusId: statuses.canceled,
      }),
    );
    expect(await resolvedEvents()).toEqual([]);

    written(
      await patchTask(workspace, alice, docs.id, { statusId: statuses.done }),
    );
    const [event, ...more] = await resolvedEvents();
    expect(more).toEqual([]);
    expect(event?.subject).toEqual({ type: "task", id: parent.id });
    expect(event?.data.object.childCounts).toEqual({
      ...noChildren,
      completed: 2,
      canceled: 1,
    });
    expect(
      event?.data.children
        .map((child) => [child.identifier, child.statusType])
        .sort(),
    ).toEqual(
      [
        [api.identifier, "completed"],
        [button.identifier, "canceled"],
        [docs.identifier, "completed"],
      ].sort(),
    );

    written(
      await patchTask(workspace, alice, api.id, {
        statusId: statuses.canceled,
      }),
    );
    expect(await resolvedEvents()).toHaveLength(1);
    written(
      await patchTask(workspace, alice, api.id, {
        statusId: statuses.started,
      }),
    );
    written(
      await patchTask(workspace, alice, api.id, { statusId: statuses.done }),
    );
    expect(await resolvedEvents()).toHaveLength(2);
  });

  test("a child that resolves while it changes parents sends no task.children_resolved", async () => {
    const { id, statuses } = await project();
    const first = await task(id, "First parent");
    const second = await task(id, "Second parent");
    const child = await task(id, "Child", { parentId: first.id });
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice, child.id, {
        parentId: second.id,
        statusId: statuses.done,
      }),
    );
    expect(
      await eventsAfter(workspace, from, "task.children_resolved"),
    ).toEqual([]);
  });

  test("the parent filter keeps direct children, and the ancestor filter keeps the whole subtree", async () => {
    const { id, key } = await project();
    const root = await task(id, "Root");
    const child = await task(id, "Child", { parentId: root.id });
    const grandchild = await task(id, "Grandchild", { parentId: child.id });
    const sibling = await task(id, "Sibling", { parentId: root.id });
    await task(id, "Unrelated");
    const ids = async (query: string) =>
      (await listTasks(workspace, alice, query)).data
        .map((row) => row.identifier)
        .sort();
    expect(await ids(`project=${key}&parent=${root.identifier}`)).toEqual(
      [child.identifier, sibling.identifier].sort(),
    );
    expect(await ids(`ancestor=${root.id}`)).toEqual(
      [child.identifier, grandchild.identifier, sibling.identifier].sort(),
    );
    expect(await ids(`ancestor=${child.identifier}`)).toEqual([
      grandchild.identifier,
    ]);
    refused(
      await send(workspace.app, "GET", "/api/v1/tasks?parent=NOPE-1", {
        as: alice,
      }),
      "not-found",
    );
  });
});
