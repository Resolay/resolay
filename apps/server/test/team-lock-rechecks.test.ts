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

const memberBodies = { DELETE: undefined, PUT: { role: "member" } };

test.each([
  {
    name: "removing a Team member waits when the caller is being removed and answers not-found",
    roles: { bob: "admin", cara: "member" },
    callerChange: "DELETE",
    callerStatus: 204,
    memberChange: "DELETE",
    answer: "not-found",
    left: ["alice", "cara"],
  },
  {
    name: "removing a Team member waits when the caller is being demoted and answers forbidden",
    roles: { bob: "admin", cara: "member" },
    callerChange: "PUT",
    callerStatus: 200,
    memberChange: "DELETE",
    answer: "forbidden",
    left: ["alice", "bob", "cara"],
  },
  {
    name: "adding a Team member waits when the caller is being removed and answers not-found",
    roles: { bob: "admin" },
    callerChange: "DELETE",
    callerStatus: 204,
    memberChange: "PUT",
    answer: "not-found",
    left: ["alice"],
  },
] as const)(
  "$name",
  async ({ roles, callerChange, callerStatus, memberChange, answer, left }) => {
    const workspace = await setUpWorkspace();
    const people = {
      alice: await person(workspace, "alice"),
      bob: await person(workspace, "bob"),
      cara: await person(workspace, "cara"),
    };
    const { alice, bob, cara } = people;
    const eng = await createProject(workspace, alice.credentials, "ENG");
    for (const [name, role] of Object.entries(roles)) {
      const { id } = people[name as keyof typeof roles];
      await setMember(workspace, "ENG", id, role, alice.credentials);
    }
    const head = await heldTransaction(workspace);
    await head.query("SELECT FROM event_log_head FOR UPDATE");
    const [caller, member] = await runInLockOrder(
      workspace,
      head,
      () =>
        send(
          workspace.app,
          callerChange,
          `/api/v1/teams/ENG/members/${bob.id}`,
          { as: alice.credentials, body: memberBodies[callerChange] },
        ),
      () =>
        send(
          workspace.app,
          memberChange,
          `/api/v1/teams/ENG/members/${cara.id}`,
          { as: bob.credentials, body: memberBodies[memberChange] },
        ),
    );
    expect(caller.status, caller.text).toBe(callerStatus);
    refused(member, answer);
    const { rows } = await workspace.pool.query(
      "SELECT actor_id FROM project_member WHERE project_id = $1 ORDER BY actor_id",
      [eng.id],
    );
    expect(rows.map((row) => row.actor_id)).toEqual(
      left.map((name) => people[name].id).toSorted(),
    );
  },
  30_000,
);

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

type TeamReceiver = {
  path: string;
  createPath: string;
  createBody: (teamId: string) => object;
  table: string;
  stored: string;
};

const webhook: TeamReceiver = {
  path: "/api/v1/webhooks",
  createPath: "/api/v1/webhooks",
  createBody: (teamId: string) => ({ ...hookBody, resource: "team", teamId }),
  table: "webhook_subscription",
  stored:
    "SELECT id, description, signing_secret FROM webhook_subscription WHERE team_id = $1",
};
const chatChannel: TeamReceiver = {
  path: "/api/v1/chat-integrations",
  createPath: "/api/v1/teams/ENG/chat-integrations",
  createBody: () => channelBody,
  table: "chat_integration",
  stored:
    "SELECT id, url_hint, (SELECT count(*)::int FROM chat_ping WHERE integration_id = chat_integration.id) AS pings FROM chat_integration WHERE project_id = $1",
};

const receiverChanges: [
  name: string,
  receiver: TeamReceiver,
  method: string,
  action: string,
  body?: unknown,
][] = [
  ["changing a Team webhook", webhook, "PATCH", "", { description: "Updated" }],
  ["rotating a Team webhook secret", webhook, "POST", "/rotate-secret"],
  ["deleting a Team webhook", webhook, "DELETE", ""],
  [
    "changing a Team chat channel",
    chatChannel,
    "PATCH",
    "",
    { url: "http://127.0.0.1/moved" },
  ],
  ["pinging a Team chat channel", chatChannel, "POST", "/ping"],
  ["deleting a Team chat channel", chatChannel, "DELETE", ""],
];

async function teamAdmin(receiver: TeamReceiver) {
  const workspace = await setUpWorkspace();
  const alice = await person(workspace, "alice");
  const bob = await person(workspace, "bob");
  const eng = await createProject(workspace, alice.credentials, "ENG");
  await setMember(workspace, "ENG", bob.id, "admin", alice.credentials);
  const create = () =>
    send(workspace.app, "POST", receiver.createPath, {
      as: bob.credentials,
      body: receiver.createBody(eng.id),
    });
  return {
    workspace,
    bob,
    eng,
    create,
    created: async () => {
      const sent = await create();
      expect(sent.status, sent.text).toBe(201);
      return (sent.body as { id: string }).id;
    },
    stored: async () =>
      (await workspace.pool.query(receiver.stored, [eng.id])).rows,
    whileLosingTheTeam: (request: () => Promise<Sent>) =>
      requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`DELETE FROM project_member WHERE project_id = ${eng.id} AND actor_id = ${bob.id}`,
          ),
        request,
      }),
  };
}

test.each(receiverChanges)(
  "%s waits when the caller loses the Team and answers not-found",
  async (_name, receiver, method, action, body) => {
    const team = await teamAdmin(receiver);
    const path = `${receiver.path}/${await team.created()}${action}`;
    const before = await team.stored();
    expect(before).toHaveLength(1);
    const sent = await team.whileLosingTheTeam(() =>
      send(team.workspace.app, method, path, {
        as: team.bob.credentials,
        body,
      }),
    );
    refused(sent, "not-found");
    expect(await team.stored()).toEqual(before);
  },
  30_000,
);

test.each([
  ["webhook", webhook],
  ["chat channel", chatChannel],
])(
  "creating a Team %s waits when the caller loses the Team and answers not-found",
  async (_name, receiver) => {
    const { create, stored, whileLosingTheTeam } = await teamAdmin(receiver);
    refused(await whileLosingTheTeam(create), "not-found");
    expect(await stored()).toEqual([]);
  },
  30_000,
);

test.each(receiverChanges)(
  "%s holds the caller's Team membership while waiting on the row it changes",
  async (_name, receiver, method, action, body) => {
    const { workspace, bob, eng, created } = await teamAdmin(receiver);
    const id = await created();
    const gate = await heldTransaction(workspace);
    await gate.query(`SELECT FROM ${receiver.table} WHERE id = $1 FOR UPDATE`, [
      id,
    ]);
    const path = `${receiver.path}/${id}${action}`;
    const pending = send(workspace.app, method, path, {
      as: bob.credentials,
      body,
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
