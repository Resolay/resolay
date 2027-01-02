import { EventsPage, Status, type Task } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsAfter,
  lastSeq,
  newTask,
  readTask,
  storedRows,
  taskAction,
} from "./task-fixtures.ts";

async function statuses(
  workspace: Workspace,
  key: string,
  as: Credentials = workspace.admin,
) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${key}/statuses`,
    { as },
  );
  expect(sent.status).toBe(200);
  return (sent.body as { data: unknown[] }).data.map((row) =>
    Status.parse(row),
  );
}

async function order(workspace: Workspace, key: string) {
  return (await statuses(workspace, key)).map(
    ({ name, position }) => `${position}:${name}`,
  );
}

async function named(workspace: Workspace, key: string, name: string) {
  const found = (await statuses(workspace, key)).find(
    (status) => status.name === name,
  );
  if (!found) throw new Error(`No status ${name} in ${key}`);
  return found;
}

function createStatus(workspace: Workspace, key: string, body: unknown) {
  return send(workspace.app, "POST", `/api/v1/projects/${key}/statuses`, {
    as: workspace.admin,
    body,
  });
}

function deleteStatus(workspace: Workspace, id: string, moveTo?: string) {
  const query = moveTo === undefined ? "" : `?moveTo=${moveTo}`;
  return send(workspace.app, "DELETE", `/api/v1/statuses/${id}${query}`, {
    as: workspace.admin,
  });
}

describe("statuses", () => {
  test("a new status goes to the end, or to its position with later statuses shifted", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const review = await createStatus(workspace, "ENG", {
      name: "Review",
      type: "started",
      color: "#f2994a",
    });
    expect(review.status).toBe(201);
    expect(review.body).toMatchObject({ name: "Review", position: 5 });
    const triage = await createStatus(workspace, "ENG", {
      name: "Triage",
      type: "triage",
      color: "#fc7840",
      position: 0,
    });
    expect(triage.body).toMatchObject({ position: 0 });
    const far = await createStatus(workspace, "ENG", {
      name: "Shipped",
      type: "completed",
      color: "#4cb782",
      position: 99,
    });
    expect(far.body).toMatchObject({ position: 7 });
    expect(await order(workspace, "ENG")).toEqual([
      "0:Triage",
      "1:Backlog",
      "2:Todo",
      "3:In Progress",
      "4:Done",
      "5:Canceled",
      "6:Review",
      "7:Shipped",
    ]);
  });

  test("PATCH renames, recolors, and moves a status, and the others close ranks", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const done = await named(workspace, "ENG", "Done");
    const sent = await send(
      workspace.app,
      "PATCH",
      `/api/v1/statuses/${done.id}`,
      {
        as: workspace.admin,
        body: { name: "Shipped", color: "#4cb782", position: 0 },
      },
    );
    expect(sent.status).toBe(200);
    expect(Status.parse(sent.body)).toEqual({
      ...done,
      name: "Shipped",
      color: "#4cb782",
      position: 0,
    });
    expect(await order(workspace, "ENG")).toEqual([
      "0:Shipped",
      "1:Backlog",
      "2:Todo",
      "3:In Progress",
      "4:Canceled",
    ]);
    const backlog = await named(workspace, "ENG", "Backlog");
    await send(workspace.app, "PATCH", `/api/v1/statuses/${backlog.id}`, {
      as: workspace.admin,
      body: { position: 3 },
    });
    expect(await order(workspace, "ENG")).toEqual([
      "0:Shipped",
      "1:Todo",
      "2:In Progress",
      "3:Backlog",
      "4:Canceled",
    ]);
  });

  test("a status name is unique within its project", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const created = await createStatus(workspace, "ENG", {
      name: "Todo",
      type: "unstarted",
      color: "#e2e2e2",
    });
    expect(created.status).toBe(409);
    expect(created.body).toMatchObject({
      type: "urn:resolay:problem:name-taken",
    });
    const done = await named(workspace, "ENG", "Done");
    const renamed = await send(
      workspace.app,
      "PATCH",
      `/api/v1/statuses/${done.id}`,
      { as: workspace.admin, body: { name: "Todo" } },
    );
    expect(renamed.status).toBe(409);
    const elsewhere = await createStatus(workspace, "ACM", {
      name: "Review",
      type: "started",
      color: "#f2994a",
    });
    expect(elsewhere.status).toBe(201);
    expect(
      (
        await createStatus(workspace, "ENG", {
          name: "Review",
          type: "started",
          color: "#f2994a",
        })
      ).status,
    ).toBe(201);
  });

  test.each([
    {
      failure: "a taken name",
      index: null,
      expected: {
        status: 409,
        body: { type: "urn:resolay:problem:name-taken" },
      },
    },
    {
      failure: "another unique violation",
      index: "CREATE UNIQUE INDEX one_color ON status (project_id, color)",
      expected: {
        status: 500,
        body: { type: "urn:resolay:problem:internal" },
      },
    },
  ])(
    "$failure in a status write leaves the order and the events as they were",
    async ({ index, expected }) => {
      const workspace = await setUpWorkspace();
      await createProject(workspace, workspace.admin, "ENG");
      await workspace.pool.query(
        "UPDATE status SET color = '#00000' || position",
      );
      if (index) await workspace.pool.query(index);
      const before = await statuses(workspace, "ENG");
      const last = await lastSeq(workspace);
      const todo = await named(workspace, "ENG", "Todo");
      const done = await named(workspace, "ENG", "Done");
      const body = {
        name: index ? "Review" : todo.name,
        color: todo.color,
        position: 0,
      };
      for (const [method, path, sentBody] of [
        ["POST", "projects/ENG/statuses", { ...body, type: "started" }],
        ["POST", "teams/ENG/statuses", { ...body, type: "started" }],
        ["PATCH", `statuses/${done.id}`, body],
      ] as const) {
        expect(
          await send(workspace.app, method, `/api/v1/${path}`, {
            as: workspace.admin,
            body: sentBody,
          }),
        ).toMatchObject(expected);
        expect(await statuses(workspace, "ENG")).toEqual(before);
        expect(await lastSeq(workspace)).toBe(last);
      }
    },
  );

  test("a delete names another status of the same project to receive the tasks", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const review = Status.parse(
      (
        await createStatus(workspace, "ENG", {
          name: "Review",
          type: "started",
          color: "#f2994a",
        })
      ).body,
    );
    const elsewhere = await named(workspace, "ACM", "Todo");
    expect((await deleteStatus(workspace, review.id)).status).toBe(400);
    for (const moveTo of [
      review.id,
      elsewhere.id,
      "01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70",
    ]) {
      const sent = await deleteStatus(workspace, review.id, moveTo);
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:invalid-move-target",
      });
    }
    const todo = await named(workspace, "ENG", "Todo");
    expect((await deleteStatus(workspace, review.id, todo.id)).status).toBe(
      204,
    );
    expect(await order(workspace, "ENG")).toEqual([
      "0:Backlog",
      "1:Todo",
      "2:In Progress",
      "3:Done",
      "4:Canceled",
    ]);
  });

  test("a delete moves every task of the status, archived ones included, through task writes with history and task.updated", async () => {
    const workspace = await setUpWorkspace();
    const project = await createProject(workspace, workspace.admin, "ENG");
    const review = Status.parse(
      (
        await createStatus(workspace, "ENG", {
          name: "Review",
          type: "started",
          color: "#f2994a",
        })
      ).body,
    );
    const todo = await named(workspace, "ENG", "Todo");
    const tasks = [];
    for (const title of ["First", "Second", "Elsewhere"]) {
      tasks.push(
        await newTask(workspace, workspace.admin, {
          projectId: project.id,
          title,
          ...(title === "Elsewhere" ? {} : { statusId: review.id }),
        }),
      );
    }
    const [first, second, elsewhere] = tasks as [Task, Task, Task];
    expect(
      (await taskAction(workspace, workspace.admin, second.id, "archive"))
        .status,
    ).toBe(200);
    const from = await lastSeq(workspace);

    expect((await deleteStatus(workspace, review.id, todo.id)).status).toBe(
      204,
    );
    for (const [moved, earlierWrites] of [
      [first, 1],
      [second, 2],
    ] as const) {
      const after = await readTask(workspace, workspace.admin, moved.id);
      expect(after.statusId).toBe(todo.id);
      expect(await storedRows(workspace, "task_change", moved.id)).toBe(
        earlierWrites + 1,
      );
    }
    expect(
      (await readTask(workspace, workspace.admin, elsewhere.id)).version,
    ).toBe(1);
    const events = await eventsAfter(workspace, from, "task.*,status.*");
    expect(
      events
        .filter((event) => event.type !== "status.updated")
        .map((event) => [event.type, event.subject.id]),
    ).toEqual([
      ["task.updated", first.id],
      ["task.updated", second.id],
      ["status.deleted", review.id],
    ]);
    expect(events[0]).toMatchObject({
      data: { previous: { statusId: review.id } },
    });
  });

  test("a delete that moves the last open blockers and children into a resolved status sends task.unblocked and task.children_resolved once", async () => {
    const workspace = await setUpWorkspace();
    const project = await createProject(workspace, workspace.admin, "ENG");
    const review = Status.parse(
      (
        await createStatus(workspace, "ENG", {
          name: "Review",
          type: "started",
          color: "#f2994a",
        })
      ).body,
    );
    const done = await named(workspace, "ENG", "Done");
    const create = (title: string, fields: Record<string, unknown> = {}) =>
      newTask(workspace, workspace.admin, {
        projectId: project.id,
        title,
        ...fields,
      });
    const parent = await create("Parent");
    const api = await create("API", {
      parentId: parent.id,
      statusId: review.id,
    });
    const button = await create("Button", {
      parentId: parent.id,
      statusId: review.id,
    });
    const integration = await create("Integration test");
    for (const blocker of [api, button]) {
      const sent = await send(
        workspace.app,
        "POST",
        `/api/v1/tasks/${integration.id}/dependencies`,
        { as: workspace.admin, body: { blockerId: blocker.id } },
      );
      expect(sent.status).toBe(201);
    }
    const from = await lastSeq(workspace);
    expect((await deleteStatus(workspace, review.id, done.id)).status).toBe(
      204,
    );
    const events = await eventsAfter(workspace, from, "task.*");
    expect(
      events
        .filter((event) => event.type !== "task.updated")
        .map((event) => [event.type, event.taskId]),
    ).toEqual([
      ["task.unblocked", integration.id],
      ["task.children_resolved", parent.id],
    ]);
    expect(
      (await readTask(workspace, workspace.admin, integration.id)).isBlocked,
    ).toBe(false);
  });

  test("the last status of a type stays, except for triage", async () => {
    const workspace = await setUpWorkspace();
    await createProject(workspace, workspace.admin, "ENG");
    const started = await named(workspace, "ENG", "In Progress");
    const todo = await named(workspace, "ENG", "Todo");
    const refused = await deleteStatus(workspace, started.id, todo.id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      type: "urn:resolay:problem:last-status-of-type",
    });
    await createStatus(workspace, "ENG", {
      name: "Review",
      type: "started",
      color: "#f2994a",
    });
    expect((await deleteStatus(workspace, started.id, todo.id)).status).toBe(
      204,
    );
    const triage = Status.parse(
      (
        await createStatus(workspace, "ENG", {
          name: "Triage",
          type: "triage",
          color: "#fc7840",
          position: 0,
        })
      ).body,
    );
    expect((await deleteStatus(workspace, triage.id, todo.id)).status).toBe(
      204,
    );
    expect(await order(workspace, "ENG")).toEqual([
      "0:Backlog",
      "1:Todo",
      "2:Done",
      "3:Canceled",
      "4:Review",
    ]);
  });

  test("status writes append events that carry the project and the previous values", async () => {
    const workspace = await setUpWorkspace();
    const project = await createProject(workspace, workspace.admin, "ENG");
    const before = await send(workspace.app, "GET", "/api/v1/events", {
      as: workspace.admin,
    });
    const after = EventsPage.parse(before.body).lastSeq;
    const review = Status.parse(
      (
        await createStatus(workspace, "ENG", {
          name: "Review",
          type: "started",
          color: "#f2994a",
          position: 4,
        })
      ).body,
    );
    const backlog = await named(workspace, "ENG", "Backlog");
    await deleteStatus(workspace, review.id, backlog.id);
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/events?after=${after}`,
      { as: workspace.admin },
    );
    const appended = EventsPage.parse(sent.body).data;
    expect(appended.every((event) => event.projectId === project.id)).toBe(
      true,
    );
    expect(
      appended.map((event) => [
        event.type,
        "object" in event.data && "name" in event.data.object
          ? event.data.object.name
          : null,
        "previous" in event.data ? event.data.previous : null,
      ]),
    ).toEqual([
      ["status.created", "Review", null],
      ["status.updated", "Canceled", { position: 4 }],
      ["status.deleted", "Review", null],
      ["status.updated", "Canceled", { position: 5 }],
    ]);
  });

  test("status routes hide the status from non-members and refuse plain members", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    const todo = await named(workspace, "ENG", "Todo");
    const backlog = await named(workspace, "ENG", "Backlog");
    for (const [as, expected] of [
      [noah.credentials, 404],
      [mia.credentials, 403],
    ] as const) {
      const patched = await send(
        workspace.app,
        "PATCH",
        `/api/v1/statuses/${todo.id}`,
        { as, body: { name: "To do" } },
      );
      expect(patched.status).toBe(expected);
      const deleted = await send(
        workspace.app,
        "DELETE",
        `/api/v1/statuses/${todo.id}?moveTo=${backlog.id}`,
        { as },
      );
      expect(deleted.status).toBe(expected);
    }
    expect(await statuses(workspace, "ENG", mia.credentials)).toHaveLength(5);
  });
});
