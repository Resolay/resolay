import {
  Agent,
  AgentClientSecret,
  AgentToken,
  CreatedAgent,
  EventsPage,
  Me,
  Project,
  page,
  Scope,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  accessTokenLifetimeDays,
  accessTokenPrefix,
  clientSecretPrefix,
  personalTokenPrefix,
} from "../src/auth/tokens.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addAgentCreatedBy,
  addUser,
  adminId,
  agentToken,
  createProject,
  invite,
  joinAsOwner,
  memberPassword,
  oauthRefused,
  personalToken,
  requestToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  eventsOf,
  newTask,
  readTask,
  refused,
  written,
} from "./task-fixtures.ts";

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const noah = await addUser(workspace, "noah");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  return { workspace, mia, noah, coder };
}

async function me(workspace: Workspace, as: Credentials) {
  return send(workspace.app, "GET", "/api/v1/me", { as });
}

async function readAgent(workspace: Workspace, agentId: string) {
  const sent = await send(workspace.app, "GET", `/api/v1/agents/${agentId}`, {
    as: workspace.admin,
  });
  expect(sent.status).toBe(200);
  return Agent.parse(sent.body);
}

async function tokensOf(workspace: Workspace, agentId: string) {
  const sent = await send(
    workspace.app,
    "GET",
    `/api/v1/agents/${agentId}/tokens`,
    { as: workspace.admin },
  );
  expect(sent.status).toBe(200);
  return page(AgentToken).parse(sent.body).data;
}

async function rotate(
  workspace: Workspace,
  agentId: string,
  as: Credentials = workspace.admin,
) {
  return send(
    workspace.app,
    "POST",
    `/api/v1/agents/${agentId}/rotate-secret`,
    { as },
  );
}

async function accessEvents(workspace: Workspace, as: Credentials) {
  const sent = await send(
    workspace.app,
    "GET",
    "/api/v1/events?types=agent.project_access_changed",
    { as },
  );
  expect(sent.status).toBe(200);
  return EventsPage.parse(sent.body).data.map((event) => [
    event.subject.id,
    event.data,
  ]);
}

describe("agents", () => {
  test("a workspace admin creates an agent and is its ownerId as the person who created it, and its client secret appears only in the answer to the create", async () => {
    const workspace = await setUpWorkspace();
    const root = await adminId(workspace);
    const sent = await send(workspace.app, "POST", "/api/v1/agents", {
      as: workspace.admin,
      body: { handle: "coder", displayName: "Coder", description: "Writes" },
    });
    expect(sent.status).toBe(201);
    const { clientSecret, ...coder } = CreatedAgent.parse(sent.body);
    expect(coder).toMatchObject({
      kind: "agent",
      handle: "coder",
      displayName: "Coder",
      description: "Writes",
      ownerId: root,
      deactivatedAt: null,
    });
    expect(clientSecret.startsWith(clientSecretPrefix)).toBe(true);
    const listed = await send(workspace.app, "GET", "/api/v1/agents", {
      as: workspace.admin,
    });
    expect(page(Agent).parse(listed.body).data).toEqual([coder]);
    const read = await send(
      workspace.app,
      "GET",
      `/api/v1/agents/${coder.id}`,
      { as: workspace.admin },
    );
    const created = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=actor.created",
      { as: workspace.admin },
    );
    expect(
      EventsPage.parse(created.body)
        .data.filter((event) => event.subject.id === coder.id)
        .map((event) => [event.actor.id, event.data]),
    ).toEqual([[root, { object: coder }]]);
    for (const answer of [listed, read, created]) {
      expect(JSON.stringify(answer.body)).not.toContain(clientSecret);
    }
  });

  test("an agent's client ID is 32 lowercase hex characters, generated apart from its id and unique per agent", async () => {
    const workspace = await setUpWorkspace();
    const agents = await Promise.all(
      ["coder", "reviewer", "planner"].map((handle) =>
        addAgent(workspace, handle),
      ),
    );
    for (const created of agents) {
      expect(created.clientId).toMatch(/^[0-9a-f]{32}$/);
      expect(created.clientId).not.toBe(created.id.replaceAll("-", ""));
    }
    expect(new Set(agents.map((created) => created.clientId)).size).toBe(3);
  });

  test("a member, a member token and an agent cannot create an agent", async () => {
    const { workspace, mia, coder } = await team();
    for (const as of [
      mia.credentials,
      await personalToken(workspace, mia.credentials, ["read", "tasks:write"]),
      await agentToken(workspace, coder),
    ]) {
      refused(
        await send(workspace.app, "POST", "/api/v1/agents", {
          as,
          body: { handle: "spawn", displayName: "Spawn" },
        }),
        "forbidden",
      );
    }
    const listed = await send(workspace.app, "GET", "/api/v1/agents", {
      as: workspace.admin,
    });
    expect(
      page(Agent)
        .parse(listed.body)
        .data.map((agent) => agent.handle),
    ).toEqual(["coder"]);
  });

  test("a handle is unique across people and agents", async () => {
    const { workspace } = await team();
    for (const handle of ["root", "coder"]) {
      refused(
        await send(workspace.app, "POST", "/api/v1/agents", {
          as: workspace.admin,
          body: { handle, displayName: handle },
        }),
        "handle-taken",
      );
    }
    const token = await invite(workspace, "coder@example.test");
    refused(
      await send(
        workspace.app,
        "POST",
        `/api/v1/invite-tokens/${token}/accept`,
        {
          body: {
            handle: "coder",
            displayName: "Coder",
            password: memberPassword,
          },
        },
      ),
      "handle-taken",
    );
  });

  test("only a workspace admin manages an agent: the member who created it before, another member and an admin token without the admin scope get 403", async () => {
    const { workspace, mia, noah, coder } = await team();
    const path = `/api/v1/agents/${coder.id}`;
    const adminWithoutAdminScope = await personalToken(
      workspace,
      workspace.admin,
      ["read", "tasks:write"],
    );
    for (const as of [
      mia.credentials,
      noah.credentials,
      adminWithoutAdminScope,
    ]) {
      for (const [method, at, body] of [
        ["GET", "/api/v1/agents", undefined],
        ["GET", path, undefined],
        ["PATCH", path, { displayName: "Mine now" }],
        ["PATCH", path, { deactivated: true }],
        ["GET", `${path}/tokens`, undefined],
        ["GET", `${path}/webhook`, undefined],
        ["PUT", `${path}/webhook`, { url: "http://127.0.0.1/mine" }],
        ["DELETE", `${path}/webhook`, undefined],
      ] as const) {
        refused(
          await send(workspace.app, method, at, { as, body }),
          "forbidden",
        );
      }
    }
    for (const as of [mia.credentials, noah.credentials]) {
      refused(await rotate(workspace, coder.id, as), "forbidden");
    }
    expect(await readAgent(workspace, coder.id)).toMatchObject({
      displayName: "coder",
      deactivatedAt: null,
    });
    await agentToken(workspace, coder);
    const renamed = await send(workspace.app, "PATCH", path, {
      as: workspace.admin,
      body: { displayName: "Coder Prime", description: "Writes code" },
    });
    expect(Agent.parse(renamed.body)).toMatchObject({
      displayName: "Coder Prime",
      description: "Writes code",
      ownerId: mia.id,
    });
    expect(await readAgent(workspace, coder.id)).toEqual(
      Agent.parse(renamed.body),
    );
    const everyAgent = await send(workspace.app, "GET", "/api/v1/agents", {
      as: workspace.admin,
    });
    expect(
      page(Agent)
        .parse(everyAgent.body)
        .data.map((agent) => agent.id),
    ).toEqual([coder.id]);
  });

  test("an agent a member created before admins managed agents keeps its creator as ownerId, authenticates, joins the member's project and holds the task the member delegates to it", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder);
    expect(Me.parse((await me(workspace, token)).body)).toMatchObject({
      id: coder.id,
      ownerId: mia.id,
      projects: [{ id: eng.id }],
    });
    const task = await newTask(workspace, mia.credentials, {
      projectId: eng.id,
      title: "Port the parser",
      assigneeId: mia.id,
      delegateId: coder.id,
    });
    expect(await readTask(workspace, token, task.id)).toMatchObject({
      delegateId: coder.id,
      holderId: coder.id,
    });
    expect(await readAgent(workspace, coder.id)).toMatchObject({
      ownerId: mia.id,
    });
  });

  test("deactivating an agent returns the tasks it holds as delegate to their assignees and stops its tokens; reactivating restores them", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder);
    const task = await newTask(workspace, mia.credentials, {
      projectId: eng.id,
      title: "Port the parser",
      assigneeId: mia.id,
      delegateId: coder.id,
    });
    const owned = await newTask(workspace, mia.credentials, {
      projectId: eng.id,
      title: "Own work",
      assigneeId: coder.id,
    });
    const path = `/api/v1/agents/${coder.id}`;
    const root = await adminId(workspace);

    const deactivated = await send(workspace.app, "PATCH", path, {
      as: workspace.admin,
      body: { deactivated: true },
    });
    expect(Agent.parse(deactivated.body).deactivatedAt).not.toBeNull();
    expect(await readTask(workspace, mia.credentials, task.id)).toMatchObject({
      assigneeId: mia.id,
      delegateId: null,
      holderId: mia.id,
    });
    expect(await readTask(workspace, mia.credentials, owned.id)).toEqual(owned);
    const returned = (await eventsOf(workspace, task.id, mia.credentials)).find(
      (event) =>
        event.type === "comment.created" && event.actor.kind === "system",
    );
    expect(returned?.data).toMatchObject({
      object: {
        type: "handoff",
        body: "@coder was deactivated, so the task returns to its assignee.",
      },
    });
    expect((await me(workspace, token)).status).toBe(401);
    const actorEvents = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=actor.*",
      { as: workspace.admin },
    );
    expect(
      EventsPage.parse(actorEvents.body)
        .data.filter((event) => event.subject.id === coder.id)
        .map((event) => [event.type, event.actor.id]),
    ).toEqual([
      ["actor.updated", root],
      ["actor.deactivated", root],
    ]);

    await joinAsOwner(workspace, eng.key);
    const reactivated = await send(workspace.app, "PATCH", path, {
      as: workspace.admin,
      body: { deactivated: false },
    });
    expect(Agent.parse(reactivated.body).deactivatedAt).toBeNull();
    const back = await me(workspace, token);
    expect(back.status).toBe(200);
    expect(Me.parse(back.body).id).toBe(coder.id);
  });
});

describe("agent client secrets", () => {
  test("rotating the client secret revokes every access token the agent holds, and a token from the new secret works", async () => {
    const { workspace, coder } = await team();
    const read = await agentToken(workspace, coder, ["read"]);
    const readAgain = await agentToken(workspace, coder, ["read"]);
    const rotated = await rotate(workspace, coder.id);
    expect(rotated.status).toBe(200);
    for (const token of [read, readAgain]) {
      expect((await me(workspace, token)).status).toBe(401);
    }
    expect(await tokensOf(workspace, coder.id)).toEqual([]);
    const fresh = await agentToken(
      workspace,
      AgentClientSecret.parse(rotated.body),
    );
    expect((await me(workspace, fresh)).status).toBe(200);
  });

  test("right after rotation the old client secret gets invalid_client at /oauth/token, and the new secret, shown once, gets a token", async () => {
    const { workspace, coder } = await team();
    const rotated = await rotate(workspace, coder.id);
    const secret = AgentClientSecret.parse(rotated.body);
    expect(secret.clientId).toBe(coder.clientId);
    expect(secret.clientSecret.startsWith(clientSecretPrefix)).toBe(true);
    expect(secret.clientSecret).not.toBe(coder.clientSecret);
    expect(Date.parse(secret.clientSecretCreatedAt)).toBeGreaterThan(
      Date.parse(coder.clientSecretCreatedAt),
    );
    oauthRefused(
      await requestToken(workspace, coder, {
        grant_type: "client_credentials",
        scope: "read",
      }),
      401,
      "invalid_client",
    );
    await agentToken(workspace, secret);
    const read = await readAgent(workspace, coder.id);
    expect(read.clientSecretCreatedAt).toBe(secret.clientSecretCreatedAt);
    expect(JSON.stringify(read)).not.toContain(secret.clientSecret);
  });

  test("only a signed-in admin session rotates a client secret or revokes an agent token, not an admin's token with the admin scope", async () => {
    const { workspace, coder } = await team();
    const personal = await personalToken(workspace, workspace.admin, [
      "read",
      "admin",
    ]);
    const token = await agentToken(workspace, coder);
    const [listed] = await tokensOf(workspace, coder.id);
    for (const as of [personal, token]) {
      const rotated = await rotate(workspace, coder.id, as);
      const revoked = await send(
        workspace.app,
        "DELETE",
        `/api/v1/agents/${coder.id}/tokens/${listed?.id}`,
        { as },
      );
      expect([rotated.status, revoked.status]).toEqual([403, 403]);
    }
    expect((await me(workspace, token)).status).toBe(200);
    await agentToken(workspace, coder);
  });
});

describe("agent tokens", () => {
  test("an access token authenticates as the agent, and the agent's token list shows its prefix, scopes, and 30-day expiry but never the secret", async () => {
    const { workspace, mia, coder } = await team();
    const token = await agentToken(workspace, coder, ["read"]);
    expect(token.secret.startsWith(accessTokenPrefix)).toBe(true);
    const listed = await send(
      workspace.app,
      "GET",
      `/api/v1/agents/${coder.id}/tokens`,
      { as: workspace.admin },
    );
    const [only, ...others] = page(AgentToken).parse(listed.body).data;
    expect(others).toEqual([]);
    expect(only).toMatchObject({
      prefix: token.secret.slice(0, accessTokenPrefix.length + 8),
      scopes: ["read"],
      lastUsedAt: null,
    });
    expect(listed.body).not.toHaveProperty("data.0.name");
    expect(
      Date.parse(only?.expiresAt ?? "") - Date.parse(only?.createdAt ?? ""),
    ).toBe(accessTokenLifetimeDays * 24 * 60 * 60 * 1000);
    expect(JSON.stringify(listed.body)).not.toContain(token.secret);
    expect(Me.parse((await me(workspace, token)).body)).toMatchObject({
      id: coder.id,
      kind: "agent",
      ownerId: mia.id,
    });
  });

  test("revoking through DELETE /agents/{id}/tokens/{tokenId} stops that token and leaves the agent's other tokens working; revoking it again answers 404", async () => {
    const { workspace, coder } = await team();
    const old = await agentToken(workspace, coder);
    const replacement = await agentToken(workspace, coder);
    const path = `/api/v1/agents/${coder.id}/tokens`;
    const first = (await tokensOf(workspace, coder.id)).find((listed) =>
      old.secret.startsWith(listed.prefix),
    );
    const revoked = await send(
      workspace.app,
      "DELETE",
      `${path}/${first?.id}`,
      { as: workspace.admin },
    );
    expect(revoked.status).toBe(204);
    expect((await me(workspace, old)).status).toBe(401);
    expect((await me(workspace, replacement)).status).toBe(200);
    const again = await send(workspace.app, "DELETE", `${path}/${first?.id}`, {
      as: workspace.admin,
    });
    refused(again, "not-found");
  });

  test("a personal token string with the access token prefix does not authenticate, nor an access token with the personal prefix", async () => {
    const { workspace, mia, coder } = await team();
    const personal = await personalToken(workspace, mia.credentials, ["read"]);
    const agent = await agentToken(workspace, coder);
    if (personal.kind !== "token") throw new Error("token expected");
    const swapped = [
      accessTokenPrefix + personal.secret.slice(personalTokenPrefix.length),
      personalTokenPrefix + agent.secret.slice(accessTokenPrefix.length),
    ];
    for (const secret of swapped) {
      expect((await me(workspace, { kind: "token", secret })).status).toBe(401);
    }
    expect((await me(workspace, personal)).status).toBe(200);
    expect((await me(workspace, agent)).status).toBe(200);
  });

  test("an access token is refused by the endpoints only people use", async () => {
    const { workspace, coder } = await team();
    const token = await agentToken(workspace, coder);
    for (const [method, path, body] of [
      ["GET", "/api/v1/me/tokens", undefined],
      ["GET", "/api/v1/me/identities", undefined],
      ["POST", "/api/v1/projects", { key: "BOT", name: "Bot" }],
    ] as const) {
      refused(
        await send(workspace.app, method, path, { as: token, body }),
        "humans-only",
      );
    }
  });

  test("an access token never acts with a scope agents never hold: asking for admin or webhooks:manage gets invalid_scope, and a stored token with every scope acts with the agent's scopes only", async () => {
    const { workspace, coder } = await team();
    for (const scope of ["admin", "webhooks:manage"]) {
      oauthRefused(
        await requestToken(workspace, coder, {
          grant_type: "client_credentials",
          scope: `read ${scope}`,
        }),
        400,
        "invalid_scope",
      );
    }
    const token = await agentToken(workspace, coder);
    await workspace.pool.query("UPDATE api_token SET scopes = $1", [
      Scope.options,
    ]);
    const caller = Me.parse((await me(workspace, token)).body);
    expect(new Set(caller.scopes)).toEqual(
      new Set(["read", "tasks:write", "comments:write"]),
    );
    expect(
      (await send(workspace.app, "GET", "/api/v1/users", { as: token })).status,
    ).toBe(403);
    expect(
      (
        await send(workspace.app, "POST", "/api/v1/webhooks", {
          as: token,
          body: { resource: "workspace", url: "https://hooks.example.test/" },
        })
      ).status,
    ).toBe(403);
  });
});

describe("agents in projects", () => {
  test("an agent sees only the projects it has joined", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    const ops = await createProject(workspace, mia.credentials, "OPS");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const hidden = await newTask(workspace, mia.credentials, {
      projectId: ops.id,
      title: "Ops only",
    });
    const visible = await newTask(workspace, mia.credentials, {
      projectId: eng.id,
      title: "Eng work",
    });
    const token = await agentToken(workspace, coder);
    const projects = await send(workspace.app, "GET", "/api/v1/projects", {
      as: token,
    });
    expect(
      page(Project)
        .parse(projects.body)
        .data.map((project) => [project.key, project.myRole]),
    ).toEqual([["ENG", "member"]]);
    for (const path of [
      "/api/v1/projects/OPS",
      "/api/v1/projects/OPS/members",
      "/api/v1/tasks?project=OPS",
      `/api/v1/tasks/${hidden.identifier}`,
    ]) {
      refused(
        await send(workspace.app, "GET", path, { as: token }),
        "not-found",
      );
    }
    const tasks = await send(workspace.app, "GET", "/api/v1/tasks", {
      as: token,
    });
    expect(
      (tasks.body as { data: { id: string }[] }).data.map((task) => task.id),
    ).toEqual([visible.id]);
  });

  test("joining and leaving a project sends agent.project_access_changed to the agent and to no other member", async () => {
    const { workspace, mia, noah, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", noah.id, "member", mia.credentials);
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder);
    const left = await send(
      workspace.app,
      "DELETE",
      `/api/v1/projects/ENG/members/${coder.id}`,
      { as: token },
    );
    expect(left.status).toBe(204);
    const sent = [
      [coder.id, { addedProjectIds: [eng.id], removedProjectIds: [] }],
      [coder.id, { addedProjectIds: [], removedProjectIds: [eng.id] }],
    ];
    expect(await accessEvents(workspace, token)).toEqual(sent);
    expect(await accessEvents(workspace, workspace.admin)).toEqual(sent);
    expect(await accessEvents(workspace, mia.credentials)).toEqual([]);
    expect(await accessEvents(workspace, noah.credentials)).toEqual([]);
  });

  test("GET /me lists an agent’s token scopes and joined Teams under both names", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await createProject(workspace, mia.credentials, "OPS");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder, [
      "read",
      "comments:write",
    ]);
    const teams = [
      {
        id: eng.id,
        key: "ENG",
        name: "ENG project",
        description: null,
        role: "member",
      },
    ];
    const response = await me(workspace, token);
    expect(response.body).toMatchObject({ projects: teams, teams });
    expect(Me.parse(response.body)).toEqual({
      ...Agent.parse(coder),
      scopes: ["read", "comments:write"],
      projects: teams,
      session: null,
    });
    const owner = Me.parse((await me(workspace, mia.credentials)).body);
    expect([owner.kind, owner.scopes, owner.projects.length]).toEqual([
      "human",
      ["read", "tasks:write", "comments:write", "webhooks:manage"],
      2,
    ]);
  });

  test("an access token posts agent_progress, and a person cannot", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder);
    const task = written(
      await send(workspace.app, "POST", "/api/v1/tasks", {
        as: token,
        body: { projectId: eng.id, title: "Plan", delegateId: coder.id },
      }),
      201,
    ).task;
    const progress = { body: "Reading the spec.", type: "agent_progress" };
    const posted = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${task.id}/comments`,
      { as: token, body: progress },
    );
    expect(posted.status).toBe(201);
    expect(posted.body).toMatchObject({
      type: "agent_progress",
      authorId: coder.id,
    });
    refused(
      await send(workspace.app, "POST", `/api/v1/tasks/${task.id}/comments`, {
        as: mia.credentials,
        body: progress,
      }),
      "agent-progress-agents-only",
    );
  });
});
