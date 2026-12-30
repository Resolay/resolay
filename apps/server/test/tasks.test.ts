import { randomUUID } from "node:crypto";
import { Label, LabelGroup, Status, Task } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsOf,
  eventsOfType,
  inEvents,
  listTasks,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  relayFromEvents,
  relayOf,
  replayRelay,
  statusIdOf,
  storedRows,
  taskAction,
  written,
} from "./task-fixtures.ts";

async function teamWorkspace() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const coder = await addAgent(workspace, "coder");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await joinAsOwner(workspace, "ENG");
  await setMember(workspace, "ENG", bob.id);
  await setMember(workspace, "ENG", coder.id);
  return { workspace, alice, bob, coder, eng };
}

function human(id: string, handle: string) {
  return { id, kind: "human", handle, displayName: handle };
}

function agent(id: string, handle: string) {
  return { id, kind: "agent", handle, displayName: handle };
}

const minute = (n: number) => new Date(Date.UTC(2020, 0, 1, 0, n));

function identifiers(tasks: readonly Task[]): string[] {
  return tasks.map((task) => task.identifier);
}

async function listed(
  workspace: Workspace,
  as: Credentials,
  query: string,
): Promise<string[]> {
  return identifiers((await listTasks(workspace, as, query)).data).sort();
}

async function createLabel(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string; groupId?: string },
): Promise<Label> {
  const sent = await send(workspace.app, "POST", "/api/v1/labels", {
    as,
    body: { color: "#eb5757", ...body },
  });
  expect(sent.status).toBe(201);
  return Label.parse(sent.body);
}

async function createGroup(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string },
): Promise<LabelGroup> {
  const sent = await send(workspace.app, "POST", "/api/v1/label-groups", {
    as,
    body,
  });
  expect(sent.status).toBe(201);
  return LabelGroup.parse(sent.body);
}

async function deactivate(workspace: Workspace, id: string): Promise<void> {
  const sent = await send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
    as: workspace.admin,
    body: { deactivated: true },
  });
  expect(sent.status).toBe(200);
}

async function removeMember(
  workspace: Workspace,
  key: string,
  id: string,
): Promise<void> {
  const sent = await send(
    workspace.app,
    "DELETE",
    `/api/v1/projects/${key}/members/${id}`,
    { as: workspace.admin },
  );
  expect(sent.status).toBe(204);
}

describe("creating and reading tasks", () => {
  test("a new task takes its project's next number and reads back by UUID or identifier with its version as the ETag", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const ops = await createProject(workspace, alice.credentials, "OPS");
    const backlog = await statusIdOf(workspace, "ENG", "backlog");
    const sent = await postTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Add CSV export",
      description: "See the spec.",
      priority: 2,
      dueOn: "2026-12-31",
    });
    const first = written(sent, 201);
    expect(sent.headers.get("etag")).toBe('"1"');
    expect(first.task).toMatchObject({
      identifier: "ENG-1",
      number: 1,
      projectId: eng.id,
      title: "Add CSV export",
      description: "See the spec.",
      statusId: backlog,
      priority: 2,
      dueOn: "2026-12-31",
      assigneeId: null,
      delegateId: null,
      holderId: null,
      labelIds: [],
      creatorId: alice.id,
      version: 1,
      completedAt: null,
      canceledAt: null,
      archivedAt: null,
    });
    expect(first.task.updatedAt).toBe(first.task.createdAt);

    const second = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Add TSV export",
    });
    const elsewhere = await newTask(workspace, alice.credentials, {
      projectId: ops.id,
      title: "Rotate keys",
    });
    expect([second.identifier, elsewhere.identifier]).toEqual([
      "ENG-2",
      "OPS-1",
    ]);

    for (const ref of [first.task.id, "ENG-1"]) {
      const read = await send(workspace.app, "GET", `/api/v1/tasks/${ref}`, {
        as: alice.credentials,
      });
      expect(read.status).toBe(200);
      expect(read.headers.get("etag")).toBe('"1"');
      expect(Task.parse(read.body)).toEqual(first.task);
    }
  });

  test("a create's change lists each field it set, each with a null from", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const backlog = await statusIdOf(workspace, "ENG", "backlog");
    const created = written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Add CSV export",
        priority: 3,
        assigneeId: alice.id,
      }),
      201,
    );
    expect(created.change).toEqual({
      kind: "change",
      change: {
        id: expect.any(String),
        taskId: created.task.id,
        actorId: alice.id,
        createdAt: created.task.createdAt,
        relay: true,
        changes: {
          title: { from: null, to: "Add CSV export" },
          statusId: { from: null, to: backlog },
          priority: { from: null, to: 3 },
          assigneeId: { from: null, to: alice.id },
        },
      },
      handoff: null,
    });
  });

  test("a new task without a status gets the project's first triage status by position, or else its first backlog status", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const backlog = await statusIdOf(workspace, "ENG", "backlog");
    const untriaged = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Before triage",
    });
    expect(untriaged.statusId).toBe(backlog);

    const addTriage = async (name: string, position?: number) => {
      const sent = await send(
        workspace.app,
        "POST",
        "/api/v1/projects/ENG/statuses",
        {
          as: alice.credentials,
          body: {
            name,
            type: "triage",
            color: "#bec2c8",
            ...(position === undefined ? {} : { position }),
          },
        },
      );
      expect(sent.status).toBe(201);
      return Status.parse(sent.body);
    };
    await addTriage("Inbox");
    const intake = await addTriage("Intake", 0);
    const triaged = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "After triage",
    });
    expect(triaged.statusId).toBe(intake.id);
  });

  test("a malformed ref is a 400 and an unknown task is a 404 on every task route", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Add CSV export",
    });
    const routes = (ref: string) =>
      [
        ["GET", `/api/v1/tasks/${ref}`, undefined],
        ["PATCH", `/api/v1/tasks/${ref}`, { title: "Renamed" }],
        ["POST", `/api/v1/tasks/${ref}/archive`, undefined],
        ["POST", `/api/v1/tasks/${ref}/restore`, undefined],
      ] as const;
    for (const [refs, expected] of [
      [["eng-1", "ENG-0", "ENG1", "E-1", "42"], 400],
      [["ENG-99", "OPS-1", randomUUID()], 404],
    ] as const) {
      for (const ref of refs) {
        for (const [method, path, body] of routes(ref)) {
          const sent = await send(workspace.app, method, path, {
            as: alice.credentials,
            body,
          });
          expect([method, path, sent.status]).toEqual([method, path, expected]);
        }
      }
    }
    expect(
      (await readTask(workspace, alice.credentials, "ENG-1")).version,
    ).toBe(1);
  });

  test("a create without a project or title, with an unknown field, or with a blank handoff note is a 400", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    for (const body of [
      { title: "No project" },
      { projectId: eng.id },
      { projectId: eng.id, title: "   " },
      { projectId: eng.id, title: "Typo", holderId: alice.id },
      { projectId: eng.id, title: "Too urgent", priority: 5 },
      {
        projectId: eng.id,
        title: "Blank note",
        assigneeId: alice.id,
        handoffNote: "  ",
      },
    ]) {
      refused(await postTask(workspace, alice.credentials, body), "validation");
    }
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Valid",
    });
    expect(created.identifier).toBe("ENG-1");
  });

  test("a due date in year zero is a 400 that names the field", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Valid",
      dueOn: "0001-01-01",
    });
    for (const sent of [
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Too early",
        dueOn: "0000-01-01",
      }),
      await patchTask(workspace, alice.credentials, "ENG-1", {
        dueOn: "0000-12-31",
      }),
    ]) {
      expect(refused(sent, "validation").errors).toMatchObject([
        { pointer: "/dueOn" },
      ]);
    }
  });

  test("an updatedAfter in year zero is a 400 that names the parameter", async () => {
    const { workspace, alice } = await teamWorkspace();
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/tasks?updatedAfter=0000-01-01T00:00:00Z",
      { as: alice.credentials },
    );
    expect(refused(sent, "validation").errors).toMatchObject([
      { pointer: "/updatedAfter" },
    ]);
  });
});

describe("task numbers", () => {
  test("concurrent creates in one project get exactly the numbers 1 to n", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        newTask(workspace, alice.credentials, {
          projectId: eng.id,
          title: `Task ${i}`,
        }),
      ),
    );
    expect(created.map((task) => task.number).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });

  test("a create refused after its number was drawn leaves no gap in the project's numbers", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await createProject(workspace, alice.credentials, "OPS");
    const outsider = await person(workspace, "dave");
    const opsBacklog = await statusIdOf(
      workspace,
      "OPS",
      "backlog",
      alice.credentials,
    );
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "First",
    });
    const base = { projectId: eng.id, title: "Refused" };
    refused(
      await postTask(workspace, alice.credentials, {
        ...base,
        statusId: opsBacklog,
      }),
      "status-not-in-project",
    );
    refused(
      await postTask(workspace, alice.credentials, {
        ...base,
        handoffNote: "Nobody to hand to.",
      }),
      "handoff-without-change",
    );
    refused(
      await postTask(workspace, alice.credentials, {
        ...base,
        assigneeId: outsider.id,
      }),
      "actor-not-member",
    );
    const next = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Second",
    });
    expect(next.identifier).toBe("ENG-2");
  });
});

describe("updating tasks", () => {
  test("a write returns the task and its change, and the task reads back the same with the new version as the ETag", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Add CSV export",
    });
    const sent = await patchTask(workspace, alice.credentials, "ENG-1", {
      title: "Add CSV and TSV export",
      priority: 1,
      dueOn: "2027-01-15",
    });
    const result = written(sent);
    expect(sent.headers.get("etag")).toBe('"2"');
    expect(result.task).toMatchObject({
      id: created.id,
      title: "Add CSV and TSV export",
      priority: 1,
      dueOn: "2027-01-15",
      version: 2,
      createdAt: created.createdAt,
    });
    expect(result.change).toEqual({
      kind: "change",
      change: {
        id: expect.any(String),
        taskId: created.id,
        actorId: alice.id,
        createdAt: result.task.updatedAt,
        relay: false,
        changes: {
          title: { from: "Add CSV export", to: "Add CSV and TSV export" },
          priority: { from: 0, to: 1 },
          dueOn: { from: null, to: "2027-01-15" },
        },
      },
      handoff: null,
    });
    expect(await readTask(workspace, alice.credentials, created.id)).toEqual(
      result.task,
    );
  });

  test("a write that changes nothing is a no-op with no version bump, no event, and a null change", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const urgent = await createLabel(workspace, workspace.admin, {
      name: "urgent",
    });
    const bug = await createLabel(workspace, alice.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Add CSV export",
      priority: 2,
      assigneeId: alice.id,
      delegateId: coder.id,
      labelIds: [urgent.id, bug.id],
    });
    const before = await eventsOf(workspace, created.id);
    for (const body of [
      {},
      { title: "Add CSV export" },
      { assigneeId: alice.id, delegateId: coder.id, priority: 2 },
      { labelIds: [bug.id, urgent.id, bug.id] },
      { statusId: created.statusId, dueOn: null },
    ]) {
      const sent = await patchTask(workspace, alice.credentials, "ENG-1", body);
      const result = written(sent);
      expect(result).toEqual({ task: created, change: null });
      expect(sent.headers.get("etag")).toBe('"1"');
    }
    expect(await eventsOf(workspace, created.id)).toEqual(before);
    expect(await storedRows(workspace, "task_change", created.id)).toBe(1);
  });

  test("If-Match with a stale version is a 412 carrying the current version, while the current version or * passes", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "v1",
    });
    written(
      await patchTask(workspace, alice.credentials, "ENG-1", { title: "v2" }),
    );
    const stale = refused(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "lost" },
        { "If-Match": '"1"' },
      ),
      "precondition-failed",
    );
    expect(stale.version).toBe(2);
    expect((await readTask(workspace, alice.credentials, "ENG-1")).title).toBe(
      "v2",
    );
    const current = written(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "v3" },
        { "If-Match": '"2"' },
      ),
    );
    expect(current.task.version).toBe(3);
    const any = written(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "v4" },
        { "If-Match": "*" },
      ),
    );
    expect(any.task.version).toBe(4);
    refused(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "v5" },
        { "If-Match": "4" },
      ),
      "validation",
    );
  });

  test("naming the task's own project in a PATCH is not a move and changes nothing", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Stays",
    });
    const result = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        projectId: eng.id,
      }),
    );
    expect(result.change).toBeNull();
    expect(result.task).toMatchObject({
      identifier: "ENG-1",
      projectId: eng.id,
      version: 1,
    });
  });

  test("concurrent hand-offs without If-Match both commit, and the relay trail keeps both", async () => {
    const { workspace, alice, bob, coder, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Contested",
      assigneeId: alice.id,
    });
    const results = await Promise.all(
      [coder.id, bob.id].map(async (delegateId) =>
        written(
          await patchTask(workspace, alice.credentials, "ENG-1", {
            delegateId,
            handoffNote: `Over to ${delegateId}.`,
          }),
        ),
      ),
    );
    expect(results.map((result) => result.task.version).sort()).toEqual([2, 3]);
    const stored = await readTask(workspace, alice.credentials, created.id);
    const trail = relayFromEvents(await eventsOf(workspace, created.id));
    expect(trail).toHaveLength(3);
    expect(trail[2]?.changes.delegateId?.from).toBe(
      trail[1]?.changes.delegateId?.to,
    );
    expect(replayRelay(trail)).toEqual({
      assigneeId: stored.assigneeId,
      delegateId: stored.delegateId,
    });
  });
});

describe("task status", () => {
  test("entering a completed or canceled status stamps its time, and leaving it clears the time", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const [started, completed, canceled] = await Promise.all(
      (["started", "completed", "canceled"] as const).map((type) =>
        statusIdOf(workspace, "ENG", type),
      ),
    );
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Ship it",
    });
    expect(created).toMatchObject({ completedAt: null, canceledAt: null });
    const patch = async (body: Record<string, unknown>) =>
      written(await patchTask(workspace, alice.credentials, "ENG-1", body))
        .task;

    const done = await patch({ statusId: completed });
    expect(done).toMatchObject({
      completedAt: done.updatedAt,
      canceledAt: null,
    });
    const retitled = await patch({ title: "Shipped" });
    expect(retitled.completedAt).toBe(done.completedAt);
    const dropped = await patch({ statusId: canceled });
    expect(dropped).toMatchObject({
      completedAt: null,
      canceledAt: dropped.updatedAt,
    });
    const reopened = await patch({ statusId: started });
    expect(reopened).toMatchObject({ completedAt: null, canceledAt: null });

    const bornDone = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Already shipped",
      statusId: completed,
    });
    expect(bornDone).toMatchObject({
      completedAt: bornDone.createdAt,
      canceledAt: null,
    });
  });

  test("a status of another project, or an unknown status, is refused with status-not-in-project", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await createProject(workspace, alice.credentials, "OPS");
    const opsStarted = await statusIdOf(
      workspace,
      "OPS",
      "started",
      alice.credentials,
    );
    refused(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Wrong status",
        statusId: opsStarted,
      }),
      "status-not-in-project",
    );
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Right status",
    });
    for (const statusId of [opsStarted, randomUUID()]) {
      refused(
        await patchTask(workspace, alice.credentials, "ENG-1", { statusId }),
        "status-not-in-project",
      );
    }
    expect(
      (await readTask(workspace, alice.credentials, "ENG-1")).version,
    ).toBe(1);
  });
});

describe("task labels", () => {
  test("labels come back sorted and deduplicated, and an empty list clears them", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const urgent = await createLabel(workspace, workspace.admin, {
      name: "urgent",
    });
    const bug = await createLabel(workspace, alice.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    const sorted = [urgent.id, bug.id].sort();
    const created = written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Labeled",
        labelIds: [urgent.id, bug.id, urgent.id],
      }),
      201,
    );
    expect(created.task.labelIds).toEqual(sorted);
    expect(created.change?.change.changes.labelIds).toEqual({
      from: null,
      to: sorted,
    });
    expect(
      (await readTask(workspace, alice.credentials, "ENG-1")).labelIds,
    ).toEqual(sorted);
    const cleared = written(
      await patchTask(workspace, alice.credentials, "ENG-1", { labelIds: [] }),
    );
    expect(cleared.task.labelIds).toEqual([]);
    expect(cleared.change?.change.changes.labelIds).toEqual({
      from: sorted,
      to: [],
    });
  });

  test("a label of another project, or an unknown label, is refused with label-not-in-project", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const ops = await createProject(workspace, alice.credentials, "OPS");
    const bug = await createLabel(workspace, alice.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    const infra = await createLabel(workspace, alice.credentials, {
      name: "infra",
      projectId: ops.id,
    });
    const elsewhere = refused(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Mislabeled",
        labelIds: [bug.id, infra.id],
      }),
      "label-not-in-project",
    );
    expect(elsewhere.labelIds).toEqual([infra.id]);
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Labeled later",
    });
    const unknown = randomUUID();
    const missing = refused(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        labelIds: [unknown],
      }),
      "label-not-in-project",
    );
    expect(missing.labelIds).toEqual([unknown]);
  });

  test("two labels of one group are refused with labels-share-group", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const type = await createGroup(workspace, alice.credentials, {
      name: "Type",
      projectId: eng.id,
    });
    const bug = await createLabel(workspace, alice.credentials, {
      name: "bug",
      projectId: eng.id,
      groupId: type.id,
    });
    const feature = await createLabel(workspace, alice.credentials, {
      name: "feature",
      projectId: eng.id,
      groupId: type.id,
    });
    const urgent = await createLabel(workspace, workspace.admin, {
      name: "urgent",
    });
    const crowded = refused(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Both kinds",
        labelIds: [feature.id, urgent.id, bug.id],
      }),
      "labels-share-group",
    );
    expect(crowded.labelIds).toEqual([bug.id, feature.id].sort());
    const one = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "One kind",
      labelIds: [bug.id, urgent.id],
    });
    expect(one.labelIds).toEqual([bug.id, urgent.id].sort());
  });
});

describe("hand-off rules", () => {
  test("a delegate equal to the assignee is stored as null", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const created = written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Self-delegated",
        assigneeId: alice.id,
        delegateId: alice.id,
      }),
      201,
    );
    expect(created.task).toMatchObject({
      assigneeId: alice.id,
      delegateId: null,
      holderId: alice.id,
    });
    expect(created.change?.change.changes).not.toHaveProperty("delegateId");
    written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        delegateId: coder.id,
      }),
    );
    const back = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        delegateId: alice.id,
      }),
    );
    expect(back.task).toMatchObject({
      assigneeId: alice.id,
      delegateId: null,
      holderId: alice.id,
    });
    expect(back.change?.change.changes).toEqual({
      delegateId: { from: coder.id, to: null },
    });
    const events = await eventsOf(workspace, created.task.id);
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "task.assigned",
      "task.updated",
      "task.delegated",
      "task.updated",
      "task.delegated",
    ]);
    expect(eventsOfType(events, "task.delegated")[1]?.data.delegate).toEqual({
      previous: agent(coder.id, "coder"),
      current: null,
    });
  });

  test("making the current delegate the assignee clears the delegate and emits task.assigned and task.delegated", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Promote the delegate",
      assigneeId: alice.id,
      delegateId: coder.id,
    });
    const before = await eventsOf(workspace, created.id);
    const promoted = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        assigneeId: coder.id,
      }),
    );
    expect(promoted.task).toMatchObject({
      assigneeId: coder.id,
      delegateId: null,
      holderId: coder.id,
    });
    expect(promoted.change?.change.changes).toEqual({
      assigneeId: { from: alice.id, to: coder.id },
      delegateId: { from: coder.id, to: null },
    });
    const events = (await eventsOf(workspace, created.id)).slice(before.length);
    expect(events.map((event) => event.type)).toEqual([
      "task.updated",
      "task.assigned",
      "task.delegated",
    ]);
    const [assigned] = eventsOfType(events, "task.assigned");
    const [delegated] = eventsOfType(events, "task.delegated");
    expect(assigned?.data).toMatchObject({
      assignee: {
        previous: human(alice.id, "alice"),
        current: agent(coder.id, "coder"),
      },
      delegate: null,
      change: promoted.change?.change,
    });
    expect(delegated?.data).toMatchObject({
      delegate: { previous: agent(coder.id, "coder"), current: null },
      assignee: agent(coder.id, "coder"),
      change: promoted.change?.change,
    });
  });

  test("a new assignee or delegate must be an active member of the task's project", async () => {
    const { workspace, alice, bob, eng } = await teamWorkspace();
    const outsider = await person(workspace, "dave");
    const departed = await person(workspace, "carol");
    await setMember(workspace, "ENG", departed.id);
    await deactivate(workspace, departed.id);
    const stray = await addAgent(workspace, "infra-agent");
    const owner = await addUser(workspace, "owner", "admin");
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Who can hold it",
    });
    for (const [body, actorIds] of [
      [{ assigneeId: outsider.id }, [outsider.id]],
      [{ delegateId: owner.id }, [owner.id]],
      [{ delegateId: departed.id }, [departed.id]],
      [{ assigneeId: stray.id }, [stray.id]],
      [
        { assigneeId: outsider.id, delegateId: departed.id },
        [outsider.id, departed.id],
      ],
      [{ assigneeId: bob.id, delegateId: stray.id }, [stray.id]],
    ] as const) {
      const problem = refused(
        await patchTask(workspace, alice.credentials, "ENG-1", body),
        "actor-not-member",
      );
      expect([...(problem.actorIds as string[])].sort()).toEqual(
        [...actorIds].sort(),
      );
    }
    const onCreate = refused(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Outsider owned",
        delegateId: outsider.id,
      }),
      "actor-not-member",
    );
    expect(onCreate.actorIds).toEqual([outsider.id]);
    expect(await readTask(workspace, alice.credentials, created.id)).toEqual(
      created,
    );
  });

  test("an unchanged assignee is not checked again after it left the project or was deactivated", async () => {
    const { workspace, alice, bob, coder, eng } = await teamWorkspace();
    const carol = await person(workspace, "carol");
    await setMember(workspace, "ENG", carol.id);
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Bob's",
      assigneeId: bob.id,
    });
    const carols = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Carol's",
      assigneeId: carol.id,
    });
    await removeMember(workspace, "ENG", bob.id);
    await deactivate(workspace, carol.id);

    const kept = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        assigneeId: bob.id,
        delegateId: coder.id,
        title: "Bob's, with help",
      }),
    );
    expect(kept.task).toMatchObject({
      assigneeId: bob.id,
      delegateId: coder.id,
      title: "Bob's, with help",
    });
    expect(kept.change?.change.changes).not.toHaveProperty("assigneeId");
    const same = written(
      await patchTask(workspace, alice.credentials, "ENG-2", {
        assigneeId: carol.id,
      }),
    );
    expect(same).toEqual({ task: carols, change: null });
  });

  test("a handoff note on a write that changes neither field is refused with the current assignee and delegate", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const delegated = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Delegated",
      assigneeId: alice.id,
      delegateId: coder.id,
    });
    const owned = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Owned",
      assigneeId: alice.id,
    });
    const handoffNote = "Over to you.";
    for (const [ref, body, holders] of [
      [
        "ENG-1",
        { title: "Renamed" },
        { assigneeId: alice.id, delegateId: coder.id },
      ],
      [
        "ENG-1",
        { delegateId: coder.id },
        { assigneeId: alice.id, delegateId: coder.id },
      ],
      [
        "ENG-1",
        { assigneeId: alice.id },
        { assigneeId: alice.id, delegateId: coder.id },
      ],
      ["ENG-1", {}, { assigneeId: alice.id, delegateId: coder.id }],
      [
        "ENG-2",
        { delegateId: alice.id },
        { assigneeId: alice.id, delegateId: null },
      ],
    ] as const) {
      const problem = refused(
        await patchTask(workspace, alice.credentials, ref, {
          ...body,
          handoffNote,
        }),
        "handoff-without-change",
      );
      expect(problem).toMatchObject(holders);
    }
    const onCreate = refused(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Nobody",
        handoffNote,
      }),
      "handoff-without-change",
    );
    expect(onCreate).toMatchObject({ assigneeId: null, delegateId: null });
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toEqual(
      delegated,
    );
    expect(await readTask(workspace, alice.credentials, "ENG-2")).toEqual(
      owned,
    );
    expect(await storedRows(workspace, "comment", delegated.id)).toBe(0);
  });

  test("a handoff note becomes the change's handoff comment, and its event lists the actors it mentions", async () => {
    const { workspace, alice, bob, coder, eng } = await teamWorkspace();
    const body =
      "Add CSV export. Ask @bob or @coder, not alice@example.test or @nobody.";
    const created = written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Add CSV export",
        assigneeId: alice.id,
        delegateId: coder.id,
        handoffNote: body,
      }),
      201,
    );
    const change = created.change?.change;
    const eventHandoff = {
      id: expect.any(String),
      taskId: created.task.id,
      authorId: alice.id,
      parentId: null,
      type: "handoff",
      changeId: change?.id,
      body,
      createdAt: change?.createdAt,
      editedAt: null,
      deletedAt: null,
      resolvedById: null,
      resolvedAt: null,
    };
    expect(created.change?.handoff).toEqual({
      ...eventHandoff,
      reactions: [],
    });
    const events = await eventsOf(workspace, created.task.id);
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "task.assigned",
      "task.delegated",
      "comment.created",
    ]);
    const [comment] = eventsOfType(events, "comment.created");
    expect(comment?.subject).toEqual({
      type: "comment",
      id: created.change?.handoff?.id,
    });
    expect(comment?.data.object).toEqual(eventHandoff);
    expect([...(comment?.data.mentions ?? [])].sort()).toEqual(
      [bob.id, coder.id].sort(),
    );
  });
});

describe("task events", () => {
  test("a hand-off emits task.updated, task.assigned, task.delegated, and comment.created in order, sharing one change", async () => {
    const { workspace, alice, bob, coder, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Pair on export",
      assigneeId: alice.id,
    });
    const before = await eventsOf(workspace, created.id);
    const result = written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        assigneeId: bob.id,
        delegateId: coder.id,
        handoffNote: "Pair on this.",
      }),
    );
    const events = (await eventsOf(workspace, created.id)).slice(before.length);
    expect(events.map((event) => event.type)).toEqual([
      "task.updated",
      "task.assigned",
      "task.delegated",
      "comment.created",
    ]);
    for (const event of events) {
      expect(event).toMatchObject({
        taskId: created.id,
        projectId: eng.id,
        actor: { id: alice.id, kind: "human" },
      });
    }
    const [updated] = eventsOfType(events, "task.updated");
    expect(updated?.subject).toEqual({ type: "task", id: created.id });
    expect(updated?.data).toEqual({
      object: inEvents(result.task),
      previous: { assigneeId: alice.id, delegateId: null, holderId: alice.id },
    });
    expect(result.change?.handoff?.reactions).toEqual([]);
    const eventHandoff = result.change?.handoff
      ? (({ reactions: _, ...rest }) => rest)(result.change.handoff)
      : null;
    const handOff = {
      object: inEvents(result.task),
      change: result.change?.change,
      handoff: eventHandoff,
    };
    expect(eventsOfType(events, "task.assigned")[0]?.data).toEqual({
      ...handOff,
      context: expect.any(Object),
      assignee: {
        previous: human(alice.id, "alice"),
        current: human(bob.id, "bob"),
      },
      delegate: agent(coder.id, "coder"),
    });
    expect(eventsOfType(events, "task.delegated")[0]?.data).toEqual({
      ...handOff,
      context: expect.any(Object),
      delegate: { previous: null, current: agent(coder.id, "coder") },
      assignee: human(bob.id, "bob"),
    });
    expect(eventsOfType(events, "comment.created")[0]?.data).toEqual({
      object: eventHandoff,
      mentions: [],
    });
  });

  test("a create with an assignee and a delegate emits task.created, then task.assigned and task.delegated with null previous values", async () => {
    const { workspace, alice, bob, coder, eng } = await teamWorkspace();
    const created = written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "Born delegated",
        assigneeId: bob.id,
        delegateId: coder.id,
      }),
      201,
    );
    const events = await eventsOf(workspace, created.task.id);
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "task.assigned",
      "task.delegated",
    ]);
    expect(eventsOfType(events, "task.created")[0]?.data).toEqual({
      object: inEvents(created.task),
      mentions: [],
    });
    expect(eventsOfType(events, "task.assigned")[0]?.data).toMatchObject({
      assignee: { previous: null, current: human(bob.id, "bob") },
      delegate: agent(coder.id, "coder"),
      change: created.change?.change,
      handoff: null,
    });
    expect(eventsOfType(events, "task.delegated")[0]?.data).toMatchObject({
      delegate: { previous: null, current: agent(coder.id, "coder") },
      assignee: human(bob.id, "bob"),
      change: created.change?.change,
      handoff: null,
    });
  });

  test("task.updated carries the old values of the changed fields only, never the version or updatedAt", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const backlog = await statusIdOf(workspace, "ENG", "backlog");
    const completed = await statusIdOf(workspace, "ENG", "completed");
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Old title",
    });
    written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        title: "New title",
        priority: 2,
      }),
    );
    written(
      await patchTask(workspace, alice.credentials, "ENG-1", {
        statusId: completed,
      }),
    );
    const updates = eventsOfType(
      await eventsOf(workspace, created.id),
      "task.updated",
    );
    expect(updates.map((event) => event.data.previous)).toEqual([
      { title: "Old title", priority: 0 },
      { statusId: backlog, completedAt: null },
    ]);
  });
});

describe("archive and restore", () => {
  test("archiving hides a task from the list, bumps its version, emits task.archived, and records the archive and the restore in history", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Old idea",
    });
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Current idea",
    });
    const sent = await taskAction(
      workspace,
      alice.credentials,
      "ENG-1",
      "archive",
    );
    expect(sent.status).toBe(200);
    expect(sent.headers.get("etag")).toBe('"2"');
    const archived = Task.parse(sent.body);
    expect(archived).toEqual({
      ...created,
      version: 2,
      archivedAt: archived.updatedAt,
      updatedAt: archived.updatedAt,
    });
    expect(archived.archivedAt).not.toBeNull();
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toEqual(
      archived,
    );
    expect(await listed(workspace, alice.credentials, "")).toEqual(["ENG-2"]);
    expect(await listed(workspace, alice.credentials, "archived=true")).toEqual(
      ["ENG-1"],
    );

    const restoredSent = await taskAction(
      workspace,
      alice.credentials,
      created.id,
      "restore",
    );
    expect(restoredSent.headers.get("etag")).toBe('"3"');
    const restored = Task.parse(restoredSent.body);
    expect(restored).toMatchObject({ archivedAt: null, version: 3 });
    expect(await listed(workspace, alice.credentials, "")).toEqual([
      "ENG-1",
      "ENG-2",
    ]);
    expect(await listed(workspace, alice.credentials, "archived=true")).toEqual(
      [],
    );

    const events = await eventsOf(workspace, created.id);
    expect(
      events.map((event) => [
        event.type,
        "object" in event.data ? event.data.object : null,
      ]),
    ).toEqual([
      ["task.created", inEvents(created)],
      ["task.archived", inEvents(archived)],
      ["task.restored", inEvents(restored)],
    ]);
    expect(await storedRows(workspace, "task_change", created.id)).toBe(3);
  });

  test("repeating an archive or a restore is a no-op without an event", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Toggle",
    });
    for (const [action, version] of [
      ["archive", 2],
      ["restore", 3],
    ] as const) {
      const first = await taskAction(
        workspace,
        alice.credentials,
        "ENG-1",
        action,
      );
      const events = await eventsOf(workspace, created.id);
      const again = await taskAction(
        workspace,
        alice.credentials,
        "ENG-1",
        action,
      );
      expect(again.status).toBe(200);
      expect(again.headers.get("etag")).toBe(`"${version}"`);
      expect(again.body).toEqual(first.body);
      expect(await eventsOf(workspace, created.id)).toEqual(events);
    }
  });
});

describe("visibility and scopes", () => {
  test("a task outside the caller's projects is a 404 on every task route", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const outsider = await person(workspace, "dave");
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Private",
    });
    for (const ref of [created.id, "ENG-1"]) {
      for (const [method, path, body] of [
        ["GET", `/api/v1/tasks/${ref}`, undefined],
        ["PATCH", `/api/v1/tasks/${ref}`, { title: "Seen" }],
        ["POST", `/api/v1/tasks/${ref}/archive`, undefined],
        ["POST", `/api/v1/tasks/${ref}/restore`, undefined],
      ] as const) {
        const sent = await send(workspace.app, method, path, {
          as: outsider.credentials,
          body,
        });
        expect([method, path, sent.status]).toEqual([method, path, 404]);
      }
    }
    refused(
      await send(workspace.app, "GET", "/api/v1/tasks?project=ENG", {
        as: outsider.credentials,
      }),
      "not-found",
    );
    expect(await listed(workspace, outsider.credentials, "")).toEqual([]);
    refused(
      await postTask(workspace, outsider.credentials, {
        projectId: eng.id,
        title: "Sneaked in",
      }),
      "not-found",
    );
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toEqual(
      created,
    );
  });

  test("a joined workspace owner reads and writes tasks", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Visible to admins",
    });
    const as = workspace.admin;
    expect((await readTask(workspace, as, "ENG-1")).title).toBe(
      "Visible to admins",
    );
    expect(await listed(workspace, as, "")).toEqual(["ENG-1"]);
    expect(await listed(workspace, as, "project=ENG")).toEqual(["ENG-1"]);
    written(await patchTask(workspace, as, "ENG-1", { priority: 1 }));
    expect((await taskAction(workspace, as, "ENG-1", "archive")).status).toBe(
      200,
    );
    expect(
      (
        await newTask(workspace, as, {
          projectId: eng.id,
          title: "Filed by an admin",
        })
      ).identifier,
    ).toBe("ENG-2");
  });

  test("a token with only the read scope reads tasks and gets 403 on every write", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Scoped",
    });
    const reader = await personalToken(workspace, alice.credentials, ["read"]);
    expect((await readTask(workspace, reader, "ENG-1")).title).toBe("Scoped");
    expect(await listed(workspace, reader, "")).toEqual(["ENG-1"]);
    for (const sent of [
      await postTask(workspace, reader, { projectId: eng.id, title: "No" }),
      await patchTask(workspace, reader, "ENG-1", { title: "No" }),
      await taskAction(workspace, reader, "ENG-1", "archive"),
      await taskAction(workspace, reader, "ENG-1", "restore"),
    ]) {
      expect(sent.status).toBe(403);
    }
    const writer = await personalToken(workspace, alice.credentials, [
      "read",
      "tasks:write",
    ]);
    written(await patchTask(workspace, writer, "ENG-1", { title: "Yes" }));
    written(
      await postTask(workspace, writer, { projectId: eng.id, title: "Yes" }),
      201,
    );
  });

  test("an anonymous caller gets 401 everywhere, and a session from another origin gets 403 on writes", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Guarded",
    });
    const writes = [
      ["POST", "/api/v1/tasks", { projectId: eng.id, title: "No" }],
      ["PATCH", "/api/v1/tasks/ENG-1", { title: "No" }],
      ["POST", "/api/v1/tasks/ENG-1/archive", undefined],
      ["POST", "/api/v1/tasks/ENG-1/restore", undefined],
    ] as const;
    for (const [method, path, body] of [
      ["GET", "/api/v1/tasks", undefined],
      ["GET", "/api/v1/tasks/ENG-1", undefined],
      ...writes,
    ] as const) {
      const sent = await send(workspace.app, method, path, { body });
      expect([method, path, sent.status]).toEqual([method, path, 401]);
    }
    for (const [method, path, body] of writes) {
      const sent = await send(workspace.app, method, path, {
        as: alice.credentials,
        body,
        origin: "https://elsewhere.example.test",
      });
      expect([method, path, sent.status]).toEqual([method, path, 403]);
    }
    expect(
      (await readTask(workspace, alice.credentials, "ENG-1")).version,
    ).toBe(1);
  });
});

describe("listing tasks", () => {
  async function listingWorkspace() {
    const team = await teamWorkspace();
    const { workspace, alice, bob, coder, eng } = team;
    const ops = await createProject(workspace, alice.credentials, "OPS");
    const bug = await createLabel(workspace, alice.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    const status = {
      started: await statusIdOf(workspace, "ENG", "started"),
      unstarted: await statusIdOf(workspace, "ENG", "unstarted"),
      completed: await statusIdOf(workspace, "ENG", "completed"),
      opsCanceled: await statusIdOf(
        workspace,
        "OPS",
        "canceled",
        alice.credentials,
      ),
    };
    const as = alice.credentials;
    await newTask(workspace, as, {
      projectId: eng.id,
      title: "Export CSV",
      description: "Write the exporter.",
      assigneeId: alice.id,
      priority: 1,
      labelIds: [bug.id],
    });
    await newTask(workspace, as, {
      projectId: eng.id,
      title: "Import CSV",
      assigneeId: alice.id,
      delegateId: coder.id,
      priority: 3,
      statusId: status.started,
    });
    await newTask(workspace, as, {
      projectId: eng.id,
      title: "Fix login",
      assigneeId: bob.id,
      statusId: status.completed,
    });
    await newTask(workspace, as, {
      projectId: eng.id,
      title: "Review keys",
      assigneeId: bob.id,
      delegateId: alice.id,
      priority: 2,
      statusId: status.unstarted,
    });
    await newTask(workspace, as, {
      projectId: ops.id,
      title: "Ops chore",
      assigneeId: alice.id,
      priority: 4,
      statusId: status.opsCanceled,
    });
    await newTask(workspace, as, {
      projectId: eng.id,
      title: "Old idea",
      assigneeId: alice.id,
    });
    await taskAction(workspace, as, "ENG-5", "archive");
    return { ...team, bug, status };
  }

  test("each filter keeps the tasks that match it", async () => {
    const { workspace, alice, bob, coder, bug, status } =
      await listingWorkspace();
    const as = alice.credentials;
    for (const [query, expected] of [
      ["", ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "OPS-1"]],
      ["project=ENG", ["ENG-1", "ENG-2", "ENG-3", "ENG-4"]],
      [`status=${status.started}`, ["ENG-2"]],
      ["statusType=completed", ["ENG-3"]],
      ["open=true", ["ENG-1", "ENG-2", "ENG-4"]],
      ["open=false", ["ENG-3", "OPS-1"]],
      ["assignee=me", ["ENG-1", "ENG-2", "OPS-1"]],
      [`assignee=${bob.id}`, ["ENG-3", "ENG-4"]],
      [`delegate=${coder.id}`, ["ENG-2"]],
      ["delegate=me", ["ENG-4"]],
      ["holder=me", ["ENG-1", "ENG-4", "OPS-1"]],
      [`holder=${coder.id}`, ["ENG-2"]],
      [`label=${bug.id}`, ["ENG-1"]],
      ["priority=0", ["ENG-3"]],
      ["priority=1", ["ENG-1"]],
      ["q=csv", ["ENG-1", "ENG-2"]],
      ["q=exporter", ["ENG-1"]],
      ["archived=true", ["ENG-5"]],
      ["archived=true&assignee=me", ["ENG-5"]],
      ["project=ENG&assignee=me&open=true", ["ENG-1", "ENG-2"]],
    ] as const) {
      expect([query, await listed(workspace, as, query)]).toEqual([
        query,
        expected,
      ]);
    }

    await workspace.pool.query("UPDATE task SET updated_at = $1", [minute(0)]);
    const mark = (await readTask(workspace, as, "OPS-1")).updatedAt;
    written(await patchTask(workspace, as, "ENG-3", { title: "Fix sign-in" }));
    expect(
      await listed(workspace, as, `updatedAfter=${encodeURIComponent(mark)}`),
    ).toEqual(["ENG-3"]);
  });

  test("q finds every term inside the title or the description, and keeps the operators of the word search", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const as = alice.credentials;
    const titles = {
      meeting: "会議の資料を準備する",
      merge: "PRのMergeを直す",
      percent: "Reach 100% coverage",
      number: "Reach 1000 users",
      snake: "Rename user_id",
      camel: "Rename userXid",
      path: "Open C:\\temp",
      export: "Export tasks as CSV",
      exporter: "CSV exporter drops rows",
      flags: "Pass -exporter, (-exporter or <-exporter to the CSV job",
      weight: "Weigh 1e5 kg of paper",
    };
    const names = new Map<string, string>();
    for (const [name, title] of Object.entries(titles)) {
      const { identifier } = await newTask(workspace, as, {
        projectId: eng.id,
        title,
        description: name === "meeting" ? "来週の月曜日まで" : "",
      });
      names.set(identifier, name);
    }
    for (const [q, expected] of [
      ["資料", ["meeting"]],
      ["資料 会議", ["meeting"]],
      ["資料　月曜", ["meeting"]],
      ["資料 merge", []],
      ["会 議 の 資 料 を 準 備", ["meeting"]],
      ["会 議 の 資 料 を 準 備 す", []],
      ["merge", ["merge"]],
      ["%", ["percent"]],
      ["100%", ["percent"]],
      ["r_i", ["snake"]],
      ["\\", ["path"]],
      ["c:\\t", ["path"]],
      ["export", ["export", "exporter", "flags"]],
      ["csv, tasks!", ["export"]],
      ["1e5kg", ["weight"]],
      ['"tasks as"', ["export"]],
      ["csv -exporter", ["export"]],
      ["csv (-exporter", ["export"]],
      ["csv <-exporter", ["export"]],
      ["exporter OR users", ["exporter", "flags", "number"]],
      ["export OR(users", ["export", "number"]],
    ] as const) {
      const found = await listed(workspace, as, `q=${encodeURIComponent(q)}`);
      expect([q, found.map((id) => names.get(id)).sort()]).toEqual([
        q,
        [...expected].sort(),
      ]);
    }
  });

  test("q matches katakana, voiced marks, Latin letters, and digits across half-width and full-width in both directions", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const as = alice.credentials;
    const tasks = [
      ["cartFull", "カートの配送日時を確認", "売上１２３件"],
      ["cartHalf", "ｶｰﾄの割引コード適用", "Order 123"],
      ["voicedFull", "ガソリン代の精算", "ﾊﾟﾝフレット"],
      ["voicedHalf", "ｶﾞｲﾄﾞﾗｲﾝの更新", "カ\u3099イド確認"],
      ["latinFull", "ＡＢＣ株式会社への提案", "進捗１００％"],
      ["latinHalf", "ABC API integration", "Reach 100%"],
      ["fullMinus", "release －draft", "release note"],
      ["releaseFinal", "release final", ""],
      ["fullAt", "Mail settings", "contact＠example.test"],
      ["fullQuote", "＂blue and boat＂", ""],
      ["decomposed", "Cafe\u0301 in Sa\u0303o Paulo", ""],
    ] as const;
    const names = new Map<string, string>();
    for (const [name, title, description] of tasks) {
      const { identifier } = await newTask(workspace, as, {
        projectId: eng.id,
        title,
        description,
      });
      names.set(identifier, name);
    }
    for (const [q, expected] of [
      ["ｶｰﾄ", ["cartFull", "cartHalf"]],
      ["カート", ["cartFull", "cartHalf"]],
      ["ｶﾞ", ["voicedFull", "voicedHalf"]],
      ["ガ", ["voicedFull", "voicedHalf"]],
      ["カ\u3099", ["voicedFull", "voicedHalf"]],
      ["ﾊﾟﾝ", ["voicedFull"]],
      ["パン", ["voicedFull"]],
      ["ＡＢＣ", ["latinFull", "latinHalf"]],
      ["abc", ["latinFull", "latinHalf"]],
      ["１２３", ["cartFull", "cartHalf"]],
      ["123", ["cartFull", "cartHalf"]],
      ["１００％", ["latinFull", "latinHalf"]],
      ["％", ["latinFull", "latinHalf"]],
      ["ＥＮＧ－１", ["cartFull"]],
      ["release －draft", ["fullMinus"]],
      ["release -draft", ["fullMinus", "releaseFinal"]],
      ["[test]", ["fullAt"]],
      ["＂blue boat＂", ["fullQuote"]],
      ["Cafe", ["decomposed"]],
      ["ﾞ", ["voicedHalf"]],
    ] as const) {
      const found = await listed(workspace, as, `q=${encodeURIComponent(q)}`);
      expect([q, found.map((id) => names.get(id)).sort()]).toEqual([
        q,
        [...expected].sort(),
      ]);
    }
  });

  test("q keeps the other filters and the tasks that the caller may read, in every form", async () => {
    const { workspace, alice, bob, eng } = await teamWorkspace();
    const as = alice.credentials;
    const ops = await createProject(workspace, as, "OPS");
    for (const projectId of [eng.id, ops.id]) {
      await newTask(workspace, as, { projectId, title: "Export tasks as CSV" });
    }
    for (const q of ["export", "csv, tasks!", "OPS-1"]) {
      const search = `q=${encodeURIComponent(q)}`;
      expect([
        q,
        await listed(workspace, as, `${search}&project=OPS`),
        await listed(workspace, as, `${search}&archived=true`),
        (await listed(workspace, bob.credentials, search)).includes("OPS-1"),
      ]).toEqual([q, ["OPS-1"], [], false]);
    }
  });

  test("updatedAfter takes Z or a UTC offset as the same instant, and refuses an unencoded offset sign, a local time, a date, and a duration", async () => {
    const { workspace, alice } = await listingWorkspace();
    const as = alice.credentials;
    await workspace.pool.query("UPDATE task SET updated_at = $1", [minute(0)]);
    await workspace.pool.query(
      "UPDATE task SET updated_at = $1 WHERE id = $2",
      [minute(30), (await readTask(workspace, as, "ENG-1")).id],
    );
    written(await patchTask(workspace, as, "ENG-3", { title: "Fix sign-in" }));
    for (const mark of [
      "2020-01-01T00:15:00Z",
      "2020-01-01T09:15:00.000+09:00",
      "2019-12-31T19:15:00-05:00",
    ]) {
      expect([
        mark,
        await listed(workspace, as, `updatedAfter=${encodeURIComponent(mark)}`),
      ]).toEqual([mark, ["ENG-1", "ENG-3"]]);
    }
    for (const mark of [
      "2020-01-01T09:15:00+09:00",
      "2020-01-01T09:15:00",
      "2020-01-01",
      "PT2H",
    ]) {
      refused(
        await send(workspace.app, "GET", `/api/v1/tasks?updatedAfter=${mark}`, {
          as,
        }),
        "validation",
      );
    }
  });

  test("the inbox lists the open tasks the caller holds as delegate, or as assignee when there is no delegate", async () => {
    const { workspace, alice, bob } = await listingWorkspace();
    expect(
      await listed(workspace, alice.credentials, "holder=me&open=true"),
    ).toEqual(["ENG-1", "ENG-4"]);
    expect(
      await listed(workspace, bob.credentials, "holder=me&open=true"),
    ).toEqual([]);
    written(
      await patchTask(workspace, alice.credentials, "ENG-4", {
        delegateId: null,
        handoffNote: "Reviewed, back to you.",
      }),
    );
    expect(
      await listed(workspace, alice.credentials, "holder=me&open=true"),
    ).toEqual(["ENG-1"]);
    expect(
      await listed(workspace, bob.credentials, "holder=me&open=true"),
    ).toEqual(["ENG-4"]);
  });

  test("an unknown or invisible project key is a 404, and a malformed filter is a 400", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const outsider = await person(workspace, "dave");
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Filtered",
    });
    for (const [as, query] of [
      [alice.credentials, "project=NOPE"],
      [outsider.credentials, "project=ENG"],
    ] as const) {
      refused(
        await send(workspace.app, "GET", `/api/v1/tasks?${query}`, { as }),
        "not-found",
      );
    }
    for (const query of [
      "assignee=someone",
      "holder=you",
      "status=backlog",
      "statusType=done",
      "open=yes",
      "priority=5",
      "updatedAfter=yesterday",
      "archived=1",
      "sort=title",
      "limit=0",
      "project=eng",
    ]) {
      refused(
        await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
          as: alice.credentials,
        }),
        "validation",
      );
    }
  });

  test("each sort orders tasks by its key, with -updatedAt as the default and urgent priority first", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const as = alice.credentials;
    const tasks: Task[] = [];
    for (const [title, priority] of [
      ["A", 2],
      ["B", 0],
      ["C", 1],
      ["D", 4],
      ["E", 3],
    ] as const) {
      tasks.push(
        await newTask(workspace, as, { projectId: eng.id, title, priority }),
      );
    }
    const touched = ["C", "A", "E", "B", "D"];
    for (const [index, task] of tasks.entries()) {
      await workspace.pool.query(
        "UPDATE task SET created_at = $2, updated_at = $3 WHERE id = $1",
        [task.id, minute(index), minute(10 + touched.indexOf(task.title))],
      );
    }
    const titles = async (query: string) =>
      (await listTasks(workspace, as, query)).data.map((task) => task.title);
    for (const [query, expected] of [
      ["", ["D", "B", "E", "A", "C"]],
      ["sort=-updatedAt", ["D", "B", "E", "A", "C"]],
      ["sort=updatedAt", ["C", "A", "E", "B", "D"]],
      ["sort=createdAt", ["A", "B", "C", "D", "E"]],
      ["sort=-createdAt", ["E", "D", "C", "B", "A"]],
      ["sort=priority", ["C", "A", "E", "D", "B"]],
      ["sort=-priority", ["B", "D", "E", "A", "C"]],
    ] as const) {
      expect([query, await titles(query)]).toEqual([query, expected]);
    }
  });

  test.each(["createdAt", "updatedAt", "myActivityAt"])(
    "a %s cursor resumes at the exact timestamp",
    async (sort) => {
      const { workspace, alice, eng } = await teamWorkspace();
      const as = alice.credentials;
      const later = await newTask(workspace, as, {
        projectId: eng.id,
        title: "Later",
      });
      const earlier = await newTask(workspace, as, {
        projectId: eng.id,
        title: "Earlier",
      });
      for (const [task, time] of [
        [earlier, "2020-01-01T00:00:00.190541Z"],
        [later, "2020-01-01T00:00:00.190542Z"],
      ] as const) {
        await workspace.pool.query(
          "UPDATE task SET created_at = $2, updated_at = $2 WHERE id = $1",
          [task.id, time],
        );
        await workspace.pool.query(
          "UPDATE task_change SET created_at = $2 WHERE task_id = $1",
          [task.id, time],
        );
      }
      for (const [order, expected] of [
        [sort, [earlier, later]],
        [`-${sort}`, [later, earlier]],
      ] as const) {
        const query = `project=ENG&activity=me&sort=${order}&limit=1`;
        const first = await listTasks(workspace, as, query);
        expect(identifiers(first.data)).toEqual([expected[0].identifier]);
        expect(first.nextCursor).not.toBeNull();
        const second = await listTasks(
          workspace,
          as,
          `${query}&cursor=${first.nextCursor}`,
        );
        expect(identifiers(second.data)).toEqual([expected[1].identifier]);
        expect(second.nextCursor).toBeNull();
      }
    },
  );

  test("a cursor visits every task exactly once in each sort, and a cursor of another sort is a 400", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const as = alice.credentials;
    await Promise.all(
      [0, 1, 1, 2, 0, 3, 4, 1, 0].map((priority, i) =>
        newTask(workspace, as, {
          projectId: eng.id,
          title: `Task ${i}`,
          priority,
        }),
      ),
    );
    for (const sort of [
      "updatedAt",
      "-updatedAt",
      "createdAt",
      "-createdAt",
      "priority",
      "-priority",
    ]) {
      const whole = await listTasks(workspace, as, `sort=${sort}&limit=200`);
      const visited: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: Task[]; nextCursor: string | null } =
          await listTasks(
            workspace,
            as,
            `sort=${sort}&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
          );
        visited.push(...identifiers(page.data));
        cursor = page.nextCursor;
      } while (cursor);
      expect([sort, visited]).toEqual([sort, identifiers(whole.data)]);
      expect(new Set(visited).size).toBe(9);
    }
    const first = await listTasks(workspace, as, "sort=priority&limit=2");
    for (const query of [
      `sort=-updatedAt&cursor=${first.nextCursor}`,
      `cursor=${first.nextCursor}`,
      "cursor=not-a-cursor",
    ]) {
      refused(
        await send(workspace.app, "GET", `/api/v1/tasks?${query}`, { as }),
        "validation",
      );
    }
  });

  test("sort=priorityDueOn orders ties within a priority by dueOn with nulls last and paginates ties without duplicates or gaps", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const as = alice.credentials;
    const specs = [
      ["P2-none-a", 2, null],
      ["P2-late", 2, "2026-12-20"],
      ["P2-early-a", 2, "2026-12-01"],
      ["P2-early-b", 2, "2026-12-01"],
      ["P2-max", 2, "9999-12-31"],
      ["P2-none-b", 2, null],
      ["P1-none", 1, null],
      ["P1-due", 1, "2026-12-30"],
      ["P0-due", 0, "2026-01-01"],
      ["P0-none", 0, null],
    ] as const;
    for (const [title, priority, dueOn] of specs) {
      await newTask(workspace, as, {
        projectId: eng.id,
        title,
        priority,
        dueOn,
      });
    }
    const whole = await listTasks(
      workspace,
      as,
      "sort=priorityDueOn&limit=200",
    );
    const ordered = whole.data.map((task) => [task.priority, task.dueOn]);
    expect(ordered).toEqual([
      [1, "2026-12-30"],
      [1, null],
      [2, "2026-12-01"],
      [2, "2026-12-01"],
      [2, "2026-12-20"],
      [2, "9999-12-31"],
      [2, null],
      [2, null],
      [0, "2026-01-01"],
      [0, null],
    ]);
    for (const [a, b] of [
      [2, 3],
      [6, 7],
    ] as const) {
      const firstId = whole.data[a]?.id ?? "";
      const secondId = whole.data[b]?.id ?? "";
      expect(firstId < secondId).toBe(true);
    }
    const visited: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: Task[]; nextCursor: string | null } = await listTasks(
        workspace,
        as,
        `sort=priorityDueOn&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
      );
      visited.push(...identifiers(page.data));
      cursor = page.nextCursor;
    } while (cursor);
    expect(visited).toEqual(identifiers(whole.data));
    expect(new Set(visited).size).toBe(specs.length);
  });
});

describe("idempotency keys", () => {
  test("the same key and request replay the stored create without writing again", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const body = { projectId: eng.id, title: "Once", assigneeId: alice.id };
    const key = { "Idempotency-Key": "create-once" };
    const first = await postTask(workspace, alice.credentials, body, key);
    expect(first.status).toBe(201);
    expect(first.headers.get("idempotency-replayed")).toBeNull();
    const events = await eventsOf(workspace, written(first, 201).task.id);
    const again = await postTask(workspace, alice.credentials, body, key);
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.headers.get("etag")).toBe('"1"');
    expect(again.body).toEqual(first.body);
    expect(await listed(workspace, alice.credentials, "")).toEqual(["ENG-1"]);
    expect(await eventsOf(workspace, written(first, 201).task.id)).toEqual(
      events,
    );
  });

  test("a replayed hand-off with a note writes no second comment and no new events", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Hand once",
      assigneeId: alice.id,
    });
    const body = { delegateId: coder.id, handoffNote: "Yours." };
    const key = { "Idempotency-Key": "hand-once" };
    const first = await patchTask(
      workspace,
      alice.credentials,
      "ENG-1",
      body,
      key,
    );
    expect(written(first).task.version).toBe(2);
    const events = await eventsOf(workspace, created.id);
    const again = await patchTask(
      workspace,
      alice.credentials,
      "ENG-1",
      body,
      key,
    );
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.headers.get("etag")).toBe('"2"');
    expect(again.body).toEqual(first.body);
    expect(await eventsOf(workspace, created.id)).toEqual(events);
    expect(await storedRows(workspace, "comment", created.id)).toBe(1);
    expect(
      (await readTask(workspace, alice.credentials, "ENG-1")).version,
    ).toBe(2);
  });

  test("a replayed archive returns the stored answer even after the task changed", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const created = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Archive once",
    });
    const key = { "Idempotency-Key": "archive-once" };
    const first = await taskAction(
      workspace,
      alice.credentials,
      "ENG-1",
      "archive",
      key,
    );
    expect(first.status).toBe(200);
    await taskAction(workspace, alice.credentials, "ENG-1", "restore");
    const events = await eventsOf(workspace, created.id);
    const again = await taskAction(
      workspace,
      alice.credentials,
      "ENG-1",
      "archive",
      key,
    );
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotency-replayed")).toBe("true");
    expect(again.headers.get("etag")).toBe('"2"');
    expect(again.body).toEqual(first.body);
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toMatchObject(
      { archivedAt: null, version: 3 },
    );
    expect(await eventsOf(workspace, created.id)).toEqual(events);
  });

  test("the same key with another body or on another route is refused with idempotency-key-reused", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const key = { "Idempotency-Key": "one-request" };
    written(
      await postTask(
        workspace,
        alice.credentials,
        { projectId: eng.id, title: "First" },
        key,
      ),
      201,
    );
    refused(
      await postTask(
        workspace,
        alice.credentials,
        { projectId: eng.id, title: "Second" },
        key,
      ),
      "idempotency-key-reused",
    );
    refused(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "Second" },
        key,
      ),
      "idempotency-key-reused",
    );
    refused(
      await taskAction(workspace, alice.credentials, "ENG-1", "archive", key),
      "idempotency-key-reused",
    );
    expect(await listed(workspace, alice.credentials, "")).toEqual(["ENG-1"]);
    expect(await readTask(workspace, alice.credentials, "ENG-1")).toMatchObject(
      { title: "First", version: 1, archivedAt: null },
    );
  });

  test("a repeated PATCH key with another If-Match is refused with idempotency-key-reused", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    written(
      await postTask(workspace, alice.credentials, {
        projectId: eng.id,
        title: "First",
      }),
      201,
    );
    const first = written(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "Second" },
        { "Idempotency-Key": "edit-if-match", "If-Match": '"1"' },
      ),
      200,
    );
    const replayed = await patchTask(
      workspace,
      alice.credentials,
      "ENG-1",
      { title: "Second" },
      { "Idempotency-Key": "edit-if-match", "If-Match": '"1"' },
    );
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("idempotency-replayed")).toBe("true");
    expect(written(replayed, 200)).toEqual(first);

    refused(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "Second" },
        { "Idempotency-Key": "edit-if-match", "If-Match": '"2"' },
      ),
      "idempotency-key-reused",
    );
    refused(
      await patchTask(
        workspace,
        alice.credentials,
        "ENG-1",
        { title: "Second" },
        { "Idempotency-Key": "edit-if-match" },
      ),
      "idempotency-key-reused",
    );
  });

  test("a key held by a running request is a 409, and the key works once that request ends", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const body = { projectId: eng.id, title: "Racing" };
    const key = { "Idempotency-Key": "in-flight" };
    const running = await workspace.pool.connect();
    try {
      await running.query("BEGIN");
      await running.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))",
        [alice.id, "in-flight"],
      );
      refused(
        await postTask(workspace, alice.credentials, body, key),
        "idempotency-key-in-use",
      );
      refused(
        await taskAction(workspace, alice.credentials, "ENG-1", "archive", key),
        "idempotency-key-in-use",
      );
    } finally {
      await running.query("ROLLBACK");
      running.release();
    }
    expect(await listed(workspace, alice.credentials, "")).toEqual([]);
    const after = await postTask(workspace, alice.credentials, body, key);
    expect(written(after, 201).task.identifier).toBe("ENG-1");
    expect(after.headers.get("idempotency-replayed")).toBeNull();
  });

  test("a refused request stores nothing, so its key can succeed later", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    await createProject(workspace, alice.credentials, "OPS");
    const opsBacklog = await statusIdOf(
      workspace,
      "OPS",
      "backlog",
      alice.credentials,
    );
    const createKey = { "Idempotency-Key": "create-retry" };
    refused(
      await postTask(
        workspace,
        alice.credentials,
        { projectId: eng.id, title: "Retry", statusId: opsBacklog },
        createKey,
      ),
      "status-not-in-project",
    );
    const created = written(
      await postTask(
        workspace,
        alice.credentials,
        { projectId: eng.id, title: "Retry" },
        createKey,
      ),
      201,
    );
    expect(created.task.identifier).toBe("ENG-1");

    const newcomer = await person(workspace, "erin");
    const body = { delegateId: newcomer.id, handoffNote: "Welcome aboard." };
    const patchKey = { "Idempotency-Key": "hand-retry" };
    refused(
      await patchTask(workspace, alice.credentials, "ENG-1", body, patchKey),
      "actor-not-member",
    );
    await setMember(workspace, "ENG", newcomer.id);
    const handed = await patchTask(
      workspace,
      alice.credentials,
      "ENG-1",
      body,
      patchKey,
    );
    expect(written(handed).task.delegateId).toBe(newcomer.id);
    expect(handed.headers.get("idempotency-replayed")).toBeNull();
  });

  test("a stored key older than 24 hours is ignored", async () => {
    const { workspace, alice, eng } = await teamWorkspace();
    const body = { projectId: eng.id, title: "Daily" };
    const key = { "Idempotency-Key": "daily" };
    written(await postTask(workspace, alice.credentials, body, key), 201);
    await workspace.pool.query(
      "UPDATE idempotency_key SET created_at = created_at - interval '25 hours'",
    );
    const again = await postTask(workspace, alice.credentials, body, key);
    expect(written(again, 201).task.identifier).toBe("ENG-2");
    expect(again.headers.get("idempotency-replayed")).toBeNull();
    const replay = await postTask(workspace, alice.credentials, body, key);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(replay.body).toEqual(again.body);
  });

  test("keys are scoped to the caller", async () => {
    const { workspace, alice, bob, eng } = await teamWorkspace();
    const body = { projectId: eng.id, title: "Mine" };
    const key = { "Idempotency-Key": "shared-key" };
    const fromAlice = await postTask(workspace, alice.credentials, body, key);
    const fromBob = await postTask(workspace, bob.credentials, body, key);
    expect([
      written(fromAlice, 201).task.creatorId,
      written(fromBob, 201).task.creatorId,
    ]).toEqual([alice.id, bob.id]);
    expect(fromBob.headers.get("idempotency-replayed")).toBeNull();
    expect(await listed(workspace, alice.credentials, "")).toEqual([
      "ENG-1",
      "ENG-2",
    ]);
  });
});

describe("hand-off flows", () => {
  test("an agent-owned task handed to a human and back keeps a three-entry relay trail", async () => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const infra = await addAgent(workspace, "infra-agent");
    const project = await createProject(workspace, alice.credentials, "INFRA");
    await setMember(workspace, "INFRA", infra.id, "member", alice.credentials);

    const created = await newTask(workspace, alice.credentials, {
      projectId: project.id,
      title: "Rotate the deploy token",
      assigneeId: infra.id,
    });
    expect(created).toMatchObject({
      identifier: "INFRA-1",
      assigneeId: infra.id,
      delegateId: null,
      holderId: infra.id,
      version: 1,
    });

    const handedOver = written(
      await patchTask(workspace, alice.credentials, "INFRA-1", {
        delegateId: alice.id,
        handoffNote: "Issue a new deploy token. I cannot sign in there.",
      }),
    );
    expect(handedOver.task.holderId).toBe(alice.id);
    expect(handedOver.change?.handoff?.body).toBe(
      "Issue a new deploy token. I cannot sign in there.",
    );

    const returned = written(
      await patchTask(workspace, alice.credentials, created.id, {
        delegateId: null,
        handoffNote: "Done, back to you.",
      }),
    );
    expect(returned.task).toMatchObject({
      assigneeId: infra.id,
      delegateId: null,
      holderId: infra.id,
      version: 3,
    });

    const events = await eventsOf(workspace, created.id, alice.credentials);
    expect(events.map((event) => event.type)).toEqual([
      "task.created",
      "task.assigned",
      "task.updated",
      "task.delegated",
      "comment.created",
      "task.updated",
      "task.delegated",
      "comment.created",
    ]);
    expect(await readTask(workspace, alice.credentials, "INFRA-1")).toEqual(
      returned.task,
    );

    const trail = relayFromEvents(events);
    expect(trail.map((change) => change.changes)).toEqual([
      {
        title: { from: null, to: "Rotate the deploy token" },
        statusId: { from: null, to: created.statusId },
        assigneeId: { from: null, to: infra.id },
      },
      { delegateId: { from: null, to: alice.id } },
      { delegateId: { from: alice.id, to: null } },
    ]);
    expect(replayRelay(trail)).toEqual({
      assigneeId: infra.id,
      delegateId: null,
    });
    const done = await statusIdOf(
      workspace,
      "INFRA",
      "completed",
      alice.credentials,
    );
    written(
      await patchTask(workspace, alice.credentials, "INFRA-1", {
        statusId: done,
      }),
    );
    const closing = (
      await eventsOf(workspace, created.id, alice.credentials)
    ).slice(events.length);
    expect(closing.map((event) => event.type)).toEqual(["task.updated"]);
  });

  test("a task handed from a human to an agent, to a reviewer agent, and back keeps a relay trail that replays to its holders", async () => {
    const { workspace, alice, coder, eng } = await teamWorkspace();
    const reviewer = await addAgent(workspace, "reviewer");
    await setMember(workspace, "ENG", reviewer.id);
    const started = await statusIdOf(workspace, "ENG", "started");
    const completed = await statusIdOf(workspace, "ENG", "completed");
    const as = alice.credentials;
    const inbox = () => listed(workspace, as, "holder=me&open=true");

    const steps = [
      written(
        await postTask(workspace, as, {
          projectId: eng.id,
          title: "Add CSV export",
          assigneeId: alice.id,
        }),
        201,
      ),
    ];
    const step = async (body: Record<string, unknown>) => {
      const result = written(await patchTask(workspace, as, "ENG-1", body));
      steps.push(result);
      return result.task;
    };
    expect(await inbox()).toEqual(["ENG-1"]);
    expect(
      await step({
        delegateId: coder.id,
        handoffNote: "Add CSV export, see the spec in the description.",
      }),
    ).toMatchObject({ holderId: coder.id });
    expect(await inbox()).toEqual([]);
    await step({ statusId: started });
    expect(
      await step({
        delegateId: null,
        handoffNote: "Postgres or SQLite for tests?",
      }),
    ).toMatchObject({ holderId: alice.id, statusId: started });
    expect(await inbox()).toEqual(["ENG-1"]);
    await step({ delegateId: coder.id, handoffNote: "Postgres." });
    expect(
      await step({
        delegateId: reviewer.id,
        handoffNote: "Review PR #7 against the acceptance criteria.",
      }),
    ).toMatchObject({ assigneeId: alice.id, holderId: reviewer.id });
    await step({
      delegateId: null,
      handoffNote: "Approved. One follow-up filed as ENG-2.",
    });
    const closed = await step({ statusId: completed });
    expect(closed).toMatchObject({
      assigneeId: alice.id,
      delegateId: null,
      holderId: alice.id,
      completedAt: closed.updatedAt,
      version: 8,
    });
    expect(await inbox()).toEqual([]);

    const trail = relayOf(steps);
    expect(
      trail.map(({ changes }) => [changes.assigneeId?.to, changes.delegateId]),
    ).toEqual([
      [alice.id, undefined],
      [undefined, { from: null, to: coder.id }],
      [undefined, { from: coder.id, to: null }],
      [undefined, { from: null, to: coder.id }],
      [undefined, { from: coder.id, to: reviewer.id }],
      [undefined, { from: reviewer.id, to: null }],
    ]);
    expect(
      steps.flatMap(({ change }) =>
        change?.handoff ? [change.handoff.changeId] : [],
      ),
    ).toEqual(trail.slice(1).map((change) => change.id));
    const events = await eventsOf(workspace, closed.id);
    expect(relayFromEvents(events)).toEqual(trail);
    expect(replayRelay(trail)).toEqual({
      assigneeId: closed.assigneeId,
      delegateId: closed.delegateId,
    });
    expect(eventsOfType(events, "comment.created")).toHaveLength(5);
  });
});
