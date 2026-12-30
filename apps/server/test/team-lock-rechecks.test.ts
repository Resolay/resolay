import { ChatIntegration, Problem } from "@resolay/schema";
import { sql } from "drizzle-orm";
import pg from "pg";
import { expect, test } from "vitest";
import { type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  changeVisibility,
  createProject,
  joinAsOwner,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import {
  addStatus,
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  statusIdOf,
} from "./task-fixtures.ts";

const hookBody = { url: "http://127.0.0.1/hook" };
const channelBody = { target: "discord", url: "http://127.0.0.1/hook" };

test("subscribing another person to a task in a private Team waits for their removal and leaves no subscription", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "member", alice.credentials);
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Private work",
  });
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  const [removed, subscribed] = await runInLockOrder(
    workspace,
    head,
    () =>
      send(workspace.app, "DELETE", `/api/v1/teams/ENG/members/${bob.id}`, {
        as: alice.credentials,
      }),
    () =>
      send(
        workspace.app,
        "PUT",
        `/api/v1/tasks/${task.id}/subscribers/${bob.id}`,
        { as: alice.credentials },
      ),
  );
  expect(removed.status, removed.text).toBe(204);
  refused(subscribed, "actor-not-member");
  const { rows } = await workspace.pool.query(
    "SELECT user_id FROM task_subscriber WHERE task_id = $1 AND user_id = $2",
    [task.id, bob.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test("subscribing a workspace owner to a task in a private Team waits while they lose the owner role and leaves no subscription", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const olga = await addUser(workspace, "olga", "admin");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Private work",
  });
  const subscribed = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(
        sql`UPDATE app_user SET owner = false WHERE actor_id = ${olga.id}`,
      ),
    request: () =>
      send(
        workspace.app,
        "PUT",
        `/api/v1/tasks/${task.id}/subscribers/${olga.id}`,
        { as: alice.credentials },
      ),
  });
  refused(subscribed, "actor-not-member");
  const { rows } = await workspace.pool.query(
    "SELECT user_id FROM task_subscriber WHERE task_id = $1 AND user_id = $2",
    [task.id, olga.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test.each([
  [
    "joins the Team",
    (teamId: string, personId: string) =>
      sql`INSERT INTO project_member (project_id, actor_id, role) VALUES (${teamId}, ${personId}, 'member')`,
  ],
  [
    "can read the Team because it opens",
    (teamId: string) =>
      sql`UPDATE project SET visibility = 'public' WHERE id = ${teamId}`,
  ],
] as const)(
  "subscribing a person who %s only after the locks are held answers actor-not-member",
  async (_name, change) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    const task = await newTask(workspace, alice.credentials, {
      projectId: eng.id,
      title: "Private work",
    });
    const subscribe = () =>
      send(
        workspace.app,
        "PUT",
        `/api/v1/tasks/${task.id}/subscribers/${bob.id}`,
        { as: alice.credentials },
      );
    const subscribed = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(sql`SELECT FROM task WHERE id = ${task.id} FOR UPDATE`),
      request: subscribe,
      beforeCommit: (tx) => tx.execute(change(eng.id, bob.id)),
    });
    refused(subscribed, "actor-not-member");
    expect((await subscribe()).status).toBe(204);
  },
  30_000,
);

test("adding an agent to a Team waits for its suspension and refuses the membership", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bot = await addAgent(workspace, "bot");
  const ops = await createProject(workspace, alice.credentials, "OPS");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "OPS", bot.id, "member", alice.credentials);
  const opsTask = await newTask(workspace, alice.credentials, {
    projectId: ops.id,
    title: "Ops task",
    assigneeId: alice.id,
    delegateId: bot.id,
  });
  const engTask = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Eng task",
    assigneeId: alice.id,
  });
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT FROM task WHERE id = $1 FOR UPDATE", [opsTask.id]);
  const [suspended, added] = await runInLockOrder(
    workspace,
    gate,
    () =>
      send(workspace.app, "PATCH", `/api/v1/agents/${bot.id}`, {
        as: workspace.admin,
        body: { deactivated: true },
      }),
    () =>
      send(workspace.app, "PUT", `/api/v1/teams/ENG/members/${bot.id}`, {
        as: alice.credentials,
        body: { role: "member" },
      }),
  );
  expect(suspended.status, suspended.text).toBe(200);
  refused(added, "actor-not-eligible");
  const delegated = await patchTask(workspace, alice.credentials, engTask.id, {
    delegateId: bot.id,
  });
  refused(delegated, "actor-not-member");
  expect(
    await readTask(workspace, alice.credentials, engTask.id),
  ).toMatchObject({ delegateId: null });
  const { rows } = await workspace.pool.query(
    "SELECT actor_id FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [eng.id, bot.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test("removing a Team member waits when the caller is being removed and answers not-found", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const cara = await person(workspace, "cara");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  await setMember(workspace, "ENG", cara.id, "member", alice.credentials);
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  const [removedBob, removedCara] = await runInLockOrder(
    workspace,
    head,
    () =>
      send(workspace.app, "DELETE", `/api/v1/teams/ENG/members/${bob.id}`, {
        as: alice.credentials,
      }),
    () =>
      send(workspace.app, "DELETE", `/api/v1/teams/ENG/members/${cara.id}`, {
        as: bob.credentials,
      }),
  );
  expect(removedBob.status, removedBob.text).toBe(204);
  refused(removedCara, "not-found");
  const { rows } = await workspace.pool.query(
    "SELECT actor_id FROM project_member WHERE project_id = $1 ORDER BY actor_id",
    [eng.id],
  );
  expect(rows.map((row) => row.actor_id)).toEqual(
    [alice.id, cara.id].toSorted(),
  );
}, 30_000);

test("removing a Team member waits when the caller is being demoted and answers forbidden", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const cara = await person(workspace, "cara");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  await setMember(workspace, "ENG", cara.id, "member", alice.credentials);
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  const [demotedBob, removedCara] = await runInLockOrder(
    workspace,
    head,
    () =>
      send(workspace.app, "PUT", `/api/v1/teams/ENG/members/${bob.id}`, {
        as: alice.credentials,
        body: { role: "member" },
      }),
    () =>
      send(workspace.app, "DELETE", `/api/v1/teams/ENG/members/${cara.id}`, {
        as: bob.credentials,
      }),
  );
  expect(demotedBob.status, demotedBob.text).toBe(200);
  refused(removedCara, "forbidden");
  const { rows } = await workspace.pool.query(
    "SELECT actor_id FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [eng.id, cara.id],
  );
  expect(rows).toEqual([{ actor_id: cara.id }]);
}, 30_000);

test("adding a Team member waits when the caller is being removed and answers not-found", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const cara = await person(workspace, "cara");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  const [removedBob, addedCara] = await runInLockOrder(
    workspace,
    head,
    () =>
      send(workspace.app, "DELETE", `/api/v1/teams/ENG/members/${bob.id}`, {
        as: alice.credentials,
      }),
    () =>
      send(workspace.app, "PUT", `/api/v1/teams/ENG/members/${cara.id}`, {
        as: bob.credentials,
        body: { role: "member" },
      }),
  );
  expect(removedBob.status, removedBob.text).toBe(204);
  refused(addedCara, "not-found");
  const { rows } = await workspace.pool.query(
    "SELECT actor_id FROM project_member WHERE project_id = $1 AND actor_id = $2",
    [eng.id, cara.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test("member routes refuse an unknown Team without waiting for the task graph lock", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const graph = await heldTransaction(workspace);
  await graph.query("SELECT pg_advisory_xact_lock(1, 0)");
  refused(
    await send(workspace.app, "PUT", `/api/v1/teams/NOPE/members/${bob.id}`, {
      as: alice.credentials,
      body: { role: "member" },
    }),
    "not-found",
  );
  refused(
    await send(
      workspace.app,
      "DELETE",
      `/api/v1/teams/NOPE/members/${bob.id}`,
      { as: alice.credentials },
    ),
    "not-found",
  );
  await graph.end("COMMIT");
}, 30_000);

const webhookOps: [
  name: string,
  method: string,
  path: (id: string) => string,
  body?: unknown,
][] = [
  [
    "changing a Team webhook",
    "PATCH",
    (id) => `/api/v1/webhooks/${id}`,
    { description: "Updated" },
  ],
  [
    "rotating a Team webhook secret",
    "POST",
    (id) => `/api/v1/webhooks/${id}/rotate-secret`,
  ],
  ["deleting a Team webhook", "DELETE", (id) => `/api/v1/webhooks/${id}`],
];

test.each(webhookOps)(
  "%s waits when the caller loses the Team and answers not-found",
  async (_name, method, pathOf, body) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const created = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: bob.credentials,
      body: { ...hookBody, resource: "team", teamId: eng.id },
    });
    expect(created.status, created.text).toBe(201);
    const { id } = created.body as { id: string };
    const { rows: before } = await workspace.pool.query(
      "SELECT description, signing_secret FROM webhook_subscription WHERE id = $1",
      [id],
    );
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`DELETE FROM project_member WHERE project_id = ${eng.id} AND actor_id = ${bob.id}`,
        ),
      request: () =>
        send(workspace.app, method, pathOf(id), {
          as: bob.credentials,
          ...(body === undefined ? {} : { body }),
        }),
    });
    refused(sent, "not-found");
    const { rows: after } = await workspace.pool.query(
      "SELECT description, signing_secret FROM webhook_subscription WHERE id = $1",
      [id],
    );
    expect(after).toEqual(before);
  },
  30_000,
);

test("creating a Team webhook waits when the caller loses the Team and answers not-found", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  const sent = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(
        sql`DELETE FROM project_member WHERE project_id = ${eng.id} AND actor_id = ${bob.id}`,
      ),
    request: () =>
      send(workspace.app, "POST", "/api/v1/webhooks", {
        as: bob.credentials,
        body: { ...hookBody, resource: "team", teamId: eng.id },
      }),
  });
  refused(sent, "not-found");
  const { rows } = await workspace.pool.query(
    "SELECT id FROM webhook_subscription WHERE team_id = $1",
    [eng.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test.each(webhookOps)(
  "%s holds the caller's Team membership while waiting on the webhook row",
  async (_name, method, pathOf, body) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const created = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: bob.credentials,
      body: { ...hookBody, resource: "team", teamId: eng.id },
    });
    expect(created.status, created.text).toBe(201);
    const { id } = created.body as { id: string };
    const gate = await heldTransaction(workspace);
    await gate.query(
      "SELECT FROM webhook_subscription WHERE id = $1 FOR UPDATE",
      [id],
    );
    const pending = send(workspace.app, method, pathOf(id), {
      as: bob.credentials,
      ...(body === undefined ? {} : { body }),
    });
    settledBeforeTeardown(pending);
    await untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    });
    await expect(
      workspace.pool.query(
        "SELECT FROM project_member WHERE project_id = $1 AND actor_id = $2 FOR NO KEY UPDATE NOWAIT",
        [eng.id, bob.id],
      ),
    ).rejects.toMatchObject({ code: "55P03" });
    await gate.end("COMMIT");
    expect((await pending).status).toBeLessThan(300);
  },
  30_000,
);

const chatOps: [
  name: string,
  method: string,
  path: (id: string) => string,
  body?: unknown,
][] = [
  [
    "changing a Team chat channel",
    "PATCH",
    (id) => `/api/v1/chat-integrations/${id}`,
    { url: "http://127.0.0.1/moved" },
  ],
  [
    "pinging a Team chat channel",
    "POST",
    (id) => `/api/v1/chat-integrations/${id}/ping`,
  ],
  [
    "deleting a Team chat channel",
    "DELETE",
    (id) => `/api/v1/chat-integrations/${id}`,
  ],
];

test.each(chatOps)(
  "%s waits when the caller loses the Team and answers not-found",
  async (_name, method, pathOf, body) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const created = await send(
      workspace.app,
      "POST",
      "/api/v1/teams/ENG/chat-integrations",
      { as: bob.credentials, body: channelBody },
    );
    expect(created.status, created.text).toBe(201);
    const { id } = ChatIntegration.parse(created.body);
    const { rows: before } = await workspace.pool.query(
      "SELECT url_hint, (SELECT count(*)::int FROM chat_ping WHERE integration_id = $1) AS pings FROM chat_integration WHERE id = $1",
      [id],
    );
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`DELETE FROM project_member WHERE project_id = ${eng.id} AND actor_id = ${bob.id}`,
        ),
      request: () =>
        send(workspace.app, method, pathOf(id), {
          as: bob.credentials,
          ...(body === undefined ? {} : { body }),
        }),
    });
    refused(sent, "not-found");
    const { rows: after } = await workspace.pool.query(
      "SELECT url_hint, (SELECT count(*)::int FROM chat_ping WHERE integration_id = $1) AS pings FROM chat_integration WHERE id = $1",
      [id],
    );
    expect(after).toEqual(before);
  },
  30_000,
);

test("creating a Team chat channel waits when the caller loses the Team and answers not-found", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  const sent = await requestDuringChange(workspace, {
    lock: (tx) =>
      tx.execute(
        sql`DELETE FROM project_member WHERE project_id = ${eng.id} AND actor_id = ${bob.id}`,
      ),
    request: () =>
      send(workspace.app, "POST", "/api/v1/teams/ENG/chat-integrations", {
        as: bob.credentials,
        body: channelBody,
      }),
  });
  refused(sent, "not-found");
  const { rows } = await workspace.pool.query(
    "SELECT id FROM chat_integration WHERE project_id = $1",
    [eng.id],
  );
  expect(rows).toEqual([]);
}, 30_000);

test.each(chatOps)(
  "%s holds the caller's Team membership while waiting on the chat channel row",
  async (_name, method, pathOf, body) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const created = await send(
      workspace.app,
      "POST",
      "/api/v1/teams/ENG/chat-integrations",
      { as: bob.credentials, body: channelBody },
    );
    expect(created.status, created.text).toBe(201);
    const { id } = ChatIntegration.parse(created.body);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT FROM chat_integration WHERE id = $1 FOR UPDATE", [
      id,
    ]);
    const pending = send(workspace.app, method, pathOf(id), {
      as: bob.credentials,
      ...(body === undefined ? {} : { body }),
    });
    settledBeforeTeardown(pending);
    await untilWaitingOnALock(workspace, {
      waiters: [pending],
      blockedBy: gate.pid,
    });
    await expect(
      workspace.pool.query(
        "SELECT FROM project_member WHERE project_id = $1 AND actor_id = $2 FOR NO KEY UPDATE NOWAIT",
        [eng.id, bob.id],
      ),
    ).rejects.toMatchObject({ code: "55P03" });
    await gate.end("COMMIT");
    expect((await pending).status).toBeLessThan(300);
  },
  30_000,
);

test("a Team change by an agent that manages the Team waits for its suspension and answers not-found", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bot = await addAgent(workspace, "bot");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bot.id, "admin", alice.credentials);
  const token = await agentToken(workspace, bot);
  const head = await heldTransaction(workspace);
  await head.query("SELECT FROM event_log_head FOR UPDATE");
  const [suspended, renamed] = await runInLockOrder(
    workspace,
    head,
    () =>
      send(workspace.app, "PATCH", `/api/v1/agents/${bot.id}`, {
        as: workspace.admin,
        body: { deactivated: true },
      }),
    () =>
      send(workspace.app, "PATCH", "/api/v1/teams/ENG", {
        as: token,
        body: { name: "Renamed" },
      }),
  );
  expect(suspended.status, suspended.text).toBe(200);
  expect(Problem.parse(renamed.body).type).toMatch(/not-found$/);
  expect(renamed.status).toBe(404);
  const { rows } = await workspace.pool.query(
    "SELECT name FROM project WHERE id = $1",
    [eng.id],
  );
  expect(rows).toEqual([{ name: eng.name }]);
}, 30_000);

type TeamChange = [method: string, path: string, body?: unknown];

const teamChanges: [
  name: string,
  change: (workspace: Workspace, teamId: string) => Promise<TeamChange>,
][] = [
  [
    "renaming a Team",
    async () => ["PATCH", "teams/ENG", { name: "Engineering" }],
  ],
  [
    "changing the key of a Team",
    async () => ["PATCH", "teams/ENG", { key: "CORE" }],
  ],
  [
    "choosing the pull request statuses of a Team",
    async (workspace) => {
      const review = await statusIdOf(workspace, "ENG", "started");
      return ["PATCH", "teams/ENG", { pullRequestStatuses: { review } }];
    },
  ],
  [
    "changing the visibility of a Team",
    async () => ["PATCH", "teams/ENG", { visibility: "public" }],
  ],
  [
    "creating a status",
    async () => [
      "POST",
      "teams/ENG/statuses",
      { name: "Review", type: "started", color: "#f2994a" },
    ],
  ],
  [
    "changing a status",
    async (workspace) => {
      const id = await statusIdOf(workspace, "ENG", "started");
      return ["PATCH", `statuses/${id}`, { name: "Doing" }];
    },
  ],
  [
    "ordering the statuses",
    async (workspace) => {
      const id = await statusIdOf(workspace, "ENG", "canceled");
      return ["PATCH", `statuses/${id}`, { position: 0 }];
    },
  ],
  [
    "deleting a status",
    async (workspace) => {
      const { id } = await addStatus(workspace, "ENG", "Review", "started");
      const moveTo = await statusIdOf(workspace, "ENG", "unstarted");
      return ["DELETE", `statuses/${id}?moveTo=${moveTo}`];
    },
  ],
  [
    "creating a label group of a Team",
    async (_workspace, teamId) => [
      "POST",
      "label-groups",
      { name: "Area", teamId },
    ],
  ],
  [
    "changing a label group of a Team",
    async (workspace, teamId) => {
      const id = await createdLabel(workspace, "label-groups", teamId);
      return ["PATCH", `label-groups/${id}`, { name: "Area" }];
    },
  ],
  [
    "creating a label of a Team",
    async (_workspace, teamId) => [
      "POST",
      "labels",
      { name: "api", color: "#f2994a", teamId },
    ],
  ],
  [
    "changing a label of a Team",
    async (workspace, teamId) => {
      const id = await createdLabel(workspace, "labels", teamId);
      return ["PATCH", `labels/${id}`, { name: "api" }];
    },
  ],
  [
    "deleting a label of a Team",
    async (workspace, teamId) => {
      const id = await createdLabel(workspace, "labels", teamId);
      return ["DELETE", `labels/${id}`];
    },
  ],
];

async function createdLabel(
  workspace: Workspace,
  kind: "labels" | "label-groups",
  teamId: string,
): Promise<string> {
  const sent = await send(workspace.app, "POST", `/api/v1/${kind}`, {
    as: workspace.admin,
    body: {
      name: "stored",
      teamId,
      ...(kind === "labels" && { color: "#f2994a" }),
    },
  });
  expect(sent.status, sent.text).toBe(201);
  return (sent.body as { id: string }).id;
}

async function storedTeam({ pool }: Workspace) {
  const { rows } = await pool.query(
    `SELECT (SELECT jsonb_agg(to_jsonb(project) ORDER BY id) FROM project) AS teams,
            (SELECT jsonb_agg(to_jsonb(status) ORDER BY id) FROM status) AS statuses,
            (SELECT jsonb_agg(to_jsonb(chosen) ORDER BY stage) FROM team_pull_request_status AS chosen) AS chosen,
            (SELECT jsonb_agg(to_jsonb(label) ORDER BY id) FROM label) AS labels,
            (SELECT jsonb_agg(to_jsonb(label_group) ORDER BY id) FROM label_group) AS label_groups`,
  );
  return rows;
}

test.each(teamChanges)(
  "%s waits for a change of the caller's membership, decides by the new one, and holds it until the write",
  async (_name, changeIn) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    await joinAsOwner(workspace, eng.key);
    const [method, path, body] = await changeIn(workspace, eng.id);
    const before = await storedTeam(workspace);
    const request = () =>
      send(workspace.app, method, `/api/v1/${path}`, {
        as: bob.credentials,
        ...(body === undefined ? {} : { body }),
      });
    const during = async (change: () => Promise<Sent>) => {
      const head = await heldTransaction(workspace);
      await head.query("SELECT FROM event_log_head FOR UPDATE");
      const [changed, sent] = await runInLockOrder(
        workspace,
        head,
        change,
        request,
      );
      expect(changed.status, changed.text).toBeLessThan(300);
      return sent;
    };
    const member = `/api/v1/teams/ENG/members/${bob.id}`;

    const demoted = await during(() =>
      send(workspace.app, "PUT", member, {
        as: alice.credentials,
        body: { role: "member" },
      }),
    );
    refused(demoted, "forbidden");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const removed = await during(() =>
      send(workspace.app, "DELETE", member, { as: alice.credentials }),
    );
    refused(removed, "not-found");
    expect(await storedTeam(workspace)).toEqual(before);

    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`LOCK TABLE project, status, team_pull_request_status, label, label_group IN SHARE MODE`,
        ),
      request,
      beforeCommit: () =>
        expect(
          workspace.pool.query(
            "SELECT FROM project_member WHERE project_id = $1 AND actor_id = $2 FOR NO KEY UPDATE NOWAIT",
            [eng.id, bob.id],
          ),
        ).rejects.toMatchObject({ code: "55P03" }),
    });
    expect(sent.status, sent.text).toBeLessThan(300);
    expect(await storedTeam(workspace)).not.toEqual(before);
  },
  30_000,
);

test.each([
  [
    "a status of a Team whose key is taken into use",
    "teams/NEW/statuses",
    sql`INSERT INTO project_key (key, project_id) SELECT 'NEW', id FROM project WHERE key = 'ENG'`,
  ],
  [
    "a status of a Team that the caller joins as Team owner",
    "teams/ENG/statuses",
    sql`INSERT INTO project_member (project_id, actor_id, role) SELECT project.id, actor.id, 'admin' FROM project, actor WHERE key = 'ENG' AND handle = 'bob'`,
  ],
  [
    "a label of a Team that the caller joins as Team owner",
    "labels",
    sql`INSERT INTO project_member (project_id, actor_id, role) SELECT project.id, actor.id, 'admin' FROM project, actor WHERE key = 'ENG' AND handle = 'bob'`,
  ],
])(
  "creating %s after the request looked for the rows to hold answers not-found",
  async (_name, path, change) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    const before = await storedTeam(workspace);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`LOCK TABLE team_pull_request_status IN ACCESS EXCLUSIVE MODE`,
        ),
      request: () =>
        send(workspace.app, "POST", `/api/v1/${path}`, {
          as: (path === "teams/NEW/statuses" ? alice : bob).credentials,
          body: {
            name: "Review",
            color: "#f2994a",
            ...(path === "labels" ? { teamId: eng.id } : { type: "started" }),
          },
        }),
      beforeCommit: (tx) => tx.execute(change),
    });
    refused(sent, "not-found");
    expect(await storedTeam(workspace)).toEqual(before);
  },
  30_000,
);

test("a change of visibility decides by the Team that it locked and leaves a Team that takes the key into use as it was", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await changeVisibility(workspace, alice.credentials, "ENG", "public");
  const task = await newTask(workspace, alice.credentials, {
    projectId: eng.id,
    title: "Public work",
    assigneeId: alice.id,
    delegateId: bob.id,
  });
  const locked = holdQuery(
    workspace,
    (text) => text.startsWith("release savepoint"),
    pg.Client.prototype,
  );
  const closing = changeVisibility(
    workspace,
    alice.credentials,
    "NEW",
    "private",
  );
  settledBeforeTeardown(closing);
  await locked.queried;
  const renamed = await send(workspace.app, "PATCH", "/api/v1/teams/ENG", {
    as: alice.credentials,
    body: { key: "NEW" },
  });
  expect(renamed.status, renamed.text).toBe(200);
  locked.resume();
  refused(await closing, "not-found");
  const shown = await send(workspace.app, "GET", "/api/v1/teams/NEW", {
    as: alice.credentials,
  });
  expect(shown.body).toMatchObject({ visibility: "public" });
  expect(await readTask(workspace, alice.credentials, task.id)).toMatchObject({
    delegateId: bob.id,
  });
}, 30_000);

type RejoinCase = [
  name: string,
  method: string,
  path: (ids: Record<"hook" | "channel" | "cara" | "dan", string>) => string,
  body?: (teamId: string) => object,
];

const rejoinCases: RejoinCase[] = [
  [
    "creating a Team webhook",
    "POST",
    () => "webhooks",
    (teamId) => ({ ...hookBody, resource: "team", teamId }),
  ],
  [
    "changing a Team webhook",
    "PATCH",
    ({ hook }) => `webhooks/${hook}`,
    () => ({ description: "Updated" }),
  ],
  [
    "rotating a Team webhook secret",
    "POST",
    ({ hook }) => `webhooks/${hook}/rotate-secret`,
  ],
  [
    "replaying a Team webhook",
    "POST",
    ({ hook }) => `webhooks/${hook}/replay`,
    () => ({ fromSeq: 1 }),
  ],
  ["pinging a Team webhook", "POST", ({ hook }) => `webhooks/${hook}/ping`],
  ["deleting a Team webhook", "DELETE", ({ hook }) => `webhooks/${hook}`],
  [
    "creating a Team chat channel",
    "POST",
    () => "teams/ENG/chat-integrations",
    () => channelBody,
  ],
  [
    "changing a Team chat channel",
    "PATCH",
    ({ channel }) => `chat-integrations/${channel}`,
    () => ({ url: "http://127.0.0.1/moved" }),
  ],
  [
    "pinging a Team chat channel",
    "POST",
    ({ channel }) => `chat-integrations/${channel}/ping`,
  ],
  [
    "deleting a Team chat channel",
    "DELETE",
    ({ channel }) => `chat-integrations/${channel}`,
  ],
  [
    "adding a Team member",
    "PUT",
    ({ dan }) => `teams/ENG/members/${dan}`,
    () => ({ role: "member" }),
  ],
  [
    "changing the role of a Team member",
    "PUT",
    ({ cara }) => `teams/ENG/members/${cara}`,
    () => ({ role: "admin" }),
  ],
  [
    "removing a Team member",
    "DELETE",
    ({ cara }) => `teams/ENG/members/${cara}`,
  ],
];

async function storedIntegrations({ pool }: Workspace) {
  const { rows } = await pool.query(
    `SELECT (SELECT jsonb_agg(jsonb_build_array(id, description, signing_secret) ORDER BY id) FROM webhook_subscription) AS hooks,
            (SELECT count(*)::int FROM webhook_delivery) AS deliveries,
            (SELECT count(*)::int FROM event WHERE type = 'webhook.ping') AS hook_pings,
            (SELECT jsonb_agg(jsonb_build_array(id, url_hint) ORDER BY id) FROM chat_integration) AS channels,
            (SELECT count(*)::int FROM chat_ping) AS channel_pings,
            (SELECT jsonb_agg(jsonb_build_array(actor_id, role) ORDER BY project_id, actor_id) FROM project_member) AS members`,
  );
  return rows;
}

async function sendWhileRejoining(
  workspace: Workspace,
  member: [teamId: string, actorId: string],
  request: () => Promise<Sent>,
): Promise<Sent> {
  const locking = holdQuery(
    workspace,
    (text) =>
      text.includes('from "project_member"') && text.endsWith("for share"),
    pg.Client.prototype,
  );
  const pending = request();
  settledBeforeTeardown(pending);
  await locking.queried;
  await workspace.pool.query(
    "DELETE FROM project_member WHERE project_id = $1 AND actor_id = $2",
    member,
  );
  const deciding = holdQuery(
    workspace,
    (text) => text.includes('"project_member"'),
    pg.Client.prototype,
  );
  locking.resume();
  await deciding.queried;
  await workspace.pool.query(
    "INSERT INTO project_member (project_id, actor_id, role) VALUES ($1, $2, 'admin')",
    member,
  );
  deciding.resume();
  return pending;
}

test.each(rejoinCases)(
  "%s answers not-found when the caller joins as Team owner after the request looked for the rows to hold",
  async (_name, method, pathOf, bodyOf) => {
    const workspace = await setUpWorkspace();
    const alice = await person(workspace, "alice");
    const bob = await person(workspace, "bob");
    const cara = await person(workspace, "cara");
    const dan = await person(workspace, "dan");
    const eng = await createProject(workspace, alice.credentials, "ENG");
    await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
    await setMember(workspace, "ENG", cara.id, "member", alice.credentials);
    const hook = await send(workspace.app, "POST", "/api/v1/webhooks", {
      as: bob.credentials,
      body: { ...hookBody, resource: "team", teamId: eng.id },
    });
    expect(hook.status, hook.text).toBe(201);
    const channel = await send(
      workspace.app,
      "POST",
      "/api/v1/teams/ENG/chat-integrations",
      { as: bob.credentials, body: channelBody },
    );
    expect(channel.status, channel.text).toBe(201);
    const path = pathOf({
      hook: (hook.body as { id: string }).id,
      channel: ChatIntegration.parse(channel.body).id,
      cara: cara.id,
      dan: dan.id,
    });
    const request = () =>
      send(workspace.app, method, `/api/v1/${path}`, {
        as: bob.credentials,
        ...(bodyOf && { body: bodyOf(eng.id) }),
      });
    const before = await storedIntegrations(workspace);
    refused(
      await sendWhileRejoining(workspace, [eng.id, bob.id], request),
      "not-found",
    );
    expect(await storedIntegrations(workspace)).toEqual(before);
    const sent = await request();
    expect(sent.status, sent.text).toBeLessThan(300);
    expect(await storedIntegrations(workspace)).not.toEqual(before);
  },
  30_000,
);

test("creating a webhook of a public Team answers forbidden when the caller joins as Team owner after the request looked for the rows to hold", async () => {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await changeVisibility(workspace, alice.credentials, "ENG", "public");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  const before = await storedIntegrations(workspace);
  const sent = await sendWhileRejoining(workspace, [eng.id, bob.id], () =>
    send(workspace.app, "POST", "/api/v1/webhooks", {
      as: bob.credentials,
      body: { ...hookBody, resource: "team", teamId: eng.id },
    }),
  );
  refused(sent, "forbidden");
  expect(await storedIntegrations(workspace)).toEqual(before);
}, 30_000);
