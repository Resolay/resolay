import {
  Agent,
  AgentToken,
  CreatedAgentToken,
  EventsPage,
  Me,
  Project,
  page,
  Scope,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { agentTokenPrefix, personalTokenPrefix } from "../src/auth/tokens.ts";
import { type Credentials, send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  createProject,
  invite,
  memberPassword,
  personalToken,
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
  const coder = await addAgent(workspace, "coder", mia.credentials);
  return { workspace, mia, noah, coder };
}

async function me(workspace: Workspace, as: Credentials) {
  return send(workspace.app, "GET", "/api/v1/me", { as });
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
  test("a member creates an agent and owns it", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const sent = await send(workspace.app, "POST", "/api/v1/agents", {
      as: mia.credentials,
      body: { handle: "coder", displayName: "Coder", description: "Writes" },
    });
    expect(sent.status).toBe(201);
    const coder = Agent.parse(sent.body);
    expect(coder).toMatchObject({
      kind: "agent",
      handle: "coder",
      displayName: "Coder",
      description: "Writes",
      ownerId: mia.id,
      deactivatedAt: null,
    });
    const listed = await send(workspace.app, "GET", "/api/v1/agents", {
      as: mia.credentials,
    });
    expect(page(Agent).parse(listed.body).data).toEqual([coder]);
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
    ).toEqual([[mia.id, { object: coder }]]);
  });

  test("an agent cannot create an agent", async () => {
    const { workspace, coder } = await team();
    const token = await agentToken(workspace, coder.id);
    refused(
      await send(workspace.app, "POST", "/api/v1/agents", {
        as: token,
        body: { handle: "spawn", displayName: "Spawn" },
      }),
      "humans-only",
    );
  });

  test("a handle is unique across people and agents", async () => {
    const { workspace, mia } = await team();
    for (const handle of ["root", "coder"]) {
      refused(
        await send(workspace.app, "POST", "/api/v1/agents", {
          as: mia.credentials,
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

  test("only the owner or a workspace admin manages an agent", async () => {
    const { workspace, mia, noah, coder } = await team();
    const path = `/api/v1/agents/${coder.id}`;
    const adminWithoutAdminScope = await personalToken(
      workspace,
      workspace.admin,
      ["read", "tasks:write"],
    );
    for (const as of [noah.credentials, adminWithoutAdminScope]) {
      refused(await send(workspace.app, "GET", path, { as }), "not-found");
      refused(
        await send(workspace.app, "PATCH", path, {
          as,
          body: { displayName: "Mine now" },
        }),
        "not-found",
      );
      refused(
        await send(workspace.app, "GET", `${path}/tokens`, { as }),
        "not-found",
      );
      const listed = await send(workspace.app, "GET", "/api/v1/agents", {
        as,
      });
      expect(page(Agent).parse(listed.body).data).toEqual([]);
    }
    refused(
      await send(workspace.app, "POST", `${path}/tokens`, {
        as: noah.credentials,
        body: { name: "stolen", scopes: ["read"] },
      }),
      "not-found",
    );
    const renamed = await send(workspace.app, "PATCH", path, {
      as: workspace.admin,
      body: { displayName: "Coder Prime", description: "Writes code" },
    });
    expect(Agent.parse(renamed.body)).toMatchObject({
      displayName: "Coder Prime",
      description: "Writes code",
      ownerId: mia.id,
    });
    const ownersView = await send(workspace.app, "GET", path, {
      as: mia.credentials,
    });
    expect(Agent.parse(ownersView.body)).toEqual(Agent.parse(renamed.body));
    const everyAgent = await send(workspace.app, "GET", "/api/v1/agents", {
      as: workspace.admin,
    });
    expect(
      page(Agent)
        .parse(everyAgent.body)
        .data.map((agent) => agent.id),
    ).toEqual([coder.id]);
  });

  test("deactivating an agent returns the tasks it holds as delegate to their assignees and stops its tokens; reactivating restores them", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder.id, mia.credentials);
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

    const deactivated = await send(workspace.app, "PATCH", path, {
      as: mia.credentials,
      body: { deactivated: true },
    });
    expect(Agent.parse(deactivated.body).deactivatedAt).not.toBeNull();
    expect(await readTask(workspace, mia.credentials, task.id)).toMatchObject({
      assigneeId: mia.id,
      delegateId: null,
      holderId: mia.id,
    });
    expect(await readTask(workspace, mia.credentials, owned.id)).toEqual(owned);
    const returned = (await eventsOf(workspace, task.id)).find(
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
      ["actor.created", mia.id],
      ["actor.updated", mia.id],
      ["actor.deactivated", mia.id],
    ]);

    const reactivated = await send(workspace.app, "PATCH", path, {
      as: mia.credentials,
      body: { deactivated: false },
    });
    expect(Agent.parse(reactivated.body).deactivatedAt).toBeNull();
    const back = await me(workspace, token);
    expect(back.status).toBe(200);
    expect(Me.parse(back.body).id).toBe(coder.id);
  });
});

describe("agent tokens", () => {
  test("an agent token authenticates as the agent and its secret is shown once", async () => {
    const { workspace, mia, coder } = await team();
    const sent = await send(
      workspace.app,
      "POST",
      `/api/v1/agents/${coder.id}/tokens`,
      { as: mia.credentials, body: { name: "ci", scopes: ["read"] } },
    );
    expect(sent.status).toBe(201);
    const created = CreatedAgentToken.parse(sent.body);
    expect(created.secret.startsWith(agentTokenPrefix)).toBe(true);
    expect(created.prefix).toBe(
      created.secret.slice(0, agentTokenPrefix.length + 8),
    );
    expect(created.expiresAt).toBeNull();
    const listed = await send(
      workspace.app,
      "GET",
      `/api/v1/agents/${coder.id}/tokens`,
      { as: mia.credentials },
    );
    expect(page(AgentToken).parse(listed.body).data).toEqual([
      AgentToken.parse(created),
    ]);
    expect(JSON.stringify(listed.body)).not.toContain(created.secret);
    const caller = await me(workspace, {
      kind: "token",
      secret: created.secret,
    });
    expect(Me.parse(caller.body)).toMatchObject({
      id: coder.id,
      kind: "agent",
      ownerId: mia.id,
    });
  });

  test("an agent token never holds admin or webhooks:manage", async () => {
    const { workspace, coder } = await team();
    for (const scope of ["admin", "webhooks:manage"]) {
      const sent = await send(
        workspace.app,
        "POST",
        `/api/v1/agents/${coder.id}/tokens`,
        { as: workspace.admin, body: { name: "x", scopes: ["read", scope] } },
      );
      expect(refused(sent, "scope-exceeds-agent").missing).toEqual([scope]);
    }
    const token = await agentToken(workspace, coder.id);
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
          body: { url: "https://hooks.example.test/" },
        })
      ).status,
    ).toBe(403);
  });

  test("only a signed-in session creates or revokes an agent token", async () => {
    const { workspace, mia, coder } = await team();
    const personal = await personalToken(workspace, mia.credentials, [
      "read",
      "tasks:write",
    ]);
    const token = await agentToken(workspace, coder.id, mia.credentials);
    const path = `/api/v1/agents/${coder.id}/tokens`;
    const [listed] = page(AgentToken).parse(
      (await send(workspace.app, "GET", path, { as: personal })).body,
    ).data;
    for (const as of [personal, token]) {
      const minted = await send(workspace.app, "POST", path, {
        as,
        body: { name: "x", scopes: ["read"] },
      });
      const revoked = await send(
        workspace.app,
        "DELETE",
        `${path}/${listed?.id}`,
        { as },
      );
      expect([minted.status, revoked.status]).toEqual([403, 403]);
    }
    expect((await me(workspace, token)).status).toBe(200);
  });

  test("a revoked agent token gets 401, and the token issued to replace it keeps working", async () => {
    const { workspace, mia, coder } = await team();
    const old = await agentToken(workspace, coder.id, mia.credentials);
    const replacement = await agentToken(workspace, coder.id, mia.credentials);
    const path = `/api/v1/agents/${coder.id}/tokens`;
    const [first] = page(AgentToken).parse(
      (await send(workspace.app, "GET", path, { as: mia.credentials })).body,
    ).data;
    const revoked = await send(
      workspace.app,
      "DELETE",
      `${path}/${first?.id}`,
      {
        as: mia.credentials,
      },
    );
    expect(revoked.status).toBe(204);
    expect((await me(workspace, old)).status).toBe(401);
    expect((await me(workspace, replacement)).status).toBe(200);
    const again = await send(workspace.app, "DELETE", `${path}/${first?.id}`, {
      as: mia.credentials,
    });
    refused(again, "not-found");
  });

  test("a personal token string with the agent prefix does not authenticate, nor an agent token with the personal prefix", async () => {
    const { workspace, mia, coder } = await team();
    const personal = await personalToken(workspace, mia.credentials, ["read"]);
    const agent = await agentToken(workspace, coder.id, mia.credentials);
    if (personal.kind !== "token" || agent.kind !== "token") {
      throw new Error("tokens expected");
    }
    const swapped = [
      agentTokenPrefix + personal.secret.slice(personalTokenPrefix.length),
      personalTokenPrefix + agent.secret.slice(agentTokenPrefix.length),
    ];
    for (const secret of swapped) {
      expect((await me(workspace, { kind: "token", secret })).status).toBe(401);
    }
    expect((await me(workspace, personal)).status).toBe(200);
    expect((await me(workspace, agent)).status).toBe(200);
  });

  test("an agent token is refused by the endpoints only people use", async () => {
    const { workspace, coder } = await team();
    const token = await agentToken(workspace, coder.id);
    for (const [method, path, body] of [
      ["GET", "/api/v1/me/tokens", undefined],
      ["GET", "/api/v1/me/identities", undefined],
      ["GET", "/api/v1/agents", undefined],
      ["POST", "/api/v1/projects", { key: "BOT", name: "Bot" }],
    ] as const) {
      refused(
        await send(workspace.app, method, path, { as: token, body }),
        "humans-only",
      );
    }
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
    const token = await agentToken(workspace, coder.id, mia.credentials);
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
    const token = await agentToken(workspace, coder.id, mia.credentials);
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

  test("GET /me for an agent lists the scopes of its token and the projects it has joined", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await createProject(workspace, mia.credentials, "OPS");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder.id, mia.credentials, [
      "read",
      "comments:write",
    ]);
    expect(Me.parse((await me(workspace, token)).body)).toEqual({
      ...coder,
      scopes: ["read", "comments:write"],
      projects: [
        { id: eng.id, key: "ENG", name: "ENG project", role: "member" },
      ],
    });
    const owner = Me.parse((await me(workspace, mia.credentials)).body);
    expect([owner.kind, owner.scopes, owner.projects.length]).toEqual([
      "human",
      ["read", "tasks:write", "comments:write"],
      2,
    ]);
  });

  test("an agent token posts agent_progress, and a person cannot", async () => {
    const { workspace, mia, coder } = await team();
    const eng = await createProject(workspace, mia.credentials, "ENG");
    await setMember(workspace, "ENG", coder.id, "member", mia.credentials);
    const token = await agentToken(workspace, coder.id, mia.credentials);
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
