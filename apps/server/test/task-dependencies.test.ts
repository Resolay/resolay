import { Dependency, type Event, type Task } from "@resolay/schema";
import { beforeAll, describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  eventsOfType,
  lastSeq,
  link,
  listTasks,
  newTask,
  patchTask,
  person,
  projectWithStatuses,
  readTask,
  refused,
  type TestProject,
  taskAction,
  unlink,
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

function project(): Promise<TestProject> {
  projects += 1;
  return projectWithStatuses(workspace, alice, `D${projects}`);
}

function task(
  projectId: string,
  title: string,
  fields: Record<string, unknown> = {},
): Promise<Task> {
  return newTask(workspace, alice, { projectId, title, ...fields });
}

async function linked(blocked: Task, blocker: Task): Promise<Dependency> {
  const sent = await link(workspace, alice, blocked.id, blocker.identifier);
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Dependency.parse(sent.body);
}

async function setStatus(target: Task, statusId: string): Promise<void> {
  written(await patchTask(workspace, alice, target.id, { statusId }));
}

async function since(from: number, types = "task.*,dependency.*") {
  return eventsAfter(workspace, from, types, alice);
}

function unblockedOf(events: readonly Event[], target: Task) {
  return eventsOfType(events, "task.unblocked").filter(
    (event) => event.taskId === target.id,
  );
}

describe("dependencies", () => {
  test("a blocker is added by UUID or identifier with 201 and dependency.created, and a repeat answers 200 with the same edge and no event", async () => {
    const { id } = await project();
    const blocker = await task(id, "Export API");
    const blocked = await task(id, "Integration test");
    const from = await lastSeq(workspace);
    const created = await linked(blocked, blocker);
    expect(created).toMatchObject({
      blockerId: blocker.id,
      blockedId: blocked.id,
    });
    const repeat = await link(workspace, alice, blocked.identifier, blocker.id);
    expect(repeat.status).toBe(200);
    expect(Dependency.parse(repeat.body)).toEqual(created);

    const events = await since(from);
    expect(events.map((event) => event.type)).toEqual(["dependency.created"]);
    expect(events[0]).toMatchObject({
      subject: { type: "dependency", id: created.id },
      taskId: blocked.id,
      projectId: id,
      data: { object: created },
    });
  });

  test("a task cannot block itself", async () => {
    const { id } = await project();
    const lonely = await task(id, "Lonely");
    refused(
      await link(workspace, alice, lonely.id, lonely.identifier),
      "dependency-on-itself",
    );
  });

  test("an edge that would close a cycle is refused with dependency-cycle and the identifiers around the cycle", async () => {
    const { id } = await project();
    const a = await task(id, "A");
    const b = await task(id, "B");
    const c = await task(id, "C");
    await linked(b, a);
    await linked(c, b);
    const problem = refused(
      await link(workspace, alice, a.id, c.id),
      "dependency-cycle",
    );
    expect(problem.cycle).toEqual([
      c.identifier,
      a.identifier,
      b.identifier,
      c.identifier,
    ]);
    refused(await link(workspace, alice, a.id, b.id), "dependency-cycle");
    await linked(c, a);
  });

  test("an edge may join a task and its own ancestor or descendant", async () => {
    const { id } = await project();
    const parent = await task(id, "Parent");
    const child = await task(id, "Child", { parentId: parent.id });
    await linked(parent, child);
    expect((await readTask(workspace, alice, parent.id)).isBlocked).toBe(true);
  });

  test("an edge may cross projects the caller reads, and a task the caller cannot read is a 404", async () => {
    const { id } = await project();
    const other = await project();
    const hidden = await newTask(workspace, bob.credentials, {
      projectId: (await createProject(workspace, bob.credentials, "DHID")).id,
      title: "Hidden",
    });
    const blocked = await task(id, "Here");
    const blocker = await task(other.id, "There");
    await linked(blocked, blocker);
    expect((await readTask(workspace, alice, blocked.id)).isBlocked).toBe(true);
    refused(await link(workspace, alice, blocked.id, hidden.id), "not-found");
    refused(await link(workspace, alice, hidden.id, blocked.id), "not-found");
    refused(await unlink(workspace, alice, blocked.id, hidden.id), "not-found");
  });

  test("isBlocked holds while an open task has an unresolved blocker, on reads, lists, and write results", async () => {
    const { id, key, statuses } = await project();
    const blocker = await task(id, "Blocker");
    const other = await task(id, "Other blocker", {
      statusId: statuses.canceled,
    });
    const blocked = await task(id, "Blocked");
    expect(blocked.isBlocked).toBe(false);
    await linked(blocked, other);
    expect((await readTask(workspace, alice, blocked.id)).isBlocked).toBe(
      false,
    );
    await linked(blocked, blocker);
    expect((await readTask(workspace, alice, blocked.id)).isBlocked).toBe(true);
    const listed = await listTasks(workspace, alice, `project=${key}`);
    expect(listed.data.find((row) => row.id === blocked.id)?.isBlocked).toBe(
      true,
    );

    const closed = written(
      await patchTask(workspace, alice, blocked.id, {
        statusId: statuses.done,
      }),
    );
    expect(closed.task.isBlocked).toBe(false);
    const reopened = written(
      await patchTask(workspace, alice, blocked.id, {
        statusId: statuses.started,
      }),
    );
    expect(reopened.task.isBlocked).toBe(true);
    const renamed = written(
      await patchTask(workspace, alice, blocked.id, { title: "Renamed" }),
    );
    expect(renamed.task.isBlocked).toBe(true);
  });

  test("the blocks, blockedBy, and blocked filters list the neighbors and the blocked tasks", async () => {
    const { id, key } = await project();
    const api = await task(id, "API");
    const button = await task(id, "Button");
    const test_ = await task(id, "Integration test");
    const release = await task(id, "Release");
    await linked(test_, api);
    await linked(test_, button);
    await linked(release, test_);
    const ids = async (query: string) =>
      (await listTasks(workspace, alice, query)).data
        .map((row) => row.identifier)
        .sort();
    expect(await ids(`blocks=${test_.identifier}`)).toEqual(
      [api.identifier, button.identifier].sort(),
    );
    expect(await ids(`blockedBy=${test_.id}`)).toEqual([release.identifier]);
    expect(await ids(`project=${key}&blocked=true`)).toEqual(
      [test_.identifier, release.identifier].sort(),
    );
    expect(await ids(`project=${key}&blocked=false`)).toEqual(
      [api.identifier, button.identifier].sort(),
    );
    refused(
      await send(workspace.app, "GET", "/api/v1/tasks?blocks=NOPE-9", {
        as: alice,
      }),
      "not-found",
    );
  });

  test("fan-out and fan-in: task.unblocked fires only once the second blocker resolves, and task.children_resolved after the last child", async () => {
    const { id, key, statuses } = await project();
    const coder = await addAgent(workspace, "dep-coder");
    const ui = await addAgent(workspace, "dep-ui-agent");
    const planner = bob;
    for (const member of [coder.id, ui.id, planner.id]) {
      await setMember(workspace, key, member, "member", alice);
    }
    const ship = await task(id, "Ship CSV export", {
      delegateId: planner.id,
    });
    const child = (title: string, fields: Record<string, unknown> = {}) =>
      newTask(workspace, planner.credentials, {
        projectId: id,
        title,
        parentId: ship.id,
        assigneeId: planner.id,
        ...fields,
      });
    const api = await child("Export API", {
      delegateId: coder.id,
      handoffNote: "Close the task when done.",
    });
    const button = await child("Export button", {
      delegateId: ui.id,
      handoffNote: "Close the task when done.",
    });
    const docs = await child("Document the export");
    const integration = await child("Integration test");
    await linked(integration, api);
    await linked(integration, button);
    expect(
      (await readTask(workspace, alice, ship.id)).childCounts.backlog,
    ).toBe(4);

    const from = await lastSeq(workspace);
    await setStatus(api, statuses.done);
    expect(unblockedOf(await since(from), integration)).toEqual([]);

    await setStatus(button, statuses.done);
    const [unblocked, ...more] = unblockedOf(await since(from), integration);
    expect(more).toEqual([]);
    expect(unblocked?.data.object).toMatchObject({
      id: integration.id,
      isBlocked: false,
      holderId: planner.id,
    });
    expect(
      unblocked?.data.blockers
        .map((blocker) =>
          "hidden" in blocker
            ? ["hidden"]
            : [blocker.identifier, blocker.statusType],
        )
        .sort(),
    ).toEqual(
      [
        [api.identifier, "completed"],
        [button.identifier, "completed"],
      ].sort(),
    );

    await setStatus(integration, statuses.done);
    expect(eventsOfType(await since(from), "task.children_resolved")).toEqual(
      [],
    );
    await setStatus(docs, statuses.done);
    const resolved = eventsOfType(await since(from), "task.children_resolved");
    expect(resolved.map((event) => event.taskId)).toEqual([ship.id]);
    expect(resolved[0]?.data.object.holderId).toBe(planner.id);
    expect(resolved[0]?.data.object.childCounts.completed).toBe(4);
  });

  test("each dependent whose last unresolved blocker resolves gets its own task.unblocked, archived dependents included", async () => {
    const { id, statuses } = await project();
    const blocker = await task(id, "Blocker");
    const first = await task(id, "First");
    const second = await task(id, "Second");
    const stillBlocked = await task(id, "Still blocked");
    const closed = await task(id, "Closed", { statusId: statuses.done });
    const other = await task(id, "Other blocker");
    for (const dependent of [first, second, stillBlocked, closed]) {
      await linked(dependent, blocker);
    }
    await linked(stillBlocked, other);
    expect(
      (await taskAction(workspace, alice, second.id, "archive")).status,
    ).toBe(200);

    const from = await lastSeq(workspace);
    await setStatus(blocker, statuses.canceled);
    const events = eventsOfType(await since(from), "task.unblocked");
    expect(events.map((event) => event.taskId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(events[0]?.data.blockers).toEqual([
      {
        id: blocker.id,
        identifier: blocker.identifier,
        projectId: id,
        outcomeId: null,
        statusType: "canceled",
      },
    ]);
  });

  test("deleting an edge unblocks an open task only when the removed blocker was its last unresolved one", async () => {
    const { id, statuses } = await project();
    const open = await task(id, "Open blocker");
    const other = await task(id, "Other open blocker");
    const done = await task(id, "Done blocker", { statusId: statuses.done });
    const blocked = await task(id, "Blocked");
    await linked(blocked, open);
    await linked(blocked, other);
    await linked(blocked, done);

    const from = await lastSeq(workspace);
    expect((await unlink(workspace, alice, blocked.id, other.id)).status).toBe(
      204,
    );
    expect(unblockedOf(await since(from), blocked)).toEqual([]);

    expect(
      (await unlink(workspace, alice, blocked.identifier, open.identifier))
        .status,
    ).toBe(204);
    const [unblocked, ...more] = unblockedOf(await since(from), blocked);
    expect(more).toEqual([]);
    expect(unblocked?.data.blockers).toEqual([
      {
        id: done.id,
        identifier: done.identifier,
        projectId: done.projectId,
        outcomeId: null,
        statusType: "completed",
      },
    ]);
    expect(unblocked?.data.object.isBlocked).toBe(false);
    expect((await readTask(workspace, alice, blocked.id)).isBlocked).toBe(
      false,
    );

    const after = await lastSeq(workspace);
    expect((await unlink(workspace, alice, blocked.id, done.id)).status).toBe(
      204,
    );
    expect((await unlink(workspace, alice, blocked.id, done.id)).status).toBe(
      204,
    );
    expect((await since(after)).map((event) => event.type)).toEqual([
      "dependency.deleted",
    ]);
  });

  test("deleting the edge of a closed task, or of a resolved blocker, sends no task.unblocked", async () => {
    const { id, statuses } = await project();
    const blocker = await task(id, "Blocker");
    const closed = await task(id, "Closed");
    const resolvedBlocker = await task(id, "Resolved blocker");
    const waiting = await task(id, "Waiting");
    await linked(closed, blocker);
    await linked(waiting, resolvedBlocker);
    await setStatus(closed, statuses.done);
    await setStatus(resolvedBlocker, statuses.done);

    const from = await lastSeq(workspace);
    await unlink(workspace, alice, closed.id, blocker.id);
    await unlink(workspace, alice, waiting.id, resolvedBlocker.id);
    expect(eventsOfType(await since(from), "task.unblocked")).toEqual([]);
  });

  test("nothing fires when a task becomes blocked, or when a blocker reopens", async () => {
    const { id, statuses } = await project();
    const blocker = await task(id, "Blocker", { statusId: statuses.done });
    const blocked = await task(id, "Blocked");
    const from = await lastSeq(workspace);
    await linked(blocked, blocker);
    await setStatus(blocker, statuses.started);
    expect((await readTask(workspace, alice, blocked.id)).isBlocked).toBe(true);
    expect((await since(from)).map((event) => event.type)).toEqual([
      "dependency.created",
      "task.updated",
    ]);
  });

  test("a dependency write with an Idempotency-Key replays its first answer without writing again", async () => {
    const { id } = await project();
    const blocker = await task(id, "Blocker");
    const blocked = await task(id, "Blocked");
    const headers = { "idempotency-key": "link-once" };
    const first = await link(workspace, alice, blocked.id, blocker.id, headers);
    expect(first.status).toBe(201);
    const from = await lastSeq(workspace);
    const again = await link(workspace, alice, blocked.id, blocker.id, headers);
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.body).toEqual(first.body);
    expect(await since(from)).toEqual([]);
  });
});
