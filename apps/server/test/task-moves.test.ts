import {
  Label,
  type Task,
  type TaskChange,
  TimelineItem,
} from "@resolay/schema";
import { describe, expect, test, vi } from "vitest";
import * as taskWrites from "../src/domain/tasks.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
  changeVisibility,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  addStatus,
  eventsAfter,
  eventsOfType,
  lastSeq,
  link,
  listTasks,
  newTask,
  noChildren,
  patchTask,
  person,
  readTask,
  refused,
  statusIdOf,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function addLabel(
  workspace: Workspace,
  name: string,
  projectId: string | null,
): Promise<Label> {
  const sent = await send(workspace.app, "POST", "/api/v1/labels", {
    as: workspace.admin,
    body: { name, color: "#eb5757", projectId },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Label.parse(sent.body);
}

async function timelineOf(
  workspace: Workspace,
  as: Credentials,
  ref: string,
): Promise<TimelineItem[]> {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/tasks/${ref}/timeline`,
    { as },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((item) =>
    TimelineItem.parse(item),
  );
}

async function moveEntries(
  workspace: Workspace,
  as: Credentials,
  ref: string,
): Promise<TaskChange[]> {
  return (await timelineOf(workspace, as, ref)).flatMap((item) =>
    item.kind === "change" && item.change.changes.projectId
      ? [item.change]
      : [],
  );
}

const byId = (a: Task, b: Task) => (a.id < b.id ? -1 : 1);

async function twoProjects(target: "public" | "private" = "private") {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  await joinAsOwner(workspace, "ENG");
  if (target === "public") {
    expect(
      (await changeVisibility(workspace, alice.credentials, "OPS", target))
        .status,
    ).toBe(200);
  } else await joinAsOwner(workspace, "OPS");
  return { workspace, alice, eng, ops };
}

describe("moving a task to another project", () => {
  test("an unsupported child change rolls back the move", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const child = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Child",
      parentId: parent.id,
      priority: 4,
    });
    const from = await lastSeq(workspace);
    const apply = taskWrites.applyTaskPatch;
    using patch = vi
      .spyOn(taskWrites, "applyTaskPatch")
      .mockImplementation((target, fields, ...context) =>
        apply(
          target,
          target.kind === "update" && target.task.id === child.id
            ? { ...fields, priority: 0 }
            : fields,
          ...context,
        ),
      );
    using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const moved = await patchTask(workspace, alice.credentials, parent.id, {
      projectId: ops.id,
    });
    expect(moved.status).toBe(500);
    expect(patch).toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("Unsupported sub-task move field: priority"),
    );
    expect(
      await readTask(workspace, alice.credentials, parent.id),
    ).toMatchObject({
      projectId: eng.id,
      version: parent.version,
    });
    expect(
      await readTask(workspace, alice.credentials, child.id),
    ).toMatchObject({
      projectId: eng.id,
      priority: 4,
      version: child.version,
    });
    expect(await lastSeq(workspace)).toBe(from);
  });

  test("the task gets the target's next number and identifier, and its old identifier resolves to it", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    await newTask(workspace, alice.credentials, {
      projectId: ops.id,
      title: "Already there",
    });
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
    });
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        projectId: ops.id,
      }),
    );
    expect(moved).toMatchObject({
      id: task.id,
      identifier: "OPS-2",
      projectId: ops.id,
      number: 2,
      version: 2,
    });
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toEqual(
      moved,
    );
  });

  test("the move is one history entry with the old and new project and identifier and every field it changed, and one task.updated in the target", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const bob = await person(workspace, "bob");
    await setMember(workspace, "ENG", bob.id);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      assigneeId: alice.id,
      delegateId: bob.id,
    });
    const from = await lastSeq(workspace);
    const { change } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    const opsBacklog = await statusIdOf(workspace, "OPS", "backlog");
    expect(change?.change).toMatchObject({
      relay: true,
      changes: {
        projectId: { from: eng.id, to: ops.id },
        identifier: { from: "ENG-1", to: "OPS-1" },
        statusId: { from: task.statusId, to: opsBacklog },
        delegateId: { from: bob.id, to: null },
      },
    });
    expect(Object.keys(change?.change.changes ?? {}).sort()).toEqual(
      ["delegateId", "identifier", "projectId", "statusId"].sort(),
    );
    const history = await timelineOf(workspace, alice.credentials, "OPS-1");
    expect(history.filter((item) => item.kind === "change")).toHaveLength(2);
    const events = await eventsAfter(workspace, from, "task.*");
    expect(
      events.map((event) => [event.type, event.projectId, event.taskId]),
    ).toEqual([
      ["task.updated", ops.id, task.id],
      ["task.delegated", ops.id, task.id],
    ]);
    const [updated] = eventsOfType(events, "task.updated");
    expect(updated?.data.previous).toMatchObject({
      projectId: eng.id,
      identifier: "ENG-1",
    });
  });

  test("the status becomes the target's status of the same name, else its first of the same type, else its first of the nearest type", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const review = await addStatus(workspace, "ENG", "Review", "started");
    const opsReview = await addStatus(workspace, "OPS", "Review", "unstarted");
    const qa = await addStatus(workspace, "ENG", "QA", "started");
    const inbox = await addStatus(workspace, "ENG", "Inbox", "triage");
    const cases = [
      [review.id, opsReview.id],
      [qa.id, await statusIdOf(workspace, "OPS", "started")],
      [inbox.id, await statusIdOf(workspace, "OPS", "backlog")],
    ] as const;
    for (const [source, expected] of cases) {
      const task = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Moves",
        statusId: source,
      });
      const { task: moved } = written(
        await patchTask(workspace, alice.credentials, task.id, {
          projectId: ops.id,
        }),
      );
      expect(moved.statusId).toBe(expected);
    }
  });

  test("a closed task stays closed after a move, even when the target's status of the same name is open", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const shipped = await addStatus(workspace, "ENG", "Shipped", "completed");
    await addStatus(workspace, "OPS", "Shipped", "started");
    const dropped = await addStatus(workspace, "ENG", "Dropped", "canceled");
    await addStatus(workspace, "OPS", "Dropped", "backlog");
    const cases = [
      [shipped.id, await statusIdOf(workspace, "OPS", "completed")],
      [dropped.id, await statusIdOf(workspace, "OPS", "canceled")],
    ] as const;
    for (const [source, expected] of cases) {
      const task = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Closed",
        statusId: source,
      });
      const { task: moved } = written(
        await patchTask(workspace, alice.credentials, task.id, {
          projectId: ops.id,
        }),
      );
      expect(moved).toMatchObject({
        statusId: expected,
        completedAt: task.completedAt,
        canceledAt: task.canceledAt,
      });
    }
  });

  test("a status named in the request must be the target's", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
    });
    refused(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
        statusId: await statusIdOf(workspace, "ENG", "started"),
      }),
      "status-not-in-project",
    );
    const started = await statusIdOf(workspace, "OPS", "started");
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
        statusId: started,
      }),
    );
    expect(moved.statusId).toBe(started);
  });

  test("project labels of the old project are dropped and workspace labels stay", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const local = await addLabel(workspace, "frontend", eng.id);
    const wide = await addLabel(workspace, "bug", null);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      labelIds: [local.id, wide.id],
    });
    const { task: moved, change } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    expect(moved.labelIds).toEqual([wide.id]);
    expect(change?.change.changes.labelIds).toEqual({
      from: [local.id, wide.id].sort(),
      to: [wide.id],
    });
    refused(
      await patchTask(workspace, alice.credentials, moved.id, {
        projectId: eng.id,
        labelIds: [local.id, (await addLabel(workspace, "ops", ops.id)).id],
      }),
      "label-not-in-project",
    );
  });

  test("an open task moved in by someone outside the target project lands in the target's triage status", async () => {
    const { workspace, alice, eng, ops } = await twoProjects("public");
    const inbox = await addStatus(
      workspace,
      "OPS",
      "Inbox",
      "triage",
      alice.credentials,
    );
    await addStatus(workspace, "OPS", "Screening", "triage", alice.credentials);
    const started = await statusIdOf(workspace, "ENG", "started");
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      statusId: started,
    });
    const openChild = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Open sub-task",
      parentId: task.id,
    });
    const closedChild = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Closed sub-task",
      parentId: task.id,
      statusId: await statusIdOf(workspace, "ENG", "completed"),
    });
    const { task: moved } = written(
      await patchTask(workspace, workspace.admin, task.id, {
        projectId: ops.id,
      }),
    );
    expect(moved).toMatchObject({
      statusId: inbox.id,
      childCounts: { ...noChildren, triage: 1, completed: 1 },
    });
    expect(
      (await readTask(workspace, alice.credentials, openChild.id)).statusId,
    ).toBe(inbox.id);
    expect(
      (await readTask(workspace, alice.credentials, closedChild.id)).statusId,
    ).toBe(await statusIdOf(workspace, "OPS", "completed"));
    const named = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Names its status",
      statusId: started,
    });
    const opsStarted = await statusIdOf(workspace, "OPS", "started");
    const { task: placed } = written(
      await patchTask(workspace, workspace.admin, named.id, {
        projectId: ops.id,
        statusId: opsStarted,
      }),
    );
    expect(placed.statusId).toBe(opsStarted);
  });

  test("a closed task moved in by someone outside the target project stays closed", async () => {
    const { workspace, alice, eng, ops } = await twoProjects("public");
    await addStatus(workspace, "OPS", "Inbox", "triage", alice.credentials);
    for (const type of ["completed", "canceled"] as const) {
      const task = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Closed",
        statusId: await statusIdOf(workspace, "ENG", type),
      });
      const { task: moved } = written(
        await patchTask(workspace, workspace.admin, task.id, {
          projectId: ops.id,
        }),
      );
      expect(moved.statusId).toBe(await statusIdOf(workspace, "OPS", type));
    }
  });

  test("a member's move ignores the target's triage status", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const dana = await addUser(workspace, "dana", "admin", "dana@example.test");
    await setMember(workspace, "ENG", dana.id);
    await setMember(workspace, "OPS", dana.id);
    await addStatus(workspace, "OPS", "Inbox", "triage");
    const opsStarted = await statusIdOf(workspace, "OPS", "started");
    for (const mover of [alice.credentials, dana.credentials]) {
      const task = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Moves",
        statusId: await statusIdOf(workspace, "ENG", "started"),
      });
      const { task: moved } = written(
        await patchTask(workspace, mover, task.id, { projectId: ops.id }),
      );
      expect(moved.statusId).toBe(opsStarted);
    }
  });

  test("a move with labelIds takes labels of the target project and the workspace, and refuses labels of the old project", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const old = await addLabel(workspace, "frontend", eng.id);
    const target = await addLabel(workspace, "oncall", ops.id);
    const wide = await addLabel(workspace, "bug", null);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      labelIds: [old.id],
    });
    const refusal = refused(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
        labelIds: [old.id, target.id, wide.id],
      }),
      "label-not-in-project",
    );
    expect(refusal.labelIds).toEqual([old.id]);
    expect(await readTask(workspace, alice.credentials, task.id)).toEqual(task);
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
        labelIds: [target.id, wide.id],
      }),
    );
    expect(moved).toMatchObject({
      projectId: ops.id,
      labelIds: [target.id, wide.id].sort(),
    });
  });

  test("an assignee or delegate who is not an active member of the target is cleared, and one named in the request must be a member", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const bob = await person(workspace, "bob");
    const coder = await addAgent(workspace, "coder");
    await setMember(workspace, "ENG", bob.id);
    await setMember(workspace, "ENG", coder.id);
    await setMember(workspace, "OPS", coder.id);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      assigneeId: bob.id,
      delegateId: coder.id,
    });
    refused(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
        assigneeId: bob.id,
      }),
      "actor-not-member",
    );
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    expect(moved).toMatchObject({
      assigneeId: null,
      delegateId: coder.id,
      holderId: coder.id,
    });
  });

  test("the parent, the children, and the dependencies stay linked across projects", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      parentId: parent.id,
    });
    const child = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Child",
      parentId: task.id,
    });
    const web = await createProject(workspace, alice.credentials, "WEB");
    await newTask(workspace, alice.credentials, {
      projectId: web.id,
      title: "Child elsewhere",
      parentId: task.id,
    });
    const blocker = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Blocker",
    });
    expect(
      (await link(workspace, alice.credentials, task.id, blocker.id)).status,
    ).toBe(201);
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    expect(moved).toMatchObject({ parentId: parent.id, isBlocked: true });
    expect(moved.childCounts.backlog).toBe(2);
    expect(
      await readTask(workspace, alice.credentials, child.id),
    ).toMatchObject({ parentId: task.id, projectId: eng.id });
  });

  test("moving a parent moves its sub-tasks when all of them are in the parent's project", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const bob = await person(workspace, "bob");
    const coder = await addAgent(workspace, "coder");
    await setMember(workspace, "ENG", bob.id);
    await setMember(workspace, "ENG", coder.id);
    await setMember(workspace, "OPS", coder.id);
    const local = await addLabel(workspace, "frontend", eng.id);
    const wide = await addLabel(workspace, "bug", null);
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const first = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "First",
      parentId: parent.id,
      assigneeId: bob.id,
      delegateId: coder.id,
      labelIds: [local.id, wide.id],
    });
    const second = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Second",
      parentId: parent.id,
    });
    const grandchild = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Grandchild",
      parentId: first.id,
    });
    await workspace.pool.query(
      "UPDATE task SET holder_since = '2020-01-01T00:00:00Z' WHERE id = $1",
      [first.id],
    );
    const held = await readTask(workspace, alice.credentials, first.id);
    const from = await lastSeq(workspace);
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, parent.identifier, {
        projectId: ops.id,
      }),
    );
    expect(moved).toMatchObject({
      id: parent.id,
      identifier: "OPS-1",
      childCounts: { ...noChildren, backlog: 2 },
    });
    const order = [parent, ...[first, second].sort(byId), grandchild];
    for (const [index, task] of order.entries()) {
      const identifier = `OPS-${index + 1}`;
      const read = await readTask(workspace, alice.credentials, identifier);
      expect(read).toMatchObject({
        id: task.id,
        projectId: ops.id,
        parentId: task.parentId,
        version: task.version + 1,
        statusSince: read.updatedAt,
      });
      expect(
        await readTask(workspace, alice.credentials, task.identifier),
      ).toEqual(read);
      expect(
        await moveEntries(workspace, alice.credentials, task.id),
      ).toMatchObject([
        {
          actorId: alice.id,
          createdAt: read.updatedAt,
          changes: {
            projectId: { from: eng.id, to: ops.id },
            identifier: { from: task.identifier, to: identifier },
          },
        },
      ]);
    }
    expect(
      await readTask(workspace, alice.credentials, first.id),
    ).toMatchObject({
      labelIds: [wide.id],
      assigneeId: null,
      delegateId: coder.id,
      holderId: coder.id,
      holderSince: held.holderSince,
    });
    const { rows: aliases } = await workspace.pool.query(
      `SELECT task_id, project_id, number FROM task_alias
       WHERE project_id = ANY($1::uuid[]) ORDER BY project_id = $2, number`,
      [[eng.id, ops.id], ops.id],
    );
    expect(aliases).toEqual([
      ...[parent, first, second, grandchild].map((task) => ({
        task_id: task.id,
        project_id: eng.id,
        number: task.number,
      })),
      ...order.map((task, index) => ({
        task_id: task.id,
        project_id: ops.id,
        number: index + 1,
      })),
    ]);
    const { rows: storedEvents } = await workspace.pool.query(
      "SELECT task_id, type, notifications FROM event WHERE seq > $1 ORDER BY seq",
      [from],
    );
    expect(storedEvents).toEqual(
      order.flatMap((task) => [
        { task_id: task.id, type: "task.updated", notifications: [] },
        ...(task.id === first.id
          ? [
              {
                task_id: task.id,
                type: "task.assigned",
                notifications: [
                  { userId: bob.id, type: "taskUnassignedFromYou" },
                ],
              },
            ]
          : []),
      ]),
    );
    const updated = eventsOfType(
      await eventsAfter(workspace, from, "task.*"),
      "task.updated",
    );
    expect(
      updated.map((event) => [
        event.taskId,
        event.projectId,
        event.actor.id,
        event.data.previous.projectId,
      ]),
    ).toEqual(order.map((task) => [task.id, ops.id, alice.id, eng.id]));
  });

  test("no sub-task moves when any non-archived sub-task is in another project", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const web = await createProject(workspace, alice.credentials, "WEB");
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const stays = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Stays",
      parentId: parent.id,
    });
    const below = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Below",
      parentId: stays.id,
    });
    await newTask(workspace, alice.credentials, {
      projectId: web.id,
      title: "Elsewhere",
      parentId: parent.id,
    });
    const unmoved = [
      await readTask(workspace, alice.credentials, stays.id),
      await readTask(workspace, alice.credentials, below.id),
    ];
    const from = await lastSeq(workspace);
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, parent.id, {
        projectId: ops.id,
      }),
    );
    expect(moved.identifier).toBe("OPS-1");
    for (const task of unmoved) {
      expect(await readTask(workspace, alice.credentials, task.id)).toEqual(
        task,
      );
    }
    expect(
      (await eventsAfter(workspace, from, "task.*")).map(
        (event) => event.taskId,
      ),
    ).toEqual([parent.id]);
  });

  test.each(["unstarted", "completed"] as const)(
    "move events count children after a parent enters a %s status",
    async (type) => {
      const { workspace, alice, eng, ops } = await twoProjects();
      const bob = await person(workspace, "bob");
      await setMember(workspace, "ENG", bob.id);
      const ready = await addStatus(workspace, "ENG", "Ready", "started");
      await addStatus(workspace, "OPS", "Ready", type);
      const shipped = await addStatus(workspace, "ENG", "Shipped", "completed");
      await addStatus(workspace, "OPS", "Shipped", "canceled");
      const root = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Root",
      });
      const parent = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        parentId: root.id,
        title: "Parent",
        statusId: ready.id,
        assigneeId: bob.id,
      });
      await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        parentId: parent.id,
        title: "First child",
        statusId: shipped.id,
      });
      await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        parentId: parent.id,
        title: "Second child",
        statusId: await statusIdOf(workspace, "ENG", "completed"),
      });
      const from = await lastSeq(workspace);
      const { task: moved } = written(
        await patchTask(workspace, alice.credentials, root.id, {
          projectId: ops.id,
        }),
      );
      const rootCounts = { ...noChildren, [type]: 1 };
      const parentCounts = { ...noChildren, completed: 1, canceled: 1 };
      expect(moved.childCounts).toEqual(rootCounts);
      expect(
        (await readTask(workspace, alice.credentials, parent.id)).childCounts,
      ).toEqual(parentCounts);
      const events = await eventsAfter(workspace, from, "task.*");
      const updates = eventsOfType(events, "task.updated");
      expect(
        updates
          .slice(0, 2)
          .map(({ data }) => [data.object.id, data.object.childCounts]),
      ).toEqual([
        [root.id, rootCounts],
        [parent.id, parentCounts],
      ]);
      expect(
        eventsOfType(events, "task.assigned").map(
          ({ data }) => data.object.childCounts,
        ),
      ).toEqual([parentCounts]);
    },
  );

  test("archived sub-tasks neither hold back nor join a parent's move", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const web = await createProject(workspace, alice.credentials, "WEB");
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const joins = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Joins",
      parentId: parent.id,
    });
    const archived = [
      await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Archived here",
        parentId: parent.id,
      }),
      await newTask(workspace, alice.credentials, {
        projectId: web.id,
        title: "Archived elsewhere",
        parentId: parent.id,
      }),
    ];
    const left: Task[] = [];
    for (const task of archived) {
      expect(
        (await taskAction(workspace, alice.credentials, task.id, "archive"))
          .status,
      ).toBe(200);
      left.push(await readTask(workspace, alice.credentials, task.id));
    }
    written(
      await patchTask(workspace, alice.credentials, parent.id, {
        projectId: ops.id,
      }),
    );
    expect(
      await readTask(workspace, alice.credentials, joins.id),
    ).toMatchObject({ projectId: ops.id, identifier: "OPS-2" });
    for (const task of left) {
      expect(await readTask(workspace, alice.credentials, task.id)).toEqual(
        task,
      );
    }
  });

  test("a move that resolves the task through the same-named status unblocks its dependents", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const ready = await addStatus(workspace, "ENG", "Ready", "started");
    await addStatus(workspace, "OPS", "Ready", "completed");
    const blocker = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Blocker",
      statusId: ready.id,
    });
    const waiting = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Waiting",
    });
    await link(workspace, alice.credentials, waiting.id, blocker.id);
    const from = await lastSeq(workspace);
    const { task: moved } = written(
      await patchTask(workspace, alice.credentials, blocker.id, {
        projectId: ops.id,
      }),
    );
    expect(moved.completedAt).not.toBeNull();
    const [unblocked, ...more] = eventsOfType(
      await eventsAfter(workspace, from, "task.*"),
      "task.unblocked",
    );
    expect(more).toEqual([]);
    expect(unblocked?.taskId).toBe(waiting.id);
    expect(unblocked?.data.blockers).toEqual([
      {
        id: blocker.id,
        identifier: "OPS-1",
        projectId: ops.id,
        outcomeId: null,
        statusType: "completed",
      },
    ]);
  });

  test("a sub-task that resolves during a move unblocks its sibling before the sibling moves", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const ready = await addStatus(workspace, "ENG", "Ready", "started");
    await addStatus(workspace, "OPS", "Ready", "completed");
    const parent = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Parent",
    });
    const first = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "First",
      parentId: parent.id,
    });
    const second = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Second",
      parentId: parent.id,
    });
    const [blocker, waiting] =
      byId(first, second) < 0 ? [first, second] : [second, first];
    written(
      await patchTask(workspace, alice.credentials, blocker.id, {
        statusId: ready.id,
      }),
    );
    expect(
      (await link(workspace, alice.credentials, waiting.id, blocker.id)).status,
    ).toBe(201);
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, parent.id, {
        projectId: ops.id,
      }),
    );
    const events = await eventsAfter(workspace, from, "task.*");
    expect(
      events.map(({ type, taskId, projectId }) => [type, taskId, projectId]),
    ).toEqual([
      ["task.updated", parent.id, ops.id],
      ["task.updated", blocker.id, ops.id],
      ["task.unblocked", waiting.id, eng.id],
      ["task.updated", waiting.id, ops.id],
    ]);
    expect(
      await readTask(workspace, alice.credentials, waiting.id),
    ).toMatchObject({ identifier: "OPS-3", isBlocked: false });
  });

  test("the mover must be a member of the private target team", async () => {
    const { workspace, alice, eng } = await twoProjects();
    const secret = await createProject(workspace, workspace.admin, "SEC");
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
    });
    refused(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: secret.id,
      }),
      "not-found",
    );
    expect(
      (await readTask(workspace, alice.credentials, task.id)).projectId,
    ).toBe(eng.id);
    const { task: moved } = written(
      await patchTask(workspace, workspace.admin, task.id, {
        projectId: secret.id,
      }),
    );
    expect(moved.identifier).toBe("SEC-1");
  });

  test("a previous identifier finds the moved task in search", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const bob = await person(workspace, "bob");
    await setMember(workspace, "ENG", bob.id);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
    });
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    const stays = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Stays",
    });
    const found = async (as: Credentials, q: string) =>
      (await listTasks(workspace, as, `q=${q}`)).data.map((row) => row.id);
    expect(await found(alice.credentials, "ENG-1")).toEqual([task.id]);
    expect(await found(alice.credentials, "OPS-1")).toEqual([task.id]);
    expect(await found(alice.credentials, "ENG-2")).toEqual([stays.id]);
    expect(await found(bob.credentials, "ENG-1")).toEqual([]);
  });

  test("members of the old project who are not in the new one lose the task and its later events", async () => {
    const { workspace, alice, eng, ops } = await twoProjects();
    const bob = await person(workspace, "bob");
    await setMember(workspace, "ENG", bob.id);
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
    });
    written(
      await patchTask(workspace, alice.credentials, task.id, {
        projectId: ops.id,
      }),
    );
    const from = await lastSeq(workspace);
    written(
      await patchTask(workspace, alice.credentials, "OPS-1", {
        title: "Renamed after the move",
      }),
    );
    refused(
      await send(workspace.app, "GET", "/api/v1/tasks/ENG-1", {
        as: bob.credentials,
      }),
      "not-found",
    );
    const seen = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${from}`,
      { as: bob.credentials },
    );
    expect((seen.body as { data: unknown[] }).data).toEqual([]);
  });
});
