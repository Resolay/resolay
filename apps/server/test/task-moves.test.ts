import { Label, Status, type StatusType, TimelineItem } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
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
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function addStatus(
  workspace: Workspace,
  key: string,
  name: string,
  type: StatusType,
): Promise<Status> {
  const sent = await send(
    workspace.app,
    "POST",
    `/api/v1/projects/${key}/statuses`,
    { as: workspace.admin, body: { name, type, color: "#f2994a" } },
  );
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  return Status.parse(sent.body);
}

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

async function twoProjects() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  return { workspace, alice, eng, ops };
}

describe("moving a task to another project", () => {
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
    const { workspace, alice, eng, ops } = await twoProjects();
    const inbox = await addStatus(workspace, "OPS", "Inbox", "triage");
    await addStatus(workspace, "OPS", "Screening", "triage");
    const started = await statusIdOf(workspace, "ENG", "started");
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Moves",
      statusId: started,
    });
    const { task: moved } = written(
      await patchTask(workspace, workspace.admin, task.id, {
        projectId: ops.id,
      }),
    );
    expect(moved.statusId).toBe(inbox.id);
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
    const { workspace, alice, eng, ops } = await twoProjects();
    await addStatus(workspace, "OPS", "Inbox", "triage");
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
    expect(moved.childCounts.backlog).toBe(1);
    expect(
      (await readTask(workspace, alice.credentials, child.id)).parentId,
    ).toBe(task.id);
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
        statusType: "completed",
      },
    ]);
  });

  test("the mover must be a member of the target project, or a workspace admin", async () => {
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
