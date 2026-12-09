import type { ListedTask } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  commentOn,
  listTasks,
  newTask,
  patchTask,
  person,
  refused,
  statusIdOf,
  written,
} from "./task-fixtures.ts";

async function listed(
  workspace: Workspace,
  as: Credentials,
  query: string,
): Promise<string[]> {
  return (await listTasks(workspace, as, query)).data
    .map((row) => row.identifier)
    .sort();
}

const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));

async function team() {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, workspace.admin, "ENG");
  const ops = await createProject(workspace, workspace.admin, "OPS");
  for (const key of ["ENG", "OPS"]) {
    await setMember(workspace, key, alice.id);
    await setMember(workspace, key, bob.id);
  }
  const leave = async (key: string, leaver: string) => {
    const sent = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/${key}/members/${leaver}`,
      { as: workspace.admin },
    );
    expect(sent.status, JSON.stringify(sent.body)).toBe(204);
  };
  return { workspace, alice, bob, eng, ops, leave };
}

async function backdateTask(workspace: Workspace, taskId: string, at: Date) {
  await workspace.pool.query("UPDATE task SET created_at = $2 WHERE id = $1", [
    taskId,
    at,
  ]);
  await workspace.pool.query(
    "UPDATE task_change SET created_at = $2 WHERE task_id = $1 AND changes -> 'statusId' ->> 'from' IS NULL",
    [taskId, at],
  );
}

async function backdateChange(workspace: Workspace, write: Sent, at: Date) {
  const { change } = written(write);
  expect(change).not.toBeNull();
  await workspace.pool.query(
    "UPDATE task_change SET created_at = $2 WHERE id = $1",
    [change?.change.id, at],
  );
}

async function backdateComment(workspace: Workspace, id: string, at: Date) {
  await workspace.pool.query(
    "UPDATE comment SET created_at = $2 WHERE id = $1",
    [id, at],
  );
}

describe("GET /api/v1/tasks?creator=", () => {
  test("creator=me and creator=<actor ID> keep the tasks that actor created, in the projects the caller can still see", async () => {
    const { workspace, alice, bob, eng, ops, leave } = await team();
    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Alice's",
    });
    await newTask(workspace, bob.credentials, {
      projectId: eng.id,
      title: "Bob's",
    });
    await newTask(workspace, alice.credentials, {
      projectId: ops.id,
      title: "Alice's, in a project she leaves",
    });
    await leave("OPS", alice.id);

    expect(await listed(workspace, alice.credentials, "creator=me")).toEqual([
      "ENG-1",
    ]);
    expect(
      await listed(workspace, alice.credentials, `creator=${bob.id}`),
    ).toEqual(["ENG-2"]);
    expect(
      await listed(workspace, bob.credentials, `creator=${alice.id}`),
    ).toEqual(["ENG-1", "OPS-1"]);
    expect(await listed(workspace, bob.credentials, "creator=me")).toEqual([
      "ENG-2",
    ]);
    refused(
      await send(workspace.app, "GET", "/api/v1/tasks?creator=someone", {
        as: alice.credentials,
      }),
      "validation",
    );
  });
});

describe("GET /api/v1/tasks?activity=me", () => {
  test("activity=me keeps the tasks the caller created, changed or commented on, and those they are assignee or delegate of whose status anyone changed, and nothing else, not even a task whose only comment by the caller is deleted", async () => {
    const { workspace, alice, bob, eng, ops, leave } = await team();
    const asBob = bob.credentials;
    const started = await statusIdOf(workspace, "ENG", "started");
    const task = (title: string, fields: Record<string, unknown> = {}) =>
      newTask(workspace, asBob, { projectId: eng.id, title, ...fields });

    await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Created by Alice",
    });
    const changed = await task("Changed by Alice");
    written(
      await patchTask(workspace, alice.credentials, changed.identifier, {
        priority: 2,
      }),
    );
    const commented = await task("Commented on by Alice");
    await commentOn(workspace, alice.credentials, commented.identifier, "Hi.");
    const assigned = await task("Assigned to Alice, status changed by Bob", {
      assigneeId: alice.id,
    });
    written(
      await patchTask(workspace, asBob, assigned.identifier, {
        statusId: started,
      }),
    );
    const delegated = await task("Delegated to Alice, status changed by Bob", {
      assigneeId: bob.id,
      delegateId: alice.id,
    });
    written(
      await patchTask(workspace, asBob, delegated.identifier, {
        statusId: started,
      }),
    );
    const assignedButDelegated = await task(
      "Assigned to Alice and delegated to Bob, status changed by Bob",
      { assigneeId: alice.id, delegateId: bob.id },
    );
    written(
      await patchTask(workspace, asBob, assignedButDelegated.identifier, {
        statusId: started,
      }),
    );
    const assignedOtherwiseChanged = await task(
      "Assigned to Alice, priority changed by Bob",
      { assigneeId: alice.id },
    );
    written(
      await patchTask(workspace, asBob, assignedOtherwiseChanged.identifier, {
        priority: 1,
      }),
    );
    await task("Assigned to Alice, never changed", { assigneeId: alice.id });
    const bobs = await task("Bob's own, status changed and commented by Bob");
    written(
      await patchTask(workspace, asBob, bobs.identifier, { statusId: started }),
    );
    await commentOn(workspace, asBob, bobs.identifier, "Mine.");
    const formerlyAssigned = await task(
      "Assigned to Alice, then to Bob, status changed by Bob",
      { assigneeId: alice.id },
    );
    written(
      await patchTask(workspace, asBob, formerlyAssigned.identifier, {
        assigneeId: bob.id,
      }),
    );
    written(
      await patchTask(workspace, asBob, formerlyAssigned.identifier, {
        statusId: started,
      }),
    );
    const uncommented = await task("Commented on by Alice, comment deleted");
    const deleted = await commentOn(
      workspace,
      alice.credentials,
      uncommented.identifier,
      "Wrong task.",
    );
    const removal = await send(
      workspace.app,
      "DELETE",
      `/api/v1/comments/${deleted.id}`,
      { as: alice.credentials },
    );
    expect(removal.status, JSON.stringify(removal.body)).toBe(204);
    const hidden = await newTask(workspace, alice.credentials, {
      projectId: ops.id,
      title: "Commented on by Alice in a project she leaves",
    });
    await commentOn(workspace, alice.credentials, hidden.identifier, "Bye.");
    await leave("OPS", alice.id);

    const titles = (
      await listTasks(workspace, alice.credentials, "activity=me")
    ).data
      .map((row) => row.title)
      .sort();
    expect(titles).toEqual(
      [
        "Assigned to Alice and delegated to Bob, status changed by Bob",
        "Assigned to Alice, status changed by Bob",
        "Changed by Alice",
        "Commented on by Alice",
        "Created by Alice",
        "Delegated to Alice, status changed by Bob",
      ].sort(),
    );
  });

  test("myActivityAt is the time of the caller's latest kept action on the task, and comes only with activity", async () => {
    const { workspace, alice, bob, eng } = await team();
    const asAlice = alice.credentials;
    const asBob = bob.credentials;
    const started = await statusIdOf(workspace, "ENG", "started");

    const commentLatest = await newTask(workspace, asAlice, {
      projectId: eng.id,
      title: "Comment latest",
    });
    await backdateTask(workspace, commentLatest.id, minute(1));
    const lateComment = await commentOn(
      workspace,
      asAlice,
      commentLatest.identifier,
      "Later.",
    );
    await backdateComment(workspace, lateComment.id, minute(7));

    const changeLatest = await newTask(workspace, asBob, {
      projectId: eng.id,
      title: "Change latest",
    });
    await backdateChange(
      workspace,
      await patchTask(workspace, asAlice, changeLatest.identifier, {
        priority: 3,
      }),
      minute(4),
    );
    const earlyComment = await commentOn(
      workspace,
      asAlice,
      changeLatest.identifier,
      "Earlier.",
    );
    await backdateComment(workspace, earlyComment.id, minute(2));

    const statusLatest = await newTask(workspace, asBob, {
      projectId: eng.id,
      title: "Status change latest",
      assigneeId: alice.id,
    });
    const ownComment = await commentOn(
      workspace,
      asAlice,
      statusLatest.identifier,
      "Taking it.",
    );
    await backdateComment(workspace, ownComment.id, minute(3));
    await backdateChange(
      workspace,
      await patchTask(workspace, asBob, statusLatest.identifier, {
        statusId: started,
      }),
      minute(8),
    );

    const createdLatest = await newTask(workspace, asAlice, {
      projectId: eng.id,
      title: "Created latest",
    });
    await backdateTask(workspace, createdLatest.id, minute(6));
    const bobsComment = await commentOn(
      workspace,
      asBob,
      createdLatest.identifier,
      "Not Alice's.",
    );
    await backdateComment(workspace, bobsComment.id, minute(9));
    await backdateChange(
      workspace,
      await patchTask(workspace, asBob, createdLatest.identifier, {
        priority: 1,
      }),
      minute(10),
    );

    const descending = await listTasks(
      workspace,
      asAlice,
      "activity=me&sort=-myActivityAt",
    );
    expect(descending.data.map((row) => [row.title, row.myActivityAt])).toEqual(
      [
        ["Status change latest", minute(8).toISOString()],
        ["Comment latest", minute(7).toISOString()],
        ["Created latest", minute(6).toISOString()],
        ["Change latest", minute(4).toISOString()],
      ],
    );
    const ascending = await listTasks(
      workspace,
      asAlice,
      "activity=me&sort=myActivityAt",
    );
    expect(ascending.data.map((row) => row.title)).toEqual([
      "Change latest",
      "Created latest",
      "Comment latest",
      "Status change latest",
    ]);
    const withoutActivity = await listTasks(workspace, asAlice, "creator=me");
    expect(withoutActivity.data.length).toBe(2);
    for (const row of withoutActivity.data) {
      expect(row).not.toHaveProperty("myActivityAt");
    }
  });

  test("myActivityAt and -myActivityAt break ties by ID in the sort direction, and a cursor visits each task once", async () => {
    const { workspace, alice, eng } = await team();
    const ids: string[] = [];
    for (const title of ["A", "B", "C", "D", "E"]) {
      const created = await newTask(workspace, alice.credentials, {
        projectId: eng.id,
        title,
      });
      await backdateTask(workspace, created.id, minute(5));
      ids.push(created.id);
    }
    const byId = [...ids].sort();
    for (const [sort, expected] of [
      ["-myActivityAt", [...byId].reverse()],
      ["myActivityAt", byId],
    ] as const) {
      const whole = await listTasks(
        workspace,
        alice.credentials,
        `activity=me&sort=${sort}`,
      );
      expect([sort, whole.data.map((row) => row.id)]).toEqual([sort, expected]);
      const visited: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: ListedTask[]; nextCursor: string | null } =
          await listTasks(
            workspace,
            alice.credentials,
            `activity=me&sort=${sort}&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
          );
        visited.push(...page.data.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect([sort, visited]).toEqual([sort, expected]);
    }
  });

  test("sorting by myActivityAt without activity, or an activity other than me, answers 400 validation", async () => {
    const { workspace, alice, bob } = await team();
    for (const query of [
      "sort=myActivityAt",
      "sort=-myActivityAt",
      "creator=me&sort=-myActivityAt",
      `activity=${bob.id}`,
      "activity=you",
    ]) {
      const body = refused(
        await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
          as: alice.credentials,
        }),
        "validation",
      );
      expect([query, JSON.stringify(body)]).toEqual([
        query,
        expect.stringMatching(query.includes("sort") ? /\/sort/ : /activity/),
      ]);
    }
  });
});
