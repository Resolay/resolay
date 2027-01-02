import { ChatIntegration, Label, LabelGroup, User } from "@resolay/schema";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { database } from "../src/db/client.ts";
import { newEvent, transactWithEvents } from "../src/events/log.ts";
import { type Credentials, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { fakeSamlIdp } from "./fake-saml-idp.ts";
import {
  addUser,
  adminId,
  agentToken,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
  withSessionsThatStay,
} from "./fixtures.ts";
import { storeGitHubApp } from "./github-fixtures.ts";
import {
  heldTransaction,
  holdQuery,
  runInLockOrder,
  settledBeforeTeardown,
  untilWaitingOnALock,
} from "./held-locks.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { addOlderWebhook } from "./older-webhooks.ts";
import { startReceiver } from "./receiver.ts";
import {
  act,
  addStatus,
  commentOn,
  link,
  newTask,
  person,
  refused,
  statusIdOf,
} from "./task-fixtures.ts";
import { raceDeletion } from "./team-deletion-race.ts";

const writtenTables = [
  "project",
  "project_key",
  "project_member",
  "status",
  "label_group",
  "label",
  "chat_integration",
  "chat_ping",
  "task",
  "task_change",
  "dependency",
  "comment",
  "task_subscriber",
  "view_preferences",
  "saved_view",
  "favorite",
  "webhook_subscription",
  "webhook_delivery",
  "event",
];

async function setup(joining = false) {
  const workspace = await setUpWorkspace();
  const owner = await person(workspace, "owner");
  const eve = await addUser(workspace, "eve", "admin");
  const team = await createProject(workspace, owner.credentials, "LEAD");
  const as = eve.credentials;
  await act(workspace, as, "POST", "/api/v1/teams/LEAD/join");
  const created = async (path: string, body: unknown) => {
    const sent = await send(workspace.app, "POST", path, { as, body });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return sent.body;
  };
  const task = (title: string) =>
    newTask(workspace, as, { projectId: team.id, title });
  const blocked = await task("Blocked");
  const blocker = await task("Blocker");
  const spare = await task("Spare");
  expect((await link(workspace, as, blocked.id, blocker.id)).status).toBe(201);
  const comment = await commentOn(workspace, as, blocked.id, "Noted");
  await act(workspace, as, "PUT", `/api/v1/tasks/${blocked.id}/subscribers/me`);
  const color = "#eb5757";
  const fixtures = {
    owner: owner.id,
    newMember: await adminId(workspace),
    team: team.id,
    blocked: blocked.id,
    blocker: blocker.id,
    spare: spare.id,
    comment: comment.id,
    status: (await addStatus(workspace, "LEAD", "Review", "started", as)).id,
    backlog: await statusIdOf(workspace, "LEAD", "backlog", as),
    teamGroup: LabelGroup.parse(
      await created("/api/v1/label-groups", { name: "Area", teamId: team.id }),
    ).id,
    teamLabel: Label.parse(
      await created("/api/v1/labels", { name: "bug", color, teamId: team.id }),
    ).id,
    sharedLabel: Label.parse(
      await created("/api/v1/labels", { name: "urgent", color }),
    ).id,
    channel: ChatIntegration.parse(
      await created("/api/v1/teams/LEAD/chat-integrations", {
        target: "discord",
        url: "http://127.0.0.1/hook",
      }),
    ).id,
    teamWebhook: (
      (await created("/api/v1/webhooks", {
        ...hook,
        resource: "team",
        teamId: team.id,
      })) as { id: string }
    ).id,
    savedView: (
      (await created("/api/v1/views", {
        name: "Bugs",
        teamId: team.id,
        shared: true,
      })) as { id: string }
    ).id,
    favorite: (
      (await created("/api/v1/favorites", {
        type: "task",
        id: spare.id,
      })) as { id: string }
    ).id,
    view: (
      (await created("/api/v1/view-preferences", {
        type: "workspace",
        viewType: "allTasks",
        team: "LEAD",
        preferences: { layout: "board" },
      })) as { id: string }
    ).id,
  };
  await act(workspace, workspace.admin, "PATCH", "/api/v1/workspace", {
    teamCreation: "admins",
  });
  if (joining)
    await act(workspace, as, "DELETE", `/api/v1/teams/LEAD/members/${eve.id}`);
  const stored = async () => {
    const { rows } = await workspace.pool.query(
      writtenTables
        .map(
          (table) =>
            `SELECT '${table}' AS name, json_agg(stored ORDER BY stored::text) AS rows FROM ${table} stored`,
        )
        .join(" UNION ALL "),
    );
    return rows;
  };
  return { workspace, eve, fixtures, stored };
}

type Fixtures = Awaited<ReturnType<typeof setup>>["fixtures"];
type Write = [
  name: string,
  refusal: 403 | 404,
  method: string,
  path: (fixtures: Fixtures) => string,
  body?: (fixtures: Fixtures) => unknown,
];

const writes: Write[] = [
  [
    "creating a Team",
    403,
    "POST",
    () => "teams",
    () => ({ name: "Operations", key: "OPS" }),
  ],
  [
    "renaming a Team",
    404,
    "PATCH",
    () => "teams/LEAD",
    () => ({ name: "Led" }),
  ],
  [
    "removing a Team member",
    404,
    "DELETE",
    ({ owner }) => `teams/LEAD/members/${owner}`,
  ],
  [
    "adding a status",
    404,
    "POST",
    () => "teams/LEAD/statuses",
    () => ({ name: "Blocked", type: "started", color: "#f2994a" }),
  ],
  [
    "renaming a status",
    404,
    "PATCH",
    ({ status }) => `statuses/${status}`,
    () => ({ name: "In review" }),
  ],
  [
    "deleting a status",
    404,
    "DELETE",
    ({ status, backlog }) => `statuses/${status}?moveTo=${backlog}`,
  ],
  [
    "adding a workspace label group",
    403,
    "POST",
    () => "label-groups",
    () => ({ name: "Kind" }),
  ],
  [
    "renaming a Team label group",
    404,
    "PATCH",
    ({ teamGroup }) => `label-groups/${teamGroup}`,
    () => ({ name: "Component" }),
  ],
  [
    "adding a workspace label",
    403,
    "POST",
    () => "labels",
    () => ({ name: "later", color: "#eb5757" }),
  ],
  [
    "renaming a Team label",
    404,
    "PATCH",
    ({ teamLabel }) => `labels/${teamLabel}`,
    () => ({ name: "defect" }),
  ],
  [
    "deleting a workspace label",
    403,
    "DELETE",
    ({ sharedLabel }) => `labels/${sharedLabel}`,
  ],
  [
    "adding a Team chat integration",
    404,
    "POST",
    () => "teams/LEAD/chat-integrations",
    () => ({ target: "slack", url: "http://127.0.0.1/other" }),
  ],
  [
    "changing a Team chat integration",
    404,
    "PATCH",
    ({ channel }) => `chat-integrations/${channel}`,
    () => ({ url: "http://127.0.0.1/moved" }),
  ],
  [
    "pinging a Team chat integration",
    404,
    "POST",
    ({ channel }) => `chat-integrations/${channel}/ping`,
  ],
  [
    "deleting a Team chat integration",
    404,
    "DELETE",
    ({ channel }) => `chat-integrations/${channel}`,
  ],
  [
    "adding a Team webhook",
    404,
    "POST",
    () => "webhooks",
    ({ team }) => ({ ...hook, resource: "team", teamId: team }),
  ],
  [
    "changing a Team webhook and repeating its team",
    404,
    "PATCH",
    ({ teamWebhook }) => `webhooks/${teamWebhook}`,
    ({ team }) => ({ description: "Build", filter: { teamIds: [team] } }),
  ],
  [
    "rotating a Team webhook secret",
    404,
    "POST",
    ({ teamWebhook }) => `webhooks/${teamWebhook}/rotate-secret`,
  ],
  [
    "pinging a Team webhook",
    404,
    "POST",
    ({ teamWebhook }) => `webhooks/${teamWebhook}/ping`,
  ],
  [
    "deleting a Team webhook",
    404,
    "DELETE",
    ({ teamWebhook }) => `webhooks/${teamWebhook}`,
  ],
  [
    "creating a task",
    404,
    "POST",
    () => "tasks",
    ({ team }) => ({ teamId: team, title: "Import" }),
  ],
  [
    "changing a task",
    404,
    "PATCH",
    ({ blocked }) => `tasks/${blocked}`,
    () => ({ title: "Waiting" }),
  ],
  [
    "adding a dependency",
    404,
    "POST",
    ({ spare }) => `tasks/${spare}/dependencies`,
    ({ blocker }) => ({ blockerId: blocker }),
  ],
  [
    "removing a dependency",
    404,
    "DELETE",
    ({ blocked, blocker }) => `tasks/${blocked}/dependencies/${blocker}`,
  ],
  [
    "adding a comment",
    404,
    "POST",
    ({ blocked }) => `tasks/${blocked}/comments`,
    () => ({ body: "Seen" }),
  ],
  [
    "changing a comment",
    404,
    "PATCH",
    ({ comment }) => `comments/${comment}`,
    () => ({ body: "Noted twice" }),
  ],
  ["deleting a comment", 404, "DELETE", ({ comment }) => `comments/${comment}`],
  [
    "subscribing to a task",
    404,
    "PUT",
    ({ spare }) => `tasks/${spare}/subscribers/me`,
  ],
  [
    "unsubscribing from a task",
    404,
    "DELETE",
    ({ blocked }) => `tasks/${blocked}/subscribers/me`,
  ],
  ["archiving a task", 404, "POST", ({ spare }) => `tasks/${spare}/archive`],
  [
    "making a saved view",
    404,
    "POST",
    () => "views",
    ({ team }) => ({ name: "New", teamId: team }),
  ],
  [
    "changing a shared view",
    404,
    "PATCH",
    ({ savedView }) => `views/${savedView}`,
    () => ({ name: "Renamed" }),
  ],
  [
    "deleting a shared view",
    404,
    "DELETE",
    ({ savedView }) => `views/${savedView}`,
  ],
  [
    "adding a favorite",
    404,
    "POST",
    () => "favorites",
    ({ team }) => ({ type: "team", id: team }),
  ],
  [
    "moving a favorite",
    404,
    "PATCH",
    ({ favorite }) => `favorites/${favorite}`,
    ({ favorite }) => ({ before: favorite }),
  ],
  [
    "changing shared view preferences of a Team",
    404,
    "PATCH",
    ({ view }) => `view-preferences/${view}`,
    () => ({ preferences: { layout: "list" } }),
  ],
  [
    "saving shared view preferences of a Team",
    404,
    "POST",
    () => "view-preferences",
    () => ({
      type: "workspace",
      viewType: "allTasks",
      team: "LEAD",
      preferences: { layout: "list" },
    }),
  ],
  [
    "adding a Team member",
    404,
    "PUT",
    ({ newMember }) => `teams/LEAD/members/${newMember}`,
    () => ({ role: "member" }),
  ],
  ["joining a Team", 404, "POST", () => "teams/LEAD/join"],
];

function requestOf(
  { workspace, eve, fixtures }: Awaited<ReturnType<typeof setup>>,
  [, , method, path, body]: Write,
) {
  return () =>
    send(workspace.app, method, `/api/v1/${path(fixtures)}`, {
      as: eve.credentials,
      ...(body ? { body: body(fixtures) } : {}),
    });
}

const teamWrites: Write[] = [
  ...writes.filter(
    ([name, status]) =>
      status === 404 &&
      name !== "moving a favorite" &&
      name !== "subscribing to a task",
  ),
  [
    "adding a subscriber",
    404,
    "PUT",
    ({ spare, owner }) => `tasks/${spare}/subscribers/${owner}`,
  ],
  [
    "making a template",
    404,
    "POST",
    () => "templates",
    ({ team }) => ({ teamId: team, name: "Feature" }),
  ],
  [
    "assigning a label",
    404,
    "PATCH",
    ({ spare }) => `tasks/${spare}`,
    ({ teamLabel }) => ({ labelIds: [teamLabel] }),
  ],
  [
    "making a sub-task",
    404,
    "POST",
    () => "tasks",
    ({ team, spare }) => ({ teamId: team, parentId: spare, title: "Part" }),
  ],
  [
    "linking a pull request",
    404,
    "PATCH",
    ({ spare }) => `tasks/${spare}`,
    () => ({ pullRequests: [{ url: "https://github.com/acme/web/pull/1" }] }),
  ],
  [
    "removing a favorite",
    404,
    "DELETE",
    ({ favorite }) => `favorites/${favorite}`,
  ],
  [
    "saving personal preferences",
    404,
    "POST",
    () => "view-preferences",
    () => ({
      type: "user",
      team: "LEAD",
      viewType: "allTasks",
      preferences: { layout: "board" },
    }),
  ],
  [
    "creating a Project",
    404,
    "POST",
    () => "outcomes",
    ({ team }) => ({ name: "Release", leadTeamId: team }),
  ],
];

test.each(teamWrites)(
  "%s and deleting the team commit in lock order",
  async (...write) => {
    const context = await setup(write[0] === "joining a Team");
    await raceDeletion(
      context.workspace,
      context.fixtures.team,
      requestOf(context, write),
      (answer, deleted) => {
        if (deleted) refused(answer, "not-found");
        else expect(answer.status, answer.text).toBeLessThan(300);
      },
    );
  },
  30000,
);

test("a joined workspace owner may make each write", async () => {
  const context = await setup();
  for (const write of writes) {
    const sent = await requestOf(context, write)();
    expect(sent.status, `${write[0]}: ${sent.text}`).toBeLessThan(300);
  }
}, 60000);

function sharedByJoinedOwner() {
  let context: Awaited<ReturnType<typeof setup>>;
  let members: unknown;
  beforeAll(async () => {
    context = await setup();
    const rows = await context.stored();
    members = rows.find(({ name }) => name === "project_member").rows;
  });
  beforeEach(async () => {
    const { workspace, eve } = context;
    await workspace.pool.query(
      "UPDATE app_user SET role = 'admin', owner = true WHERE actor_id = $1",
      [eve.id],
    );
    await workspace.pool.query(
      "INSERT INTO project_member SELECT * FROM json_populate_recordset(NULL::project_member, $1) ON CONFLICT DO NOTHING",
      [JSON.stringify(members)],
    );
  });
  return () => context;
}

describe("a caller who loses access", () => {
  const shared = sharedByJoinedOwner();

  test.each(writes)(
    "%s waits for the caller to lose access and then answers %i and stores nothing",
    async (...write) => {
      const joining = write[0] === "joining a Team";
      const context = joining ? await setup(true) : shared();
      const { workspace, eve, stored } = context;
      const before = await stored();
      const sent = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`UPDATE app_user SET role = 'member', owner = false WHERE actor_id = ${eve.id}`,
          ),
        beforeCommit: async (tx) => {
          if (write[1] === 404 && !joining) {
            await tx.execute(
              sql`DELETE FROM project_member WHERE actor_id=${eve.id} AND project_id=${context.fixtures.team}`,
            );
            const members = before.find((row) => row.name === "project_member");
            members.rows = members.rows.filter(
              (row: { actor_id: string }) => row.actor_id !== eve.id,
            );
          }
        },
        request: requestOf(context, write),
      });
      expect(sent.status, sent.text).toBe(write[1]);
      expect(await stored()).toEqual(before);
    },
    30000,
  );
});

describe("a joined owner who becomes a joined admin", () => {
  const shared = sharedByJoinedOwner();

  test.each(
    writes.filter(
      ([name, refusal]) => refusal === 404 && name !== "joining a Team",
    ),
  )(
    "%s still succeeds when its caller changes from a joined owner to a joined admin",
    async (...write) => {
      const context = shared();
      const { workspace, eve } = context;
      const sent = await requestDuringChange(workspace, {
        lock: (tx) =>
          tx.execute(
            sql`UPDATE app_user SET owner = false WHERE actor_id = ${eve.id}`,
          ),
        request: requestOf(context, write),
      });
      expect(sent.status, sent.text).toBeLessThan(300);
    },
    30000,
  );
});

test.each(["member", "admin"] as const)(
  "a write that holds the role of its caller, a joined owner, commits before a change to %s that began later",
  async (workspaceRole) => {
    const { workspace, eve, fixtures } = await setup();
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT 1 FROM project WHERE id = $1 FOR UPDATE", [
      fixtures.team,
    ]);
    const [renamed, demoted] = await runInLockOrder(
      workspace,
      gate,
      () =>
        send(workspace.app, "PATCH", "/api/v1/teams/LEAD", {
          as: eve.credentials,
          body: { name: "Led" },
        }),
      () =>
        send(workspace.app, "PATCH", `/api/v1/users/${eve.id}`, {
          as: workspace.admin,
          body: { workspaceRole },
        }),
    );
    expect(renamed.status, renamed.text).toBe(200);
    expect(User.parse(demoted.body).workspaceRole).toBe(workspaceRole);
    const { rows } = await workspace.pool.query(
      "SELECT name FROM project WHERE id = $1",
      [fixtures.team],
    );
    expect(rows).toEqual([{ name: "Led" }]);
  },
  30000,
);

const administrativeTables = [
  "workspace",
  "invite",
  "actor",
  "agent",
  "api_token",
  "oauth_client",
  "oauth_client_approval",
  "oauth_grant",
  "identity_provider",
  "webhook_subscription",
  "webhook_delivery",
  "user_totp",
  "github_app",
  "auth_audit",
  "event",
];

type Administrator = {
  workspace: Workspace;
  eve: { credentials: Credentials; id: string };
};
type Sending = {
  method: string;
  path: string;
  body?: unknown;
  as?: Credentials;
};
type AdministrativeWrite = [
  name: string,
  prepare: (administrator: Administrator) => Sending | Promise<Sending>,
  lockedFirst?: "workspace" | "identity_provider",
];

async function administrator(): Promise<Administrator> {
  const workspace = await setUpWorkspace();
  return { workspace, eve: await addUser(workspace, "eve", "admin") };
}

function sending({ workspace, eve }: Administrator, sent: Sending) {
  return send(workspace.app, sent.method, `/api/v1/${sent.path}`, {
    as: sent.as ?? eve.credentials,
    body: sent.body,
  });
}

async function made<Body = { id: string }>(
  administrator: Administrator,
  method: string,
  path: string,
  body?: unknown,
): Promise<Body> {
  const sent = await sending(administrator, { method, path, body });
  expect(sent.status, sent.text).toBeLessThan(300);
  return sent.body as Body;
}

const bot = { handle: "bot", displayName: "Bot" };
const hook = { url: "http://127.0.0.1/hook" };
const client = {
  name: "Desk",
  redirectUris: ["https://client.example.test/callback"],
  tokenEndpointAuthMethod: "client_secret_basic",
};
const provider = {
  preset: "generic-oidc",
  slug: "corp",
  displayName: "Corp",
  passwordSignIn: true,
  fields: {
    issuer: "https://203.0.113.20/corp/",
    clientId: "resolay-client",
    clientSecret: "client-secret-value",
  },
};
const providers = "admin/identity-providers";
const clients = "admin/oauth-clients";
const approvals = "admin/oauth-client-approvals";

async function personWithSecondFactor({ workspace }: Administrator) {
  const mia = await addUser(workspace, "mia");
  await workspace.pool.query(
    "INSERT INTO user_totp (user_id, secret, last_used_step) VALUES ($1, '\\x00', 1)",
    [mia.id],
  );
  return mia;
}

async function previewOf(administrator: Administrator): Promise<string> {
  const receiver = await startReceiver(trustLoopbackCertificate());
  const clientId = new URL("/client.json", receiver.url).href;
  receiver.respondWith([
    {
      status: 200,
      headers: { "cache-control": "max-age=3600" },
      body: JSON.stringify({
        client_id: clientId,
        client_name: "Metadata client",
        redirect_uris: ["http://127.0.0.1:33418/callback"],
      }),
    },
  ]);
  const shown = await made<{ preview: string }>(
    administrator,
    "POST",
    `${approvals}/preview`,
    { clientId },
  );
  return shown.preview;
}

const webhookScopes = ["read", "webhooks:manage", "admin"];

function olderWebhook({ workspace, eve }: Administrator) {
  return addOlderWebhook(workspace, eve.credentials, hook);
}

async function teamWebhook({ workspace }: Administrator) {
  const team = await createProject(workspace, workspace.admin, "ENG");
  const sent = await send(workspace.app, "POST", "/api/v1/webhooks", {
    as: workspace.admin,
    body: { ...hook, resource: "team", teamId: team.id },
  });
  expect(sent.status, sent.text).toBe(201);
  return { team, added: sent.body as { id: string } };
}

const administrativeWrites: AdministrativeWrite[] = [
  [
    "changing the workspace",
    () => ({
      method: "PATCH",
      path: "workspace",
      body: { name: "Other", auditRetentionDays: 30 },
    }),
    "workspace",
  ],
  [
    "inviting a person",
    () => ({
      method: "POST",
      path: "invites",
      body: { email: "new@example.com", role: "member" },
    }),
  ],
  [
    "withdrawing an invite",
    async (administrator) => {
      const invite = await made(administrator, "POST", "invites", {
        email: "new@example.com",
        role: "member",
      });
      return { method: "DELETE", path: `invites/${invite.id}` };
    },
  ],
  [
    "changing the sign-in policy",
    () => ({
      method: "PATCH",
      path: "admin/auth-policy",
      body: { passwordSignIn: true },
    }),
    "workspace",
  ],
  ["creating an agent", () => ({ method: "POST", path: "agents", body: bot })],
  [
    "changing an agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      return {
        method: "PATCH",
        path: `agents/${agent.id}`,
        body: { displayName: "Robot" },
      };
    },
  ],
  [
    "restoring a suspended agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      const path = `agents/${agent.id}`;
      await made(administrator, "PATCH", path, { deactivated: true });
      return { method: "PATCH", path, body: { deactivated: false } };
    },
  ],
  [
    "rotating the secret of an agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      return { method: "POST", path: `agents/${agent.id}/rotate-secret` };
    },
  ],
  [
    "revoking a token of an agent",
    async (administrator) => {
      const agent = await made<{
        id: string;
        clientId: string;
        clientSecret: string;
      }>(administrator, "POST", "agents", bot);
      await agentToken(administrator.workspace, agent);
      const { rows } = await administrator.workspace.pool.query(
        "SELECT id FROM api_token WHERE actor_id = $1",
        [agent.id],
      );
      return {
        method: "DELETE",
        path: `agents/${agent.id}/tokens/${rows[0].id}`,
      };
    },
  ],
  [
    "revoking an OAuth grant of an agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      const registered = await made(administrator, "POST", clients, client);
      const { rows } = await administrator.workspace.pool.query<{ id: string }>(
        `WITH granted AS (
           INSERT INTO oauth_grant (id, user_id, agent_id, client_id, resource, scopes)
           VALUES (gen_random_uuid(), $1, $2, $3, '/mcp', '{read}') RETURNING id
         )
         INSERT INTO oauth_refresh_token (hash, grant_id, expires_at)
         SELECT '\\x00', id, now() + interval '1 day' FROM granted
         RETURNING grant_id AS id`,
        [administrator.eve.id, agent.id, registered.id],
      );
      return {
        method: "DELETE",
        path: `agents/${agent.id}/oauth-grants/${rows[0]?.id}`,
      };
    },
  ],
  [
    "setting the webhook of an agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      return { method: "PUT", path: `agents/${agent.id}/webhook`, body: hook };
    },
  ],
  [
    "deleting the webhook of an agent",
    async (administrator) => {
      const agent = await made(administrator, "POST", "agents", bot);
      const path = `agents/${agent.id}/webhook`;
      await made(administrator, "PUT", path, hook);
      return { method: "DELETE", path };
    },
  ],
  [
    "changing the OAuth client policy",
    () => ({
      method: "PATCH",
      path: "admin/oauth-client-policy",
      body: { registeredClientsOnly: true },
    }),
    "workspace",
  ],
  [
    "registering an OAuth client",
    () => ({ method: "POST", path: clients, body: client }),
  ],
  [
    "disabling an OAuth client",
    async (administrator) => {
      const registered = await made(administrator, "POST", clients, client);
      return {
        method: "PATCH",
        path: `${clients}/${registered.id}`,
        body: { disabled: true },
      };
    },
  ],
  [
    "rotating the secret of an OAuth client",
    async (administrator) => {
      const registered = await made(administrator, "POST", clients, client);
      return {
        method: "POST",
        path: `${clients}/${registered.id}/rotate-secret`,
      };
    },
  ],
  [
    "approving an OAuth client document",
    async (administrator) => ({
      method: "POST",
      path: approvals,
      body: { preview: await previewOf(administrator) },
    }),
  ],
  [
    "disabling an OAuth client approval",
    async (administrator) => {
      const approval = await made(administrator, "POST", approvals, {
        preview: await previewOf(administrator),
      });
      return {
        method: "PATCH",
        path: `${approvals}/${approval.id}`,
        body: { disabled: true },
      };
    },
  ],
  [
    "adding an identity provider",
    () => ({ method: "POST", path: providers, body: provider }),
    "workspace",
  ],
  [
    "changing an identity provider",
    async (administrator) => {
      const added = await made(administrator, "POST", providers, provider);
      return {
        method: "PATCH",
        path: `${providers}/${added.id}`,
        body: { displayName: "Company" },
      };
    },
    "workspace",
  ],
  [
    "refreshing the metadata of an identity provider",
    async (administrator) => {
      const idp = fakeSamlIdp({
        acsUrl: "https://resolay.test/acs",
        entityId: "https://resolay.test/sp",
      });
      const added = await made(administrator, "POST", providers, {
        preset: "generic-saml",
        slug: "corp",
        displayName: "Corp",
        fields: { metadata: idp.metadata() },
      });
      return {
        method: "POST",
        path: `${providers}/${added.id}/refresh-metadata`,
      };
    },
    "identity_provider",
  ],
  [
    "deleting an identity provider",
    async (administrator) => {
      const added = await made(administrator, "POST", providers, provider);
      return { method: "DELETE", path: `${providers}/${added.id}` };
    },
    "workspace",
  ],
  [
    "disconnecting GitHub",
    async ({ workspace }) => {
      await storeGitHubApp(workspace, "a private key");
      return { method: "DELETE", path: "admin/github/connection" };
    },
  ],
  [
    "adding a workspace webhook with a token",
    async (administrator) => {
      const { workspace, eve } = administrator;
      const as = await personalToken(workspace, eve.credentials, webhookScopes);
      expect(
        (await send(workspace.app, "GET", "/api/v1/webhooks", { as })).status,
      ).toBe(200);
      const body = { ...hook, resource: "workspace" };
      return { method: "POST", path: "webhooks", body, as };
    },
  ],
  [
    "adding a workspace webhook",
    () => ({
      method: "POST",
      path: "webhooks",
      body: { ...hook, resource: "workspace" },
    }),
  ],
  [
    "changing an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      return {
        method: "PATCH",
        path: `webhooks/${added.id}`,
        body: { description: "Build" },
      };
    },
  ],
  [
    "changing a workspace webhook",
    async (administrator) => {
      const added = await made(administrator, "POST", "webhooks", {
        ...hook,
        resource: "workspace",
      });
      return {
        method: "PATCH",
        path: `webhooks/${added.id}`,
        body: { description: "Build" },
      };
    },
  ],
  [
    "deleting an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      return { method: "DELETE", path: `webhooks/${added.id}` };
    },
  ],
  [
    "rotating the secret of an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      return { method: "POST", path: `webhooks/${added.id}/rotate-secret` };
    },
  ],
  [
    "replaying events to an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      const ping = await made<{ seq: number }>(
        administrator,
        "POST",
        `webhooks/${added.id}/ping`,
      );
      return {
        method: "POST",
        path: `webhooks/${added.id}/replay`,
        body: { fromSeq: ping.seq },
      };
    },
  ],
  [
    "pinging an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      return { method: "POST", path: `webhooks/${added.id}/ping` };
    },
  ],
  [
    "changing an older webhook of its creator with a token",
    async ({ workspace, eve }) => {
      const { id } = await addOlderWebhook(workspace, eve.credentials, hook);
      const as = await personalToken(workspace, eve.credentials, webhookScopes);
      expect(
        (await send(workspace.app, "GET", "/api/v1/webhooks", { as })).status,
      ).toBe(200);
      return {
        method: "PATCH",
        path: `webhooks/${id}`,
        body: { description: "Build" },
        as,
      };
    },
  ],
  [
    "changing the role of a person",
    async ({ workspace }) => {
      const mia = await addUser(workspace, "mia");
      return {
        method: "PATCH",
        path: `users/${mia.id}`,
        body: { role: "admin" },
      };
    },
  ],
  [
    "resetting the second factor of a person",
    async (administrator) => {
      const mia = await personWithSecondFactor(administrator);
      return { method: "DELETE", path: `users/${mia.id}/totp` };
    },
  ],
];

async function storedIn({ pool }: Workspace, tables: string[]) {
  const { rows } = await pool.query(
    tables
      .map(
        (table) =>
          `SELECT '${table}' AS name, json_agg(stored ORDER BY stored::text) AS rows FROM ${table} stored`,
      )
      .join(" UNION ALL "),
  );
  return rows;
}

test.each(administrativeWrites)(
  "%s holds the role of its caller from its first write until it commits",
  async (_name, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const prepared = await prepare(context);
    const before = await storedIn(workspace, administrativeTables);
    const gate = await heldTransaction(workspace);
    const writtenAtSignIn = prepared.as
      ? "'api_token', 'rate_limit_bucket'"
      : "'web_session'";
    await gate.query(
      `DO $$ BEGIN EXECUTE (
         SELECT 'LOCK TABLE ' || string_agg(quote_ident(tablename), ', ') || ' IN SHARE MODE'
         FROM pg_tables
         WHERE schemaname = 'public' AND tablename NOT IN (${writtenAtSignIn})
       ); END $$`,
    );
    const sent = sending(context, prepared);
    settledBeforeTeardown(sent);
    await untilWaitingOnALock(workspace, {
      waiters: [sent],
      blockedBy: gate.pid,
    });
    const change = await heldTransaction(workspace);
    const changed = change.query(
      "SELECT 1 FROM app_user WHERE actor_id = $1 FOR NO KEY UPDATE",
      [eve.id],
    );
    settledBeforeTeardown(changed);
    await untilWaitingOnALock(workspace, {
      waiters: [sent, changed],
      atLeast: 2,
    });
    const writers = await workspace.pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND pid = ANY(pg_blocking_pids($2))",
      [gate.pid, change.pid],
    );
    expect(writers.rowCount).toBe(1);
    await gate.end("ROLLBACK");
    await changed;
    expect(await storedIn(workspace, administrativeTables)).not.toEqual(before);
    expect((await sent).status).toBeLessThan(300);
  },
  30000,
);

test.each(administrativeWrites)(
  "%s waits for a role change of its caller and then refuses it and stores nothing",
  async (_name, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const prepared = await prepare(context);
    const before = await storedIn(workspace, administrativeTables);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET role = 'member', owner = false WHERE actor_id = ${eve.id}`,
        ),
      request: () => sending(context, prepared),
    });
    const missingWebhook = prepared.path.startsWith("webhooks/");
    expect(sent.status, sent.text).toBe(missingWebhook ? 404 : 403);
    expect(sent.body).toMatchObject({
      type: expect.stringMatching(missingWebhook ? /not-found$/ : /forbidden$/),
    });
    expect(await storedIn(workspace, administrativeTables)).toEqual(before);
  },
  30000,
);

const ownerOnlyWrites = [
  "changing the workspace",
  "changing the sign-in policy",
  "changing the OAuth client policy",
  "registering an OAuth client",
  "disabling an OAuth client",
  "rotating the secret of an OAuth client",
  "approving an OAuth client document",
  "disabling an OAuth client approval",
  "adding an identity provider",
  "changing an identity provider",
  "refreshing the metadata of an identity provider",
  "deleting an identity provider",
  "disconnecting GitHub",
];

test("every owner-only write is among the administrative writes", () => {
  const names = administrativeWrites.map(([name]) => name);
  expect(names).toEqual(expect.arrayContaining(ownerOnlyWrites));
});

test.each(
  administrativeWrites.filter(([name]) => ownerOnlyWrites.includes(name)),
)(
  "%s waits until its caller, an owner, is made an admin, and then answers workspace-owner-required and stores nothing",
  async (_name, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const prepared = await prepare(context);
    const before = await storedIn(workspace, administrativeTables);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET owner = false WHERE actor_id = ${eve.id}`,
        ),
      request: () => sending(context, prepared),
    });
    refused(sent, "workspace-owner-required");
    expect(await storedIn(workspace, administrativeTables)).toEqual(before);
  },
  30000,
);

test.each([
  ...administrativeWrites.flatMap(([name, prepare, lockedFirst]) =>
    lockedFirst ? [[name, lockedFirst, prepare] as const] : [],
  ),
  [
    "creating a Team",
    "workspace",
    () => ({
      method: "POST",
      path: "teams",
      body: { key: "NEW", name: "New" },
    }),
  ] as const,
])(
  "%s locks the %s row before it holds the role of its caller",
  async (_name, lockedFirst, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const prepared = await prepare(context);
    const gate = await heldTransaction(workspace);
    await gate.query(`SELECT 1 FROM ${lockedFirst} FOR UPDATE`);
    const sent = sending(context, prepared);
    settledBeforeTeardown(sent);
    await untilWaitingOnALock(workspace, {
      waiters: [sent],
      blockedBy: gate.pid,
    });
    await workspace.pool.query(
      "SELECT 1 FROM app_user WHERE actor_id = $1 FOR NO KEY UPDATE NOWAIT",
      [eve.id],
    );
    await gate.end("ROLLBACK");
    expect((await sent).status).toBeLessThan(300);
  },
  30000,
);

type Gated = { sent: Sending; gate: string; row: string };
const heldFirst: [
  name: string,
  (administrator: Administrator) => Promise<Gated>,
][] = [
  [
    "rotating the secret of an older webhook",
    async (administrator) => {
      const added = await olderWebhook(administrator);
      return {
        sent: { method: "POST", path: `webhooks/${added.id}/rotate-secret` },
        gate: "SELECT 1 FROM webhook_subscription WHERE id = $1 FOR UPDATE",
        row: added.id,
      };
    },
  ],
  [
    "adding a team webhook",
    async ({ workspace, eve }) => {
      const team = await createProject(workspace, workspace.admin, "OPS");
      await setMember(workspace, team.key, eve.id);
      return {
        sent: {
          method: "POST",
          path: "webhooks",
          body: { ...hook, resource: "team", teamId: team.id },
        },
        gate: "SELECT 1 FROM project WHERE id = $1 FOR UPDATE",
        row: team.id,
      };
    },
  ],
  [
    "restoring a suspended agent in a Team",
    async (administrator) => {
      const { workspace } = administrator;
      const agent = await made(administrator, "POST", "agents", bot);
      const team = await createProject(workspace, workspace.admin, "ENG");
      await setMember(workspace, "ENG", agent.id);
      await setMember(workspace, team.key, administrator.eve.id);
      const path = `agents/${agent.id}`;
      await made(administrator, "PATCH", path, { deactivated: true });
      return {
        sent: { method: "PATCH", path, body: { deactivated: false } },
        gate: "SELECT 1 FROM project WHERE id = $1 FOR UPDATE",
        row: team.id,
      };
    },
  ],
  [
    "changing a team webhook and repeating its team",
    async (administrator) => {
      const { team, added } = await teamWebhook(administrator);
      await setMember(administrator.workspace, team.key, administrator.eve.id);
      return {
        sent: {
          method: "PATCH",
          path: `webhooks/${added.id}`,
          body: { description: "Build", filter: { teamIds: [team.id] } },
        },
        gate: "SELECT 1 FROM webhook_subscription WHERE id = $1 FOR UPDATE",
        row: added.id,
      };
    },
  ],
  [
    "changing the role of a person",
    async ({ workspace }) => {
      const mia = await addUser(workspace, "mia");
      return {
        sent: {
          method: "PATCH",
          path: `users/${mia.id}`,
          body: { role: "admin" },
        },
        gate: "SELECT 1 FROM actor WHERE id = $1 FOR UPDATE",
        row: mia.id,
      };
    },
  ],
  [
    "resetting the second factor of a person",
    async (administrator) => {
      const mia = await personWithSecondFactor(administrator);
      return {
        sent: { method: "DELETE", path: `users/${mia.id}/totp` },
        gate: "SELECT 1 FROM user_totp WHERE user_id = $1 FOR UPDATE",
        row: mia.id,
      };
    },
  ],
];

test.each(heldFirst)(
  "%s holds the role of its caller and commits before a role change that began later",
  async (_name, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const { sent, gate: lock, row } = await prepare(context);
    const gate = await heldTransaction(workspace);
    await gate.query(lock, [row]);
    const [written, demoted] = await runInLockOrder(
      workspace,
      gate,
      () => sending(context, sent),
      () =>
        send(workspace.app, "PATCH", `/api/v1/users/${eve.id}`, {
          as: workspace.admin,
          body: { role: "member" },
        }),
    );
    expect(written.status, written.text).toBeLessThan(300);
    expect(User.parse(demoted.body).role).toBe("member");
  },
  30000,
);

test.each([
  ["change the role", "PATCH", "", { role: "member" }, [200, 403]],
  ["take the owner role", "PATCH", "", { workspaceRole: "admin" }, [200, 403]],
  ["reset the second factor", "DELETE", "/totp", undefined, [204, 204]],
] as const)(
  "two admins who %s of each other at the same time are both answered",
  async (_name, method, suffix, body, statuses) => {
    const { workspace, eve } = await administrator();
    const zoe = await addUser(workspace, "zoe", "admin");
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT 1 FROM app_user FOR UPDATE");
    const changes = [
      { by: eve, target: zoe },
      { by: zoe, target: eve },
    ].map(({ by, target }) =>
      send(workspace.app, method, `/api/v1/users/${target.id}${suffix}`, {
        as: by.credentials,
        body,
      }),
    );
    changes.forEach(settledBeforeTeardown);
    await untilWaitingOnALock(workspace, { waiters: changes, atLeast: 2 });
    await gate.end("ROLLBACK");
    const sent = await Promise.all(changes);
    expect(sent.map(({ status }) => status).toSorted()).toEqual(statuses);
  },
  30000,
);

test.each<[string, string, AdministrativeWrite[1]]>([
  [
    "inviting a person",
    "invite",
    () => ({
      method: "POST",
      path: "invites",
      body: { email: "new@example.com", role: "member" },
    }),
  ],
  [
    "rotating a Team webhook secret",
    "webhook_subscription",
    async (administrator) => {
      const { added } = await teamWebhook(administrator);
      const { workspace, eve } = administrator;
      await setMember(workspace, "ENG", eve.id, "admin");
      return { method: "POST", path: `webhooks/${added.id}/rotate-secret` };
    },
  ],
])(
  "%s waits for the suspension of its caller and then answers 403 and stores nothing",
  async (_name, table, prepare) => {
    const context = await administrator();
    const { workspace, eve } = context;
    const prepared = await prepare(context);
    const before = await storedIn(workspace, [table]);
    const gate = await heldTransaction(workspace);
    await gate.query("SELECT 1 FROM actor WHERE id = $1 FOR UPDATE", [eve.id]);
    const [suspended, written] = await runInLockOrder(
      workspace,
      gate,
      () =>
        send(workspace.app, "PATCH", `/api/v1/users/${eve.id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
      () => sending(context, prepared),
    );
    expect(suspended.status, suspended.text).toBe(200);
    expect(written.status, written.text).toBe(403);
    expect(await storedIn(workspace, [table])).toEqual(before);
  },
  30000,
);

test("deleting an identity provider and a change of its caller by a linked person with a lower ID are both answered", async () => {
  const context = await administrator();
  const { workspace, eve } = context;
  const added = await made(context, "POST", providers, provider);
  const zoe = await addUser(workspace, "zoe", "admin");
  const [linked, caller] = zoe.id < eve.id ? [zoe, eve] : [eve, zoe];
  await workspace.pool.query(
    "INSERT INTO user_identity (id, user_id, provider_id, subject) VALUES (gen_random_uuid(), $1, $2, 'linked')",
    [linked.id, added.id],
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT 1 FROM app_user FOR UPDATE");
  const racing = [
    send(workspace.app, "DELETE", `/api/v1/${providers}/${added.id}`, {
      as: caller.credentials,
    }),
    send(workspace.app, "PATCH", `/api/v1/users/${caller.id}`, {
      as: linked.credentials,
      body: { role: "admin" },
    }),
  ];
  racing.forEach(settledBeforeTeardown);
  await untilWaitingOnALock(workspace, { waiters: racing, atLeast: 2 });
  await gate.end("ROLLBACK");
  const sent = await Promise.all(racing);
  expect(sent.map(({ status }) => status)).toEqual([204, 200]);
}, 30000);

test("deleting an identity provider does not count a caller who is not linked to it", async () => {
  const context = await administrator();
  await made(context, "POST", providers, provider);
  await withSessionsThatStay(context.workspace);
  await made(context, "PATCH", "admin/auth-policy", { passwordSignIn: false });
  const unused = await made(context, "POST", providers, {
    ...provider,
    slug: "unused",
    passwordSignIn: undefined,
  });
  const sent = await sending(context, {
    method: "DELETE",
    path: `${providers}/${unused.id}`,
  });
  expect(sent.status, sent.text).toBe(204);
});

test("a replay checks the role of its caller again for each batch", async () => {
  const context = await administrator();
  const { workspace, eve } = context;
  const added = await olderWebhook(context);
  const { seqs } = await transactWithEvents(
    database(workspace.pool),
    async () => ({
      result: undefined,
      events: Array.from({ length: 1001 }, () =>
        newEvent(
          "webhook.ping",
          { id: eve.id, kind: "human" },
          { type: "webhook", id: added.id },
          { object: { id: added.id } },
        ),
      ),
    }),
  );
  const gate = await heldTransaction(workspace);
  await gate.query("SELECT 1 FROM webhook_subscription FOR UPDATE");
  const replay = sending(context, {
    method: "POST",
    path: `webhooks/${added.id}/replay`,
    body: { fromSeq: seqs[0] },
  });
  settledBeforeTeardown(replay);
  await untilWaitingOnALock(workspace, {
    waiters: [replay],
    blockedBy: gate.pid,
  });
  const secondBatch = holdQuery(workspace, (text) =>
    text.includes('from "event"'),
  );
  const change = await heldTransaction(workspace);
  const demoted = change.query(
    "UPDATE app_user SET role = 'member', owner = false WHERE actor_id = $1",
    [eve.id],
  );
  settledBeforeTeardown(demoted);
  await untilWaitingOnALock(workspace, {
    waiters: [replay, demoted],
    atLeast: 2,
  });
  await gate.end("ROLLBACK");
  await Promise.all([demoted, secondBatch.queried]);
  secondBatch.resume();
  await untilWaitingOnALock(workspace, {
    waiters: [replay],
    blockedBy: change.pid,
  });
  await change.end("COMMIT");
  expect((await replay).status).toBe(404);
  const { rows } = await workspace.pool.query(
    "SELECT count(*)::int AS queued FROM webhook_delivery",
  );
  expect(rows).toEqual([{ queued: 1000 }]);
}, 30000);
