import { randomUUID } from "node:crypto";
import {
  ChatTarget,
  CreatedPersonalAccessToken,
  Label,
  LabelGroup,
  problemType,
  scopesHeldBy,
} from "@resolay/schema";
import { expect, test } from "vitest";
import {
  adminRoutes,
  type OperationId,
  validBodies,
} from "./access-contract.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  addUser,
  adminId,
  adminPassword,
  agentToken,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";

const adminSessionOperations = new Set([
  "connectGitHub",
  "createGitHubManifest",
  "disconnectGitHub",
  "listAgentOAuthGrants",
  "replaceGitHubPrivateKey",
  "replaceGitHubWebhookSecret",
  "resetUserTotp",
  "revokeAgentOAuthGrant",
  "revokeAgentToken",
  "rotateAgentSecret",
]);

const adminRequestBodies: Partial<Record<OperationId, unknown>> = validBodies;

function expectProblem(
  sent: Sent,
  status: number,
  type: Parameters<typeof problemType>[0],
  context?: string,
) {
  expect([sent.status, sent.body], context).toMatchObject([
    status,
    { type: problemType(type) },
  ]);
}

function expectSuccess(sent: Sent, context: string) {
  expect(
    sent.status,
    `${context}: ${JSON.stringify(sent.body)}`,
  ).toBeGreaterThanOrEqual(200);
  expect(sent.status, context).toBeLessThan(300);
}

test("every admin route has a valid request in this boundary test", () => {
  expect(Object.keys(validBodies).sort()).toEqual(
    adminRoutes.map((route) => route.operationId).sort(),
  );
});

test("forwarded MCP requests and the MCP client header deny every admin and webhook route", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const adminKey = await personalToken(workspace, admin, [
    ...scopesHeldBy("admin"),
  ]);
  const userId = await adminId(workspace);
  const callers = {
    "personal key forwarded from /mcp": { as: adminKey, mcpEndpoint: "/mcp" },
    "personal key forwarded from /mcp/readonly": {
      as: adminKey,
      mcpEndpoint: "/mcp/readonly",
    },
    "OAuth token forwarded from /mcp": {
      as: await oauthToken(workspace, userId),
      mcpEndpoint: "/mcp",
    },
    "OAuth token forwarded from /mcp/readonly": {
      as: await oauthToken(workspace, userId, { resource: "/mcp/readonly" }),
      mcpEndpoint: "/mcp/readonly",
    },
    "personal key with MCP header": {
      as: adminKey,
      headers: { "Resolay-Client": "mcp" },
    },
    "admin session with MCP header": {
      as: admin,
      headers: { "Resolay-Client": "mcp" },
    },
  } as const;
  for (const { method, path, operationId } of adminRoutes) {
    const target = path
      .replace("{id}", userId)
      .replace("{tokenId}", randomUUID())
      .replace("{grantId}", randomUUID());
    for (const [name, options] of Object.entries(callers)) {
      const sent = await send(app, method.toUpperCase(), target, {
        ...options,
        body: adminRequestBodies[operationId],
      });
      expectProblem(
        sent,
        403,
        adminSessionOperations.has(operationId) && options.as.kind !== "session"
          ? "session-required"
          : "forbidden",
        `${name}: ${operationId}`,
      );
    }
  }
}, 30_000);

test("an admin key with every scope, the same key forwarded from MCP and a forwarded OAuth token get session-required on routes that require a session", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const key = await personalToken(workspace, admin, [...scopesHeldBy("admin")]);
  const oauth = await oauthToken(workspace, await adminId(workspace));
  const callers = {
    "admin key": { as: key },
    "admin key forwarded from MCP": { as: key, mcpEndpoint: "/mcp" },
    "OAuth token forwarded from MCP": { as: oauth, mcpEndpoint: "/mcp" },
  } as const;
  const id = randomUUID();
  const requests = [
    ["POST", "/api/v1/me/tokens", { name: "test", scopes: ["read"] }],
    ["DELETE", `/api/v1/me/tokens/${id}`],
    ["GET", "/api/v1/oauth/consent?request=test"],
    ["GET", "/api/v1/me/oauth-grants"],
    ["DELETE", `/api/v1/me/oauth-grants/${id}`],
    ["POST", "/api/v1/me/identities/corp/link"],
    ["DELETE", `/api/v1/me/identities/${id}`],
    ["POST", "/api/v1/me/totp/enrollment", { password: adminPassword }],
    ["PUT", "/api/v1/me/totp", { enrollmentToken: "test", code: "123456" }],
    ["DELETE", "/api/v1/me/totp", { code: "123456" }],
    ["POST", "/api/v1/me/totp/recovery-codes", { code: "123456" }],
    [
      "POST",
      "/api/v1/me/push-subscriptions",
      {
        endpoint: "https://push.example.test/test",
        keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
        expirationTime: null,
        vapidPublicKey: "test",
        channel: "desktop",
      },
    ],
    ["POST", "/api/v1/me/push-subscriptions/test"],
  ] as const;
  for (const [method, path, body] of requests) {
    for (const [name, caller] of Object.entries(callers)) {
      const sent = await send(app, method, path, { ...caller, body });
      expectProblem(
        sent,
        403,
        "session-required",
        `${name}: ${method} ${path}`,
      );
    }
  }
}, 30_000);

test("a personal API key must name at least one scope", async () => {
  const { app, admin } = await setUpWorkspace();
  const sent = await send(app, "POST", "/api/v1/me/tokens", {
    as: admin,
    body: { name: "empty", scopes: [] },
  });
  expectProblem(sent, 400, "validation");
});

test.each([
  {
    state: "demoted",
    change: { role: "member" },
    status: 403,
    type: "forbidden",
  },
  {
    state: "deactivated",
    change: { deactivated: true },
    status: 401,
    type: "unauthenticated",
  },
] as const)(
  "a $state admin's existing key gets $status on the next REST request",
  async ({ state, change, status, type }) => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia", "admin", "mia@example.test");
    const as = await personalToken(workspace, mia.credentials, [
      "read",
      "admin",
      "webhooks:manage",
    ]);
    const routes = ["/api/v1/users", "/api/v1/webhooks"];
    for (const path of routes) {
      expect((await send(app, "GET", path, { as })).status).toBe(200);
    }
    const updated = await send(app, "PATCH", `/api/v1/users/${mia.id}`, {
      as: admin,
      body: change,
    });
    expect(updated.status).toBe(200);
    expectProblem(
      await send(app, "GET", "/api/v1/users", { as }),
      status,
      type,
    );
    const webhooks = await send(app, "GET", "/api/v1/webhooks", { as });
    if (state === "demoted") {
      expect([webhooks.status, webhooks.body]).toEqual([
        200,
        { data: [], nextCursor: null },
      ]);
    } else {
      expectProblem(webhooks, status, type);
    }
  },
);

test("a revoked admin key gets 401 on the next REST request", async () => {
  const { app, admin } = await setUpWorkspace();
  const created = await send(app, "POST", "/api/v1/me/tokens", {
    as: admin,
    body: { name: "admin key", scopes: ["admin"] },
  });
  expect(created.status).toBe(201);
  const { id, secret } = CreatedPersonalAccessToken.parse(created.body);
  const as = { kind: "token", secret } as const;
  expect((await send(app, "GET", "/api/v1/users", { as })).status).toBe(200);
  expect(
    (await send(app, "DELETE", `/api/v1/me/tokens/${id}`, { as: admin }))
      .status,
  ).toBe(204);
  expectProblem(
    await send(app, "GET", "/api/v1/users", { as }),
    401,
    "unauthenticated",
  );
});

test("MCP forbids creating, editing and deleting workspace labels and editing workspace label groups", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const as = await personalToken(workspace, admin, ["tasks:write", "admin"]);
  const input = { name: "Review", color: "#82868e" };
  const created = await send(app, "POST", "/api/v1/labels", {
    as,
    body: input,
  });
  expect(created.status).toBe(201);
  const labelPath = `/api/v1/labels/${Label.parse(created.body).id}`;
  const createdGroup = await send(app, "POST", "/api/v1/label-groups", {
    as,
    body: { name: "Priority" },
  });
  expect(createdGroup.status).toBe(201);
  const groupPath = `/api/v1/label-groups/${LabelGroup.parse(createdGroup.body).id}`;
  const requests = [
    ["POST", "/api/v1/labels", { ...input, name: "New label" }],
    ["PATCH", labelPath, { name: "Renamed label" }],
    ["DELETE", labelPath],
    ["POST", "/api/v1/label-groups", { name: "New group" }],
    ["PATCH", groupPath, { name: "Renamed group" }],
  ] as const;
  for (const [method, path, body] of requests) {
    const sent = await send(app, method, path, {
      as,
      body,
      mcpEndpoint: "/mcp",
    });
    expectProblem(sent, 403, "forbidden", `${method} ${path}`);
  }
}, 30_000);

test("MCP project management requires a project admin role even for workspace admins", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const as = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const userId = await adminId(workspace);
  const path = `/api/v1/projects/${project.key}`;
  const change = () =>
    send(app, "PATCH", path, {
      as,
      body: { name: "Renamed" },
      headers: { "Resolay-Client": "mcp" },
    });

  expectProblem(await change(), 404, "not-found");
  await setMember(workspace, project.key, userId, "member", mia.credentials);
  expectProblem(await change(), 403, "forbidden");
  await setMember(workspace, project.key, userId, "admin", mia.credentials);
  const updated = await change();
  expect(updated.status).toBe(200);
  expect(updated.body).toMatchObject({ name: "Renamed", myRole: "admin" });
});

test("forwarded MCP requests that manage a project's members, statuses, chat integrations, labels and label groups require a project admin role", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const noah = await addUser(workspace, "noah");
  const { id: projectId } = await createProject(
    workspace,
    mia.credentials,
    "OPS",
  );
  const workspaceAdminId = await adminId(workspace);
  const as = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const project = "/api/v1/projects/OPS";
  const member = `${project}/members/${noah.id}`;
  const statuses = `${project}/statuses`;
  const chats = `${project}/chat-integrations`;
  const labels = "/api/v1/labels";
  const groups = "/api/v1/label-groups";

  let made = 0;
  const renamed = () => ({ name: `name-${++made}` });
  const moved = () => ({ url: `http://127.0.0.1:3010/${++made}` });
  const status = () => ({ ...renamed(), type: "started", color: "#f2994a" });
  const chat = () => ({ ...moved(), target: ChatTarget.options[0] });
  const label = () => ({ ...renamed(), color: "#82868e", projectId });
  const group = () => ({ ...renamed(), projectId });
  const owned = async (path: string, body: unknown) => {
    const sent = await send(app, "POST", path, { as: mia.credentials, body });
    expectSuccess(sent, `create at ${path}`);
    return (sent.body as { id: string }).id;
  };
  const listed = await send(app, "GET", statuses, { as: mia.credentials });
  expectSuccess(listed, "list project statuses for a move target");
  const moveTo = (listed.body as { data: { id: string }[] }).data[0]?.id;
  if (moveTo === undefined) throw new Error("The project has no status");

  const ownedStatus = async () =>
    `/api/v1/statuses/${await owned(statuses, status())}`;
  const ownedChat = async () =>
    `/api/v1/chat-integrations/${await owned(chats, chat())}`;
  const ownedLabel = async () => `${labels}/${await owned(labels, label())}`;
  const ownedGroup = async () => `${groups}/${await owned(groups, group())}`;
  const joinedMember = async () => {
    await setMember(workspace, "OPS", noah.id, "member", mia.credentials);
    return member;
  };
  const noBody = () => undefined;
  const problems = { 403: "forbidden", 404: "not-found" } as const;
  const operations = [
    ["PUT", () => member, () => ({ role: "member" }), 403],
    ["DELETE", joinedMember, noBody, 403],
    ["POST", () => statuses, status, 403],
    ["PATCH", ownedStatus, renamed, 403],
    [
      "DELETE",
      async () => `${await ownedStatus()}?moveTo=${moveTo}`,
      noBody,
      403,
    ],
    ["GET", () => chats, noBody, 403],
    ["POST", () => chats, chat, 403],
    ["PATCH", ownedChat, moved, 404],
    ["DELETE", ownedChat, noBody, 404],
    ["POST", () => labels, label, 403],
    ["PATCH", ownedLabel, renamed, 403],
    ["DELETE", ownedLabel, noBody, 403],
    ["POST", () => groups, group, 403],
    ["PATCH", ownedGroup, renamed, 403],
  ] as const;

  const join = (role: "member" | "admin") =>
    setMember(workspace, "OPS", workspaceAdminId, role, mia.credentials);
  for (const [method, target, body, memberStatus] of operations) {
    const path = await target();
    const context = `${method} ${path}`;
    const input = body();
    const overMcp = (to: string, sent: unknown) =>
      send(app, method, to, { as, body: sent, mcpEndpoint: "/mcp" });
    expectProblem(
      await send(app, "GET", project, { as }),
      404,
      "not-found",
      `${context}: the project`,
    );
    expectProblem(
      await overMcp(path, input),
      404,
      "not-found",
      `${context}: outside the project`,
    );
    await join("member");
    expectProblem(
      await overMcp(path, input),
      memberStatus,
      problems[memberStatus],
      `${context}: project member`,
    );
    expectSuccess(
      await send(app, method, path, { as, body: input }),
      `${context}: project member through REST`,
    );
    await join("admin");
    expectSuccess(
      await overMcp(await target(), body()),
      `${context}: project admin`,
    );
    const left = await send(
      app,
      "DELETE",
      `${project}/members/${workspaceAdminId}`,
      { as: mia.credentials },
    );
    expect(left.status, `${context}: leave the project`).toBe(204);
  }
}, 30_000);

test("member sessions, member keys, admin keys without admin, and agents get route-specific refusals on administrative routes, and no workspace, actor or agent row changes", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const coder = await addAgent(workspace, "coder");
  const callers = {
    "member session": mia.credentials,
    "member token": await personalToken(workspace, mia.credentials, [
      ...scopesHeldBy("member"),
    ]),
    "admin token without admin scope": await personalToken(
      workspace,
      workspace.admin,
      ["read"],
    ),
    "agent token": await agentToken(workspace, coder, [
      ...scopesHeldBy("agent"),
    ]),
  };
  const stored = async () => {
    const { rows } = await workspace.pool.query(
      "SELECT to_jsonb(workspace) AS row FROM workspace UNION ALL SELECT to_jsonb(actor) FROM actor UNION ALL SELECT to_jsonb(agent) FROM agent ORDER BY row",
    );
    return rows;
  };
  const before = await stored();
  for (const route of adminRoutes) {
    const path = route.path
      .replace("{id}", coder.id)
      .replace("{tokenId}", randomUUID())
      .replace("{grantId}", randomUUID());
    for (const [caller, as] of Object.entries(callers)) {
      const sent = await send(workspace.app, route.method.toUpperCase(), path, {
        as,
        body: adminRequestBodies[route.operationId],
      });
      const memberOnWebhooks =
        (caller === "member session" || caller === "member token") &&
        route.path.startsWith("/api/v1/webhooks");
      if (memberOnWebhooks && route.operationId === "listWebhooks") {
        expect(
          [sent.status, sent.body],
          `${caller} ${route.method.toUpperCase()} ${route.path}`,
        ).toEqual([200, { data: [], nextCursor: null }]);
        continue;
      }
      const memberMissingWebhook =
        memberOnWebhooks && route.operationId !== "createWebhook";
      expect(
        [sent.status, sent.body],
        `${caller} ${route.method.toUpperCase()} ${route.path}`,
      ).toMatchObject(
        memberMissingWebhook
          ? [404, { type: problemType("not-found") }]
          : [
              403,
              {
                type: problemType(
                  adminSessionOperations.has(route.operationId) &&
                    caller !== "member session"
                    ? "session-required"
                    : "forbidden",
                ),
              },
            ],
      );
    }
  }
  expect(await stored()).toEqual(before);
}, 30_000);

async function unjoinedProject() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const workspaceAdminId = await adminId(workspace);
  const scopes = ["read", "tasks:write", "comments:write"];
  return {
    workspace,
    app,
    admin,
    mia,
    project,
    workspaceAdminId,
    limited: await personalToken(workspace, admin, scopes),
    full: await personalToken(workspace, admin, [...scopes, "admin"]),
    member: await personalToken(workspace, mia.credentials, scopes),
  };
}

test("managing a team as a workspace owner requires membership and the admin scope", async () => {
  const { workspace, app, admin, mia, project, workspaceAdminId, ...tokens } =
    await unjoinedProject();
  const { limited, full, member } = tokens;
  const path = `/api/v1/projects/${project.key}`;
  let made = 0;
  const requests = {
    "rename the project": (as: Credentials) =>
      send(app, "PATCH", path, { as, body: { name: `Name ${++made}` } }),
    "set a member": (as: Credentials) =>
      send(app, "PUT", `${path}/members/${mia.id}`, {
        as,
        body: { role: "admin" },
      }),
    "create a status": (as: Credentials) =>
      send(app, "POST", `${path}/statuses`, {
        as,
        body: { name: `Status ${++made}`, type: "started", color: "#f2994a" },
      }),
    "create a label": (as: Credentials) =>
      send(app, "POST", "/api/v1/labels", {
        as,
        body: {
          name: `Label ${++made}`,
          color: "#82868e",
          projectId: project.id,
        },
      }),
    "list chat integrations": (as: Credentials) =>
      send(app, "GET", `${path}/chat-integrations`, { as }),
  };
  for (const [name, request] of Object.entries(requests)) {
    expectProblem(await request(limited), 404, "not-found", name);
    expectProblem(await request(full), 404, "not-found", name);
    expectProblem(await request(admin), 404, "not-found", name);
    expectSuccess(await request(member), `${name}: project admin's token`);
  }
  await setMember(
    workspace,
    project.key,
    workspaceAdminId,
    "member",
    mia.credentials,
  );
  for (const [name, request] of Object.entries(requests)) {
    expectProblem(await request(limited), 403, "forbidden", name);
    expectSuccess(await request(full), `${name}: token with admin`);
    expectSuccess(await request(admin), `${name}: session`);
  }
  await setMember(
    workspace,
    project.key,
    workspaceAdminId,
    "admin",
    mia.credentials,
  );
  for (const [name, request] of Object.entries(requests)) {
    expectSuccess(await request(limited), `${name}: joined as project admin`);
  }
}, 30_000);

test("an admin's OAuth connection reads only the events of a member from a project the admin has not joined", async () => {
  const { workspace, app, project, workspaceAdminId } = await unjoinedProject();
  const events = await send(app, "GET", "/api/v1/events?limit=500", {
    as: await oauthToken(workspace, workspaceAdminId),
    mcpEndpoint: "/mcp",
  });
  expect(events.status).toBe(200);
  expect(events.text).not.toContain("mia@example.test");
  expect(events.text).not.toContain(project.id);
});
