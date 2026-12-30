import { type ProblemSlug, problemStatus, problemType } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { adminWhoIsNotAnOwner } from "./admin-not-owner.ts";
import { runAdminCommand } from "./admin-run.ts";
import { type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  changeVisibility,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  act,
  commentOn,
  link,
  newTask,
  patchTask,
  person,
  postTask,
  readTask,
  refused,
  unlink,
  written,
} from "./task-fixtures.ts";

function setVisibility(
  { pool }: Workspace,
  id: string,
  visibility: "private" | "public",
) {
  return pool.query("UPDATE project SET visibility = $1 WHERE id = $2", [
    visibility,
    id,
  ]);
}

async function openTeam() {
  const workspace = await setUpWorkspace();
  const lead = await person(workspace, "lead");
  const noah = await person(workspace, "noah");
  const vera = await person(workspace, "vera");
  const ops = await createProject(workspace, lead.credentials, "OPS");
  const own = await createProject(workspace, noah.credentials, "OWN");
  const task = (as: typeof lead, projectId: string, title: string) =>
    newTask(workspace, as.credentials, { projectId, title });
  const shared = await task(lead, ops.id, "Shared");
  const blocker = await task(lead, ops.id, "Blocker");
  await setVisibility(workspace, ops.id, "public");
  return { workspace, lead, noah, vera, ops, own, shared, blocker, task };
}

function slugOf({ status, body }: Sent) {
  return [status, (body as { type?: string } | null)?.type];
}

const answer = (slug: ProblemSlug) => [problemStatus(slug), problemType(slug)];

function subscribersOf({ pool }: Workspace, taskId: string) {
  return pool
    .query<{ user_id: string }>(
      "SELECT user_id FROM task_subscriber WHERE task_id = $1",
      [taskId],
    )
    .then(({ rows }) => rows.map((row) => row.user_id));
}

test("a write that depends on a public team waits for the change to private and is refused, and the same write is accepted while the team is public", async () => {
  const { workspace, lead, noah, vera, ops, own, shared, blocker, task } =
    await openTeam();
  const created = async (path: string, body: unknown, by = lead) => {
    const sent = await send(workspace.app, "POST", `/api/v1/${path}`, {
      as: by.credentials,
      body,
    });
    expect(sent.status, sent.text).toBe(201);
    return (sent.body as { id: string }).id;
  };
  const outcome = await created("outcomes", {
    name: "Keys",
    leadTeamId: ops.id,
  });
  const view = await created("view-preferences", {
    type: "workspace",
    viewType: "allTasks",
    team: "OPS",
    preferences: { layout: "board" },
  });
  const personalView = { name: "Mine", teamId: ops.id };
  const savedView = await created("views", personalView, noah);
  const mine = await task(noah, own.id, "Mine");
  const child = await task(noah, own.id, "Child");
  const moving = await task(noah, own.id, "Moving");
  const leaving = await task(noah, ops.id, "Leaving");
  const linked = await task(noah, own.id, "Linked");
  expect(
    (await link(workspace, noah.credentials, linked.id, blocker.id)).status,
  ).toBe(201);
  const noted = await commentOn(workspace, noah.credentials, shared.id, "One");
  const dropped = await commentOn(workspace, noah.credentials, shared.id, "2");
  const at = `tasks/${shared.id}`;
  const writes: [
    who: typeof lead,
    method: string,
    path: string,
    body?: unknown,
    refusal?: ProblemSlug,
  ][] = [
    [noah, "POST", "tasks", { projectId: ops.id, title: "New" }],
    [noah, "PATCH", at, { title: "Renamed" }],
    [noah, "POST", `${at}/archive`],
    [noah, "POST", `${at}/restore`],
    [noah, "PATCH", `tasks/${moving.id}`, { projectId: ops.id }],
    [noah, "PATCH", `tasks/${leaving.id}`, { projectId: own.id }],
    [noah, "PATCH", `tasks/${child.id}`, { parentId: shared.id }],
    [noah, "PATCH", `tasks/${mine.id}`, { blockedBy: [shared.id] }],
    [noah, "PATCH", `tasks/${mine.id}`, { removeBlockedBy: [shared.id] }],
    [
      noah,
      "POST",
      "tasks",
      { projectId: own.id, title: "Under", parentId: shared.id },
    ],
    [
      noah,
      "POST",
      "tasks",
      { projectId: own.id, title: "After", blockedBy: [shared.id] },
    ],
    [noah, "POST", `tasks/${mine.id}/dependencies`, { blockerId: blocker.id }],
    [noah, "DELETE", `tasks/${linked.id}/dependencies/${blocker.id}`],
    [noah, "POST", `${at}/comments`, { body: "Three" }],
    [noah, "PATCH", `comments/${noted.id}`, { body: "Edited" }],
    [noah, "DELETE", `comments/${dropped.id}`],
    [noah, "PUT", `${at}/subscribers/me`],
    [noah, "DELETE", `${at}/subscribers/me`],
    [noah, "POST", "outcomes", { name: "Doors", leadTeamId: ops.id }],
    [noah, "PATCH", `outcomes/${outcome}`, { description: "All of them" }],
    [noah, "PATCH", at, { outcomeId: outcome }],
    [noah, "PATCH", at, { outcomeId: null }],
    [noah, "POST", `outcomes/${outcome}/archive`],
    [noah, "POST", `outcomes/${outcome}/restore`],
    [noah, "POST", "views", personalView],
    [noah, "PATCH", `views/${savedView}`, { name: "Renamed" }],
    [noah, "DELETE", `views/${savedView}`],
    [noah, "POST", "favorites", { type: "team", id: ops.id }],
    [
      noah,
      "PATCH",
      `view-preferences/${view}`,
      { preferences: { layout: "list" } },
    ],
    [
      noah,
      "POST",
      "view-preferences",
      {
        type: "workspace",
        viewType: "allTasks",
        team: "OPS",
        preferences: { layout: "board" },
      },
    ],
    [
      lead,
      "POST",
      "tasks",
      { projectId: ops.id, title: "For", assigneeId: vera.id },
      "actor-not-member",
    ],
    [lead, "PATCH", at, { assigneeId: vera.id }, "actor-not-member"],
    [lead, "PATCH", at, { delegateId: noah.id }, "actor-not-member"],
    [
      lead,
      "PUT",
      `${at}/subscribers/${vera.id}`,
      undefined,
      "actor-not-member",
    ],
    [
      lead,
      "PATCH",
      `outcomes/${outcome}`,
      { leadId: vera.id },
      "actor-not-member",
    ],
    [noah, "POST", "teams/OPS/join"],
  ];
  const request = ([who, method, path, body]: (typeof writes)[number]) =>
    send(workspace.app, method, `/api/v1/${path}`, {
      as: who.credentials,
      ...(body === undefined ? {} : { body }),
    });
  for (const write of writes) {
    const [, method, path, body, refusal = "not-found"] = write;
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(sql`SELECT FROM project WHERE id = ${ops.id} FOR UPDATE`),
      request: () => request(write),
      beforeCommit: (tx) =>
        tx.execute(
          sql`UPDATE project SET visibility = 'private' WHERE id = ${ops.id}`,
        ),
    });
    expect(slugOf(sent), `${method} ${path} ${JSON.stringify(body)}`).toEqual(
      answer(refusal),
    );
    await setVisibility(workspace, ops.id, "public");
  }
  for (const write of writes) {
    const [, method, path, body] = write;
    const sent = await request(write);
    expect(
      sent.status,
      `${method} ${path} ${JSON.stringify(body)} ${sent.text}`,
    ).toBeLessThan(300);
  }
}, 120_000);

test("an admin who is not an owner writes in a team they have not joined only while it is public, also when they stop being an owner during the write", async () => {
  const { workspace, lead, ops, shared, blocker } = await openTeam();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const olga = await addUser(workspace, "olga", "admin");
  const mine = await createProject(workspace, ada.credentials, "ADA");
  const own = await newTask(workspace, ada.credentials, {
    projectId: mine.id,
    title: "Own",
  });
  const outcome = await send(workspace.app, "POST", "/api/v1/outcomes", {
    as: lead.credentials,
    body: { name: "Keys", leadTeamId: ops.id },
  });
  const { id: outcomeId } = outcome.body as { id: string };
  const at = `tasks/${shared.id}`;
  const writes: [method: string, path: string, body?: unknown][] = [
    ["POST", "tasks", { projectId: ops.id, title: "New" }],
    ["PATCH", at, { title: "Renamed" }],
    ["POST", `${at}/comments`, { body: "Noted" }],
    ["PUT", `${at}/subscribers/me`],
    ["POST", `tasks/${own.id}/dependencies`, { blockerId: blocker.id }],
    ["PATCH", `tasks/${own.id}`, { parentId: shared.id }],
    ["PATCH", `outcomes/${outcomeId}`, { description: "All of them" }],
    ["POST", `outcomes/${outcomeId}/archive`],
    ["POST", `${at}/archive`],
    ["PATCH", `tasks/${own.id}`, { projectId: ops.id }],
  ];
  const statuses = async () => {
    const sent: number[] = [];
    for (const [method, path, body] of writes) {
      const { status } = await send(workspace.app, method, `/api/v1/${path}`, {
        as: ada.credentials,
        ...(body === undefined ? {} : { body }),
      });
      sent.push(status);
    }
    return sent;
  };
  const demotedWhileWriting = (title: string) =>
    requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET owner = false WHERE actor_id = ${olga.id}`,
        ),
      request: () =>
        postTask(workspace, olga.credentials, { projectId: ops.id, title }),
    });
  await setVisibility(workspace, ops.id, "private");
  expect(await statuses()).toEqual(writes.map(() => 404));
  refused(await demotedWhileWriting("Private"), "not-found");
  await workspace.pool.query(
    "UPDATE app_user SET owner = true WHERE actor_id = $1",
    [olga.id],
  );
  await setVisibility(workspace, ops.id, "public");
  written(await demotedWhileWriting("Public"), 201);
  expect(await statuses()).toEqual([
    201, 200, 201, 204, 201, 200, 200, 200, 200, 200,
  ]);
}, 30_000);

test("a change to private returns a delegation to a person who has not joined that came first, and refuses one that comes later", async () => {
  for (const delegationFirst of [true, false]) {
    const { workspace, lead, vera, shared } = await openTeam();
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const delegate = () =>
      patchTask(workspace, lead.credentials, shared.id, {
        delegateId: vera.id,
      });
    const close = () =>
      changeVisibility(workspace, lead.credentials, "OPS", "private");
    const [first, second] = delegationFirst
      ? await runInLockOrder(workspace, head, delegate, close)
      : await runInLockOrder(workspace, head, close, delegate);
    expect(first.status, first.text).toBe(200);
    if (delegationFirst) expect(second.status, second.text).toBe(200);
    else refused(second, "actor-not-member");
    expect(
      await readTask(workspace, lead.credentials, shared.id),
    ).toMatchObject({ delegateId: null, version: delegationFirst ? 3 : 1 });
  }
}, 30_000);

test("a change of the visibility holds the caller's role in the team until it commits", async () => {
  const { workspace, lead, vera, ops, shared } = await openTeam();
  written(
    await patchTask(workspace, lead.credentials, shared.id, {
      delegateId: vera.id,
    }),
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [shared.id]);
  const change = changeVisibility(
    workspace,
    lead.credentials,
    "OPS",
    "private",
  );
  settledBeforeTeardown(change);
  await untilWaitingOnALock(workspace, {
    waiters: [change],
    blockedBy: gate.pid,
  });
  await expect(
    workspace.pool.query(
      "SELECT FROM project_member WHERE project_id = $1 AND actor_id = $2 FOR NO KEY UPDATE NOWAIT",
      [ops.id, lead.id],
    ),
  ).rejects.toMatchObject({ code: "55P03" });
  await gate.end("COMMIT");
  expect((await change).status).toBe(200);
}, 30_000);

test("a change to private that returns a task of an owner who unsubscribed and a break-glass transfer to that owner both finish, whichever comes first", async () => {
  for (const closeFirst of [true, false]) {
    const { workspace, lead, shared } = await openTeam();
    const mia = await addUser(workspace, "mia", "admin", "mia@example.test");
    written(
      await patchTask(workspace, lead.credentials, shared.id, {
        delegateId: mia.id,
      }),
    );
    await act(
      workspace,
      mia.credentials,
      "DELETE",
      `/api/v1/tasks/${shared.id}/subscribers/me`,
    );
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const close = () =>
      changeVisibility(workspace, lead.credentials, "OPS", "private").then(
        ({ status }) => status,
      );
    const transfer = () => changes["break-glass transfer"](workspace);
    expect(
      closeFirst
        ? await runInLockOrder(workspace, head, close, transfer)
        : await runInLockOrder(workspace, head, transfer, close),
    ).toEqual([200, 200]);
    expect(
      await readTask(workspace, lead.credentials, shared.id),
    ).toMatchObject({ delegateId: null });
  }
}, 30_000);

test("a change to private holds the account of a person who gets a delegation while it waits, and returns that task", async () => {
  const { workspace, lead, vera, shared } = await openTeam();
  const graph = await heldTransaction(workspace);
  await graph.query("SELECT pg_advisory_xact_lock(1, 0)");
  const change = changeVisibility(
    workspace,
    lead.credentials,
    "OPS",
    "private",
  );
  settledBeforeTeardown(change);
  await untilWaitingOnALock(workspace, {
    waiters: [change],
    blockedBy: graph.pid,
  });
  written(
    await patchTask(workspace, lead.credentials, shared.id, {
      delegateId: vera.id,
    }),
  );
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  await graph.end("COMMIT");
  await untilWaitingOnALock(workspace, {
    waiters: [change],
    blockedBy: head.pid,
  });
  await expect(
    workspace.pool.query(
      "SELECT FROM app_user WHERE actor_id = $1 FOR UPDATE NOWAIT",
      [vera.id],
    ),
  ).rejects.toMatchObject({ code: "55P03" });
  await head.end("COMMIT");
  expect((await change).status).toBe(200);
  expect(await readTask(workspace, lead.credentials, shared.id)).toMatchObject({
    delegateId: null,
  });
}, 30_000);

test("a team owner whose suspension commits while a change of the team waits gets 404, as for a task, and changes nothing", async () => {
  const manage: ((
    team: Awaited<ReturnType<typeof openTeam>>,
  ) => Promise<Sent>)[] = [
    ({ workspace, lead }) =>
      changeVisibility(workspace, lead.credentials, "OPS", "private"),
    ({ workspace, lead }) =>
      send(workspace.app, "PATCH", "/api/v1/teams/OPS", {
        as: lead.credentials,
        body: { name: "Renamed" },
      }),
    ({ workspace, lead, shared }) =>
      patchTask(workspace, lead.credentials, shared.id, { title: "Renamed" }),
  ];
  for (const request of manage) {
    const team = await openTeam();
    const { workspace, lead, ops, shared } = team;
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const [suspended, sent] = await runInLockOrder<number | Sent>(
      workspace,
      head,
      () => changes.suspension(workspace, lead.id),
      () => request(team),
    );
    expect(suspended).toBe(200);
    expect(slugOf(sent as Sent)).toEqual(answer("not-found"));
    const { rows } = await workspace.pool.query(
      "SELECT p.name, p.visibility, t.title FROM project p JOIN task t ON t.project_id = p.id WHERE t.id = $1",
      [shared.id],
    );
    expect(rows).toEqual([
      { name: ops.name, visibility: "public", title: "Shared" },
    ]);
  }
}, 60_000);

test("a public team takes any active person as assignee, delegate, lead, subscriber and mention, and a private team only its members", async () => {
  const { workspace, lead, vera, ops, shared } = await openTeam();
  const bot = await addAgent(workspace, "bot");
  const gone = await person(workspace, "gone");
  await act(workspace, workspace.admin, "PATCH", `/api/v1/users/${gone.id}`, {
    deactivated: true,
  });
  const outcome = await send(workspace.app, "POST", "/api/v1/outcomes", {
    as: lead.credentials,
    body: { name: "Keys", leadTeamId: ops.id },
  });
  const { id: outcomeId } = outcome.body as { id: string };
  const naming = async (id: string) => {
    const as = lead.credentials;
    const sent = [
      await postTask(workspace, as, {
        projectId: ops.id,
        title: "For",
        assigneeId: id,
      }),
      await patchTask(workspace, as, shared.id, { assigneeId: id }),
      await patchTask(workspace, as, shared.id, {
        assigneeId: lead.id,
        delegateId: id,
      }),
      await send(workspace.app, "PATCH", `/api/v1/outcomes/${outcomeId}`, {
        as,
        body: { leadId: id },
      }),
    ];
    return sent.map(slugOf);
  };
  const notMember = answer("actor-not-member");
  const taken = [[201, undefined], ...Array(3).fill([200, undefined])];
  const none = Array(4).fill(notMember);
  expect(await naming(bot.id)).toEqual(none);
  expect(await naming(gone.id)).toEqual(none);
  expect(await naming(vera.id)).toEqual(taken);

  const mentioning = async () => {
    const task = await newTask(workspace, lead.credentials, {
      projectId: ops.id,
      title: "Mentions",
    });
    await commentOn(workspace, lead.credentials, task.id, "See this @vera");
    return subscribersOf(workspace, task.id);
  };
  expect(await mentioning()).toContain(vera.id);
  written(
    await patchTask(workspace, lead.credentials, shared.id, {
      delegateId: null,
    }),
  );
  await setVisibility(workspace, ops.id, "private");
  expect(await naming(vera.id)).toEqual(none);
  expect(await mentioning()).not.toContain(vera.id);
}, 30_000);

test("a move into a public team clears an assignee and a delegate who have not joined it, and keeps only a person whom the request names", async () => {
  const { workspace, noah, vera, ops, own } = await openTeam();
  await setMember(workspace, "OWN", vera.id, "member", noah.credentials);
  const family = async () => {
    const parent = await newTask(workspace, noah.credentials, {
      projectId: own.id,
      title: "Parent",
      assigneeId: vera.id,
      delegateId: noah.id,
    });
    const child = await newTask(workspace, noah.credentials, {
      projectId: own.id,
      title: "Child",
      parentId: parent.id,
      assigneeId: vera.id,
    });
    return { parent, child };
  };
  const moved = async (named: object) => {
    const { parent, child } = await family();
    written(
      await patchTask(workspace, noah.credentials, parent.id, {
        projectId: ops.id,
        ...named,
      }),
    );
    const read = (id: string) => readTask(workspace, noah.credentials, id);
    return Promise.all([read(parent.id), read(child.id)]);
  };
  const cleared = { projectId: ops.id, assigneeId: null, delegateId: null };
  expect(await moved({})).toMatchObject([cleared, cleared]);
  expect(await moved({ assigneeId: vera.id })).toMatchObject([
    { ...cleared, assigneeId: vera.id },
    cleared,
  ]);
}, 30_000);

test.each(["create", "link", "unlink"])(
  "a member who sends a %s while their removal commits gets 404",
  async (kind) => {
    const { workspace, noah, lead, ops, shared, blocker, task } =
      await openTeam();
    await setVisibility(workspace, ops.id, "private");
    await setMember(workspace, "OPS", noah.id, "member", lead.credentials);
    const as = noah.credentials;
    const linked = await task(lead, ops.id, "Linked");
    expect((await link(workspace, as, linked.id, blocker.id)).status).toBe(201);
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const [removal, write] = await runInLockOrder(
      workspace,
      head,
      () =>
        send(workspace.app, "DELETE", `/api/v1/teams/OPS/members/${noah.id}`, {
          as: lead.credentials,
        }),
      () =>
        kind === "create"
          ? postTask(workspace, as, { projectId: ops.id, title: "Late" })
          : kind === "link"
            ? link(workspace, as, shared.id, blocker.id)
            : unlink(workspace, as, linked.id, blocker.id),
    );
    expect(removal.status).toBe(204);
    refused(write, "not-found");
  },
  30_000,
);

test("a key change waits for a task that already holds the public team and has no number yet", async () => {
  const { workspace, lead, noah, ops } = await openTeam();
  const label = await send(workspace.app, "POST", "/api/v1/labels", {
    as: lead.credentials,
    body: { name: "Work", color: "#eb5757", projectId: ops.id },
  });
  const { id: labelId } = label.body as { id: string };
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM label WHERE id = $1 FOR UPDATE", [labelId]);
  const [created, changed] = await runInLockOrder(
    workspace,
    gate,
    () =>
      postTask(workspace, noah.credentials, {
        projectId: ops.id,
        title: "New",
        labelIds: [labelId],
      }),
    () =>
      send(workspace.app, "PATCH", "/api/v1/teams/OPS", {
        as: lead.credentials,
        body: { key: "OPT" },
      }),
  );
  expect(written(created, 201).task.identifier).toBe("OPS-3");
  expect(changed.status).toBe(200);
}, 30_000);

test.each(["public", "private"] as const)(
  "a comment on a task that moves to a %s team meanwhile answers for the new team",
  async (visibility) => {
    const { workspace, lead, noah, shared } = await openTeam();
    const next = await createProject(workspace, lead.credentials, "NEXT");
    await setVisibility(workspace, next.id, visibility);
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const [moved, commented] = await runInLockOrder(
      workspace,
      head,
      () =>
        patchTask(workspace, lead.credentials, shared.id, {
          projectId: next.id,
        }),
      () =>
        send(workspace.app, "POST", `/api/v1/tasks/${shared.id}/comments`, {
          as: noah.credentials,
          body: { body: "Meanwhile" },
        }),
    );
    expect(moved.status).toBe(200);
    expect(commented.status).toBe(visibility === "public" ? 201 : 404);
    const { rows } = await workspace.pool.query(
      "SELECT project_id FROM event WHERE type = 'comment.created'",
    );
    expect(rows).toEqual(
      visibility === "public" ? [{ project_id: next.id }] : [],
    );
  },
  30_000,
);

test("a comment on a task that moved meanwhile holds the new team until it is written", async () => {
  const { workspace, lead, noah, shared } = await openTeam();
  const next = await createProject(workspace, lead.credentials, "NEXT");
  await setVisibility(workspace, next.id, "public");
  const lockHead = "SELECT FROM event_log_head FOR UPDATE";
  const [first, second] = [
    await heldTransaction(workspace),
    await heldTransaction(workspace),
  ];
  await first.query(lockHead);
  const move = patchTask(workspace, lead.credentials, shared.id, {
    projectId: next.id,
  });
  settledBeforeTeardown(move);
  await untilWaitingOnALock(workspace, { waiters: [move] });
  const held = second.query(lockHead);
  settledBeforeTeardown(held);
  await untilWaitingOnALock(workspace, { waiters: [move, held], atLeast: 2 });
  const comment = send(
    workspace.app,
    "POST",
    `/api/v1/tasks/${shared.id}/comments`,
    { as: noah.credentials, body: { body: "Meanwhile" } },
  );
  settledBeforeTeardown(comment);
  await untilWaitingOnALock(workspace, {
    waiters: [move, held, comment],
    atLeast: 3,
  });
  await first.end("COMMIT");
  written(await move);
  await held;
  await untilWaitingOnALock(workspace, {
    waiters: [comment],
    blockedBy: second.pid,
  });
  await expect(
    workspace.pool.query(
      "SELECT FROM project WHERE id = $1 FOR UPDATE NOWAIT",
      [next.id],
    ),
  ).rejects.toMatchObject({ code: "55P03" });
  await second.end("COMMIT");
  expect((await comment).status).toBe(201);
}, 30_000);

const changes = {
  suspension: (workspace: Workspace, id: string) =>
    send(workspace.app, "PATCH", `/api/v1/users/${id}`, {
      as: workspace.admin,
      body: { deactivated: true },
    }).then(({ status }) => status),
  "key change": (workspace: Workspace) =>
    send(workspace.app, "PATCH", "/api/v1/teams/OPS", {
      as: workspace.admin,
      body: { key: "OPT" },
    }).then(({ status }) => status),
  "break-glass transfer": (workspace: Workspace) =>
    runAdminCommand(workspace.url, [
      "transfer-break-glass",
      "--to",
      "mia@example.test",
    ]).then(() => 200),
};

test("a request to join waits for a change to public and is then accepted", async () => {
  const { workspace, noah, ops } = await openTeam();
  await setVisibility(workspace, ops.id, "private");
  const joined = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`SELECT FROM project WHERE id = ${ops.id} FOR UPDATE`),
    request: () =>
      send(workspace.app, "POST", "/api/v1/teams/OPS/join", {
        as: noah.credentials,
      }),
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE project SET visibility = 'public' WHERE id = ${ops.id}`,
      ),
  });
  expect(joined.status, joined.text).toBe(204);
}, 30_000);

test("a mention names the people who had the handle when the write began", async () => {
  const { workspace, lead, noah, vera, ops } = await openTeam();
  const label = await send(workspace.app, "POST", "/api/v1/labels", {
    as: lead.credentials,
    body: { name: "Work", color: "#eb5757", projectId: ops.id },
  });
  const { id: labelId } = label.body as { id: string };
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM label WHERE id = $1 FOR UPDATE", [labelId]);
  const creation = postTask(workspace, noah.credentials, {
    projectId: ops.id,
    title: "New",
    description: "@vera @late",
    labelIds: [labelId],
  });
  settledBeforeTeardown(creation);
  await untilWaitingOnALock(workspace, {
    waiters: [creation],
    blockedBy: gate.pid,
  });
  const late = await addUser(workspace, "late");
  await gate.end("COMMIT");
  const { task } = written(await creation, 201);
  const subscribers = await subscribersOf(workspace, task.id);
  expect(subscribers).toContain(vera.id);
  expect(subscribers).not.toContain(late.id);
}, 30_000);

test("a suspension waits for a write by a member whose membership ends during the write", async () => {
  const { workspace, lead, noah, ops, shared } = await openTeam();
  await setMember(workspace, "OPS", noah.id, "member", lead.credentials);
  const removal = await heldTransaction(workspace);
  await removal.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [ops.id, noah.id],
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [shared.id]);
  const write = patchTask(workspace, noah.credentials, shared.id, {
    title: "Renamed",
  });
  settledBeforeTeardown(write);
  await untilWaitingOnALock(workspace, {
    waiters: [write],
    blockedBy: removal.pid,
  });
  await removal.end("COMMIT");
  await untilWaitingOnALock(workspace, {
    waiters: [write],
    blockedBy: gate.pid,
  });
  const suspension = changes.suspension(workspace, noah.id);
  settledBeforeTeardown(suspension);
  await untilWaitingOnALock(workspace, {
    waiters: [write, suspension],
    atLeast: 2,
  });
  await gate.end("COMMIT");
  expect(written(await write).task.title).toBe("Renamed");
  expect(await suspension).toBe(200);
}, 30_000);

test("a repeated request with a token answers 404 when the account stops being an admin meanwhile", async () => {
  const { workspace, ops } = await openTeam();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const token = await personalToken(workspace, ada.credentials, [
    "tasks:write",
    "admin",
  ]);
  const create = () =>
    send(workspace.app, "POST", "/api/v1/tasks", {
      as: token,
      headers: { "Idempotency-Key": "once" },
      body: { projectId: ops.id, title: "New" },
    });
  expect((await create()).status).toBe(201);
  expect((await create()).status).toBe(201);
  const repeated = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(sql`LOCK TABLE idempotency_key IN ACCESS EXCLUSIVE MODE`),
    request: create,
    beforeCommit: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ada.id}`,
      ),
  });
  expect(slugOf(repeated)).toEqual(answer("not-found"));
}, 30_000);

test("a favorite of a public team added with an admin's token answers 404 when the account stops being an admin meanwhile", async () => {
  const { workspace, ops } = await openTeam();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const token = await personalToken(workspace, ada.credentials, [
    "tasks:write",
    "admin",
  ]);
  const add = () =>
    send(workspace.app, "POST", "/api/v1/favorites", {
      as: token,
      body: { type: "team", id: ops.id },
    });
  const refusal = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ada.id}`,
      ),
    request: add,
  });
  expect(slugOf(refusal)).toEqual(answer("not-found"));
  await workspace.pool.query(
    "UPDATE app_user SET role = 'admin' WHERE actor_id = $1",
    [ada.id],
  );
  expect((await add()).status).toBe(201);
}, 30_000);

async function naming() {
  const team = await openTeam();
  const { workspace, noah, vera, ops, shared } = team;
  await joinAsOwner(workspace, ops.key);
  const mia = await person(workspace, "mia");
  const as = noah.credentials;
  const mention = "@mia";
  const writes = {
    "creation of a task": () =>
      postTask(workspace, as, {
        projectId: ops.id,
        title: "New",
        description: mention,
        assigneeId: vera.id,
      }),
    "hand-off": () =>
      patchTask(workspace, as, shared.id, {
        delegateId: vera.id,
        handoffNote: mention,
      }),
    comment: () =>
      send(workspace.app, "POST", `/api/v1/tasks/${shared.id}/comments`, {
        as,
        body: { body: `${mention} @vera` },
      }),
  };
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  return { ...team, mia, writes, head };
}

const pairs = (Object.keys(changes) as (keyof typeof changes)[]).flatMap(
  (change) =>
    (["creation of a task", "hand-off", "comment"] as const).map(
      (write) => [change, write] as const,
    ),
);

test.each(pairs)(
  "a %s and a %s by a person who has not joined both finish, whichever comes first",
  async (change, write) => {
    for (const writeFirst of [true, false]) {
      const { workspace, vera, writes, head } = await naming();
      const changed = () => changes[change](workspace, vera.id);
      const wrote = () => writes[write]().then(({ status }) => status);
      const answers = writeFirst
        ? await runInLockOrder(workspace, head, wrote, changed)
        : (await runInLockOrder(workspace, head, changed, wrote)).reverse();
      const late = change === "suspension" && !writeFirst;
      const accepted = write === "hand-off" ? 200 : 201;
      expect(answers, `${writeFirst}`).toEqual([
        late && write !== "comment" ? 422 : accepted,
        200,
      ]);
      const { rows } = await workspace.pool.query(
        "SELECT id FROM task WHERE delegate_id = $1",
        [vera.id],
      );
      expect(rows).toHaveLength(
        write === "hand-off" && change !== "suspension" ? 1 : 0,
      );
    }
  },
  60_000,
);

test("writes by a person who has not joined, a suspension, a key change and a break-glass transfer finish together", async () => {
  const { workspace, vera, writes, head } = await naming();
  const running = [
    ...Object.values(writes).map((write) => write().then((s) => s.status)),
    ...Object.values(changes).map((change) => change(workspace, vera.id)),
  ];
  running.forEach(settledBeforeTeardown);
  await untilWaitingOnALock(workspace, { waiters: running, atLeast: 6 });
  await head.end("COMMIT");
  const [created, handedOff, commented, ...changed] =
    await Promise.all(running);
  expect([201, 422]).toContain(created);
  expect([200, 422]).toContain(handedOff);
  expect([commented, ...changed]).toEqual([201, 200, 200, 200]);
  const { rows } = await workspace.pool.query(
    "SELECT id FROM task WHERE delegate_id = $1",
    [vera.id],
  );
  expect(rows).toEqual([]);
}, 60_000);
