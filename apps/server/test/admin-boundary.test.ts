import { randomUUID } from "node:crypto";
import {
  ChatTarget,
  CreatedInvite,
  CreatedPersonalAccessToken,
  Label,
  LabelGroup,
  problemType,
  SamlIdentityProvider,
  scopesHeldBy,
  WebhookWithSecret,
} from "@resolay/schema";
import { expect, test } from "vitest";
import {
  adminRoutes,
  type OperationId,
  validBodies,
} from "./access-contract.ts";
import { type Credentials, publicUrl, type Sent, send } from "./client.ts";
import { stubLookup } from "./dns.ts";
import { fakeSamlIdp } from "./fake-saml-idp.ts";
import {
  addAgent,
  addUser,
  adminId,
  adminPassword,
  agentToken,
  createProject,
  oauthRefused,
  oauthToken,
  personalToken,
  requestToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { newTask } from "./task-fixtures.ts";

const adminSessionOperations = new Set([
  "listAgentOAuthGrants",
  "resetUserTotp",
  "revokeAgentOAuthGrant",
  "revokeAgentToken",
  "rotateAgentSecret",
]);

const adminRequestBodies: Partial<Record<OperationId, unknown>> = validBodies;

const approvalOperationsNeedingADocument = new Set([
  "previewOAuthClientApproval",
  "approveOAuthClientDocument",
  "getOAuthClientApproval",
  "disableOAuthClientApproval",
]);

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

async function projectManagementBoundary({
  workspace,
  projectKey,
  workspaceAdminId,
  workspaceAdminKey,
  projectAdmin,
  context,
  denied,
  rest,
  allowed,
  refusal = { status: 403, type: "forbidden" },
}: {
  workspace: Workspace;
  projectKey: string;
  workspaceAdminId: string;
  workspaceAdminKey: Credentials;
  projectAdmin: Credentials;
  context: string;
  denied: () => Promise<Sent>;
  rest: () => Promise<Sent>;
  allowed: () => Promise<Sent>;
  refusal?: { status: 403 | 404; type: "forbidden" | "not-found" };
}) {
  const visible = await send(
    workspace.app,
    "GET",
    `/api/v1/projects/${projectKey}`,
    { as: workspaceAdminKey },
  );
  expectSuccess(visible, `${context}: workspace admin reads the project`);
  expect(visible.body, context).toMatchObject({ myRole: null });
  expectProblem(
    await denied(),
    refusal.status,
    refusal.type,
    `${context}: forwarded MCP`,
  );
  expectSuccess(await rest(), `${context}: REST`);
  await setMember(
    workspace,
    projectKey,
    workspaceAdminId,
    "admin",
    projectAdmin,
  );
  expectSuccess(await allowed(), `${context}: project admin through MCP`);
  const removed = await send(
    workspace.app,
    "DELETE",
    `/api/v1/projects/${projectKey}/members/${workspaceAdminId}`,
    { as: projectAdmin },
  );
  expect(removed.status, `${context}: remove project admin`).toBe(204);
}

test("every admin route has a valid request in this boundary test", () => {
  expect(Object.keys(validBodies).sort()).toEqual(
    adminRoutes.map((route) => route.operationId).sort(),
  );
});

test("REST enforces each admin and webhook route's scope, and session-only routes require a session", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const coder = await addAgent(workspace, "coder");
  const asAdmin = await personalToken(workspace, admin, ["admin"]);
  const asWebhooks = await personalToken(workspace, admin, ["webhooks:manage"]);
  const readOnly = await personalToken(workspace, admin, ["read"]);
  stubLookup("services.example.test", () => [
    { address: "203.0.113.10", family: 4 },
  ]);

  const webhook = await send(app, "POST", "/api/v1/webhooks", {
    as: admin,
    body: validBodies.createWebhook,
  });
  expect(webhook.status).toBe(201);
  const webhookId = WebhookWithSecret.parse(webhook.body).id;
  const agentWebhook = await send(
    app,
    "PUT",
    `/api/v1/agents/${coder.id}/webhook`,
    {
      as: admin,
      body: validBodies.setAgentWebhook,
    },
  );
  expect(agentWebhook.status).toBe(201);
  const idp = fakeSamlIdp({
    acsUrl: `${publicUrl.origin}/api/v1/auth/saml/corp/acs`,
    entityId: `${publicUrl.origin}/api/v1/auth/saml/corp/metadata`,
  });
  const provider = await send(app, "POST", "/api/v1/admin/identity-providers", {
    as: admin,
    body: {
      preset: "generic-saml",
      slug: "corp",
      displayName: "Corp",
      fields: { metadata: idp.metadata() },
    },
  });
  expect(provider.status).toBe(201);
  const providerId = SamlIdentityProvider.parse(provider.body).id;
  const pending = await send(app, "POST", "/api/v1/invites", {
    as: admin,
    body: { email: "pending@example.test" },
  });
  expect(pending.status).toBe(201);
  const inviteId = CreatedInvite.parse(pending.body).id;
  const oauthClient = await send(app, "POST", "/api/v1/admin/oauth-clients", {
    as: admin,
    body: {
      ...(validBodies.registerAdminOAuthClient as object),
      tokenEndpointAuthMethod: "client_secret_basic",
    },
  });
  expect(oauthClient.status).toBe(201);
  const oauthClientId = (oauthClient.body as { id: string }).id;

  const routes = adminRoutes.toSorted(
    (a, b) => Number(a.method === "delete") - Number(b.method === "delete"),
  );
  const resourceIds: Record<string, string> = {
    invites: inviteId,
    users: mia.id,
    admin: providerId,
    agents: coder.id,
    webhooks: webhookId,
  };
  const resourceIdOf = (path: string) =>
    path.startsWith("/api/v1/admin/oauth-clients/")
      ? oauthClientId
      : (resourceIds[path.split("/")[3] ?? ""] ?? "");
  for (const { method, path, operationId } of routes) {
    const webhookRoute = path.startsWith("/api/v1/webhooks");
    const target = path
      .replace("{id}", resourceIdOf(path))
      .replace("{tokenId}", randomUUID())
      .replace("{grantId}", randomUUID());
    const body = adminRequestBodies[operationId];
    const denied = await send(app, method.toUpperCase(), target, {
      as: webhookRoute ? asAdmin : readOnly,
      body,
    });
    expectProblem(
      denied,
      403,
      adminSessionOperations.has(operationId)
        ? "session-required"
        : "forbidden",
      operationId,
    );
    const allowed = await send(app, method.toUpperCase(), target, {
      as: webhookRoute ? asWebhooks : asAdmin,
      body,
    });
    if (adminSessionOperations.has(operationId)) {
      expectProblem(allowed, 403, "session-required", operationId);
    } else if (approvalOperationsNeedingADocument.has(operationId)) {
      expect(
        [401, 403],
        `${operationId}: ${JSON.stringify(allowed.body)}`,
      ).not.toContain(allowed.status);
    } else {
      expect(
        allowed.status,
        `${operationId}: ${JSON.stringify(allowed.body)}`,
      ).toBeGreaterThanOrEqual(200);
      expect(allowed.status, operationId).toBeLessThan(300);
    }
  }
}, 30_000);

test("a key holding both administrative scopes can use both REST route families", async () => {
  const workspace = await setUpWorkspace();
  const as = await personalToken(workspace, workspace.admin, [
    "admin",
    "webhooks:manage",
  ]);
  expect(
    (await send(workspace.app, "GET", "/api/v1/users", { as })).status,
  ).toBe(200);
  expect(
    (await send(workspace.app, "GET", "/api/v1/webhooks", { as })).status,
  ).toBe(200);
});

test("every session-only route requires a session before checking scope or actor kind", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const coder = await addAgent(workspace, "coder");
  const memberRead = await personalToken(workspace, mia.credentials, ["read"]);
  const memberTasks = await personalToken(workspace, mia.credentials, [
    "tasks:write",
  ]);
  const adminOnly = await personalToken(workspace, admin, ["admin"]);
  const agent = await agentToken(workspace, coder, ["read", "tasks:write"]);
  const adminUserId = await adminId(workspace);
  const missingId = randomUUID();
  const routes = [
    {
      name: "create personal access token",
      method: "POST",
      path: "/api/v1/me/tokens",
      scope: "read",
      body: { name: "session-only", scopes: ["read"] },
    },
    {
      name: "revoke personal access token",
      method: "DELETE",
      path: `/api/v1/me/tokens/${missingId}`,
      scope: "read",
    },
    {
      name: "get OAuth consent",
      method: "GET",
      path: "/api/v1/oauth/consent?request=test",
      scope: "read",
    },
    {
      name: "list OAuth grants",
      method: "GET",
      path: "/api/v1/me/oauth-grants",
      scope: "read",
    },
    {
      name: "revoke OAuth grant",
      method: "DELETE",
      path: `/api/v1/me/oauth-grants/${missingId}`,
      scope: "read",
    },
    {
      name: "link identity",
      method: "POST",
      path: "/api/v1/me/identities/corp/link",
      scope: "read",
    },
    {
      name: "unlink identity",
      method: "DELETE",
      path: `/api/v1/me/identities/${missingId}`,
      scope: "read",
    },
    {
      name: "start two-factor enrollment",
      method: "POST",
      path: "/api/v1/me/totp/enrollment",
      scope: "read",
      body: { password: adminPassword },
    },
    {
      name: "enable two-factor authentication",
      method: "PUT",
      path: "/api/v1/me/totp",
      scope: "read",
      body: { enrollmentToken: "test", code: "123456" },
    },
    {
      name: "disable two-factor authentication",
      method: "DELETE",
      path: "/api/v1/me/totp",
      scope: "read",
      body: { code: "123456" },
    },
    {
      name: "regenerate recovery codes",
      method: "POST",
      path: "/api/v1/me/totp/recovery-codes",
      scope: "read",
      body: { code: "123456" },
    },
    {
      name: "reset another person's two-factor authentication",
      method: "DELETE",
      path: `/api/v1/users/${mia.id}/totp`,
      scope: "admin",
    },
    {
      name: "rotate agent secret",
      method: "POST",
      path: `/api/v1/agents/${coder.id}/rotate-secret`,
      scope: "admin",
    },
    {
      name: "revoke agent token",
      method: "DELETE",
      path: `/api/v1/agents/${coder.id}/tokens/${missingId}`,
      scope: "admin",
    },
    {
      name: "create push subscription",
      method: "POST",
      path: "/api/v1/me/push-subscriptions",
      scope: "tasks:write",
      body: {
        endpoint: "https://push.example.test/test",
        keys: { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) },
        expirationTime: null,
        vapidPublicKey: "test",
        channel: "desktop",
      },
    },
    {
      name: "test push subscriptions",
      method: "POST",
      path: "/api/v1/me/push-subscriptions/test",
      scope: "tasks:write",
    },
  ] as const;
  const exact = {
    read: memberRead,
    "tasks:write": memberTasks,
    admin: adminOnly,
  };
  const missing = {
    read: memberTasks,
    "tasks:write": memberRead,
    admin: memberRead,
  };
  const forwardedAdmin = await personalToken(workspace, admin, ["admin"]);
  const forwardedOAuth = await oauthToken(workspace, adminUserId);

  for (const route of routes) {
    const callers = [
      { name: "personal key holding the route scope", as: exact[route.scope] },
      {
        name: "personal key lacking the route scope",
        as: missing[route.scope],
      },
      {
        name: "personal key forwarded from MCP",
        as: route.scope === "admin" ? forwardedAdmin : exact[route.scope],
        mcpEndpoint: "/mcp" as const,
      },
      { name: "agent credential", as: agent },
      {
        name: "OAuth credential forwarded from MCP",
        as: forwardedOAuth,
        mcpEndpoint: "/mcp" as const,
      },
    ];
    for (const caller of callers) {
      const sent = await send(app, route.method, route.path, {
        as: caller.as,
        body: "body" in route ? route.body : undefined,
        ...(caller.mcpEndpoint === undefined
          ? {}
          : { mcpEndpoint: caller.mcpEndpoint }),
      });
      expectProblem(
        sent,
        403,
        "session-required",
        `${route.name}: ${caller.name}`,
      );
    }
  }
}, 30_000);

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

test("an admin key with admin still gets session-required on routes that require a session", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const as = await personalToken(workspace, admin, [...scopesHeldBy("admin")]);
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
    const sent = await send(app, method, path, { as, body });
    expectProblem(sent, 403, "session-required", `${method} ${path}`);
  }
});

test("a personal API key must name at least one scope", async () => {
  const { app, admin } = await setUpWorkspace();
  const sent = await send(app, "POST", "/api/v1/me/tokens", {
    as: admin,
    body: { name: "empty", scopes: [] },
  });
  expectProblem(sent, 400, "validation");
});

test("a member cannot create a personal API key holding admin", async () => {
  const workspace = await setUpWorkspace();
  const { credentials } = await addUser(
    workspace,
    "mia",
    "member",
    "mia@example.test",
  );
  const sent = await send(workspace.app, "POST", "/api/v1/me/tokens", {
    as: credentials,
    body: { name: "admin key", scopes: ["admin"] },
  });
  expectProblem(sent, 403, "scope-exceeds-caller");
});

test("an agent cannot obtain an access token holding admin", async () => {
  const workspace = await setUpWorkspace();
  const agent = await addAgent(workspace, "coder");
  oauthRefused(
    await requestToken(workspace, agent, {
      grant_type: "client_credentials",
      scope: "admin",
    }),
    400,
    "invalid_scope",
  );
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
  async ({ change, status, type }) => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const mia = await addUser(workspace, "mia", "admin", "mia@example.test");
    const as = await personalToken(workspace, mia.credentials, [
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
    for (const path of routes) {
      expectProblem(await send(app, "GET", path, { as }), status, type);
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

  expectProblem(await change(), 403, "forbidden");
  await setMember(workspace, project.key, userId, "member", mia.credentials);
  expectProblem(await change(), 403, "forbidden");
  await setMember(workspace, project.key, userId, "admin", mia.credentials);
  const updated = await change();
  expect(updated.status).toBe(200);
  expect(updated.body).toMatchObject({ name: "Renamed", myRole: "admin" });
});

test("forwarded MCP project membership changes require a project admin role", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const noah = await addUser(workspace, "noah");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const workspaceAdminId = await adminId(workspace);
  const workspaceAdminKey = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const path = `/api/v1/projects/${project.key}/members/${noah.id}`;
  const membership = { role: "member" };

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "add a project member",
    denied: () =>
      send(app, "PUT", path, {
        as: workspaceAdminKey,
        body: membership,
        mcpEndpoint: "/mcp",
      }),
    rest: () =>
      send(app, "PUT", path, { as: workspaceAdminKey, body: membership }),
    allowed: () =>
      send(app, "PUT", path, {
        as: workspaceAdminKey,
        body: membership,
        mcpEndpoint: "/mcp",
      }),
  });

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "remove another project member",
    denied: () =>
      send(app, "DELETE", path, {
        as: workspaceAdminKey,
        mcpEndpoint: "/mcp",
      }),
    rest: () => send(app, "DELETE", path, { as: workspaceAdminKey }),
    allowed: async () => {
      await setMember(
        workspace,
        project.key,
        noah.id,
        "member",
        mia.credentials,
      );
      return send(app, "DELETE", path, {
        as: workspaceAdminKey,
        mcpEndpoint: "/mcp",
      });
    },
  });
}, 30_000);

test("forwarded MCP status create, update, and delete require a project admin role", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const workspaceAdminId = await adminId(workspace);
  const workspaceAdminKey = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const create = (name: string, as: Credentials, mcp = false) =>
    send(app, "POST", `/api/v1/projects/${project.key}/statuses`, {
      as,
      body: { name, type: "started", color: "#f2994a" },
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  const createOwnedStatus = async (name: string) => {
    const sent = await create(name, mia.credentials);
    expectSuccess(sent, `create ${name}`);
    return (sent.body as { id: string }).id;
  };

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "create a project status",
    denied: () => create("REST-created status", workspaceAdminKey, true),
    rest: () => create("REST-created status", workspaceAdminKey),
    allowed: () => create("MCP-created status", workspaceAdminKey, true),
  });

  const statusId = await createOwnedStatus("Status to update");
  const updatePath = `/api/v1/statuses/${statusId}`;
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "update a project status",
    denied: () =>
      send(app, "PATCH", updatePath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated status" },
        mcpEndpoint: "/mcp",
      }),
    rest: () =>
      send(app, "PATCH", updatePath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated status" },
      }),
    allowed: () =>
      send(app, "PATCH", updatePath, {
        as: workspaceAdminKey,
        body: { name: "MCP-updated status" },
        mcpEndpoint: "/mcp",
      }),
  });

  const deleteStatus = await createOwnedStatus("Status to delete");
  const listed = await send(
    app,
    "GET",
    `/api/v1/projects/${project.key}/statuses`,
    { as: mia.credentials },
  );
  expectSuccess(listed, "list project statuses for a move target");
  const moveTo = (listed.body as { data: { id: string }[] }).data[0]?.id;
  if (moveTo === undefined) throw new Error("The project has no status");
  const removeStatus = (id: string, mcp = false) =>
    send(app, "DELETE", `/api/v1/statuses/${id}?moveTo=${moveTo}`, {
      as: workspaceAdminKey,
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "delete a project status",
    denied: () => removeStatus(deleteStatus, true),
    rest: () => removeStatus(deleteStatus),
    allowed: async () =>
      removeStatus(await createOwnedStatus("MCP-delete status"), true),
  });
}, 30_000);

test("forwarded MCP project chat integration list, create, update, and delete require a project admin role", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const workspaceAdminId = await adminId(workspace);
  const workspaceAdminKey = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const chatTarget = ChatTarget.options[0];
  const projectChatPath = `/api/v1/projects/${project.key}/chat-integrations`;
  const integration = async (url: string, as: Credentials, mcp = false) =>
    send(app, "POST", projectChatPath, {
      as,
      body: { target: chatTarget, url },
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  const createOwnedIntegration = async (url: string) => {
    const sent = await integration(url, mia.credentials);
    expectSuccess(sent, "create a project chat integration");
    return (sent.body as { id: string }).id;
  };

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "list project chat integrations",
    denied: () =>
      send(app, "GET", projectChatPath, {
        as: workspaceAdminKey,
        mcpEndpoint: "/mcp",
      }),
    rest: () => send(app, "GET", projectChatPath, { as: workspaceAdminKey }),
    allowed: () =>
      send(app, "GET", projectChatPath, {
        as: workspaceAdminKey,
        mcpEndpoint: "/mcp",
      }),
  });

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "create a project chat integration",
    denied: () =>
      integration("http://127.0.0.1:3010/rest-create", workspaceAdminKey, true),
    rest: () =>
      integration("http://127.0.0.1:3010/rest-create", workspaceAdminKey),
    allowed: () =>
      integration("http://127.0.0.1:3010/mcp-create", workspaceAdminKey, true),
  });

  const updateId = await createOwnedIntegration(
    "http://127.0.0.1:3010/update-seed",
  );
  const updatePath = `/api/v1/chat-integrations/${updateId}`;
  const update = (url: string, mcp = false) =>
    send(app, "PATCH", updatePath, {
      as: workspaceAdminKey,
      body: { url },
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "update a project chat integration",
    refusal: { status: 404, type: "not-found" },
    denied: () => update("http://127.0.0.1:3010/rest-update", true),
    rest: () => update("http://127.0.0.1:3010/rest-update"),
    allowed: () => update("http://127.0.0.1:3010/mcp-update", true),
  });

  const deleteId = await createOwnedIntegration(
    "http://127.0.0.1:3010/delete-seed",
  );
  const remove = (id: string, mcp = false) =>
    send(app, "DELETE", `/api/v1/chat-integrations/${id}`, {
      as: workspaceAdminKey,
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "delete a project chat integration",
    refusal: { status: 404, type: "not-found" },
    denied: () => remove(deleteId, true),
    rest: () => remove(deleteId),
    allowed: async () =>
      remove(
        await createOwnedIntegration("http://127.0.0.1:3010/mcp-delete"),
        true,
      ),
  });
}, 30_000);

test("forwarded MCP project labels support create, update, and delete, and project label groups support create and update", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const workspaceAdminId = await adminId(workspace);
  const workspaceAdminKey = await personalToken(workspace, admin, [
    "read",
    "tasks:write",
    "admin",
  ]);
  const createLabel = (name: string, as: Credentials) =>
    send(app, "POST", "/api/v1/labels", {
      as,
      body: { name, color: "#82868e", projectId: project.id },
    });
  const createOwnedLabel = async (name: string) => {
    const sent = await createLabel(name, mia.credentials);
    expectSuccess(sent, `create project label ${name}`);
    return (sent.body as { id: string }).id;
  };
  const createGroup = (name: string, as: Credentials) =>
    send(app, "POST", "/api/v1/label-groups", {
      as,
      body: { name, projectId: project.id },
    });
  const createOwnedGroup = async (name: string) => {
    const sent = await createGroup(name, mia.credentials);
    expectSuccess(sent, `create project label group ${name}`);
    return (sent.body as { id: string }).id;
  };

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "create a project label",
    denied: () =>
      send(app, "POST", "/api/v1/labels", {
        as: workspaceAdminKey,
        body: {
          name: "REST-created label",
          color: "#82868e",
          projectId: project.id,
        },
        mcpEndpoint: "/mcp",
      }),
    rest: () => createLabel("REST-created label", workspaceAdminKey),
    allowed: () =>
      send(app, "POST", "/api/v1/labels", {
        as: workspaceAdminKey,
        body: {
          name: "MCP-created label",
          color: "#82868e",
          projectId: project.id,
        },
        mcpEndpoint: "/mcp",
      }),
  });

  const labelId = await createOwnedLabel("Label to update");
  const labelPath = `/api/v1/labels/${labelId}`;
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "update a project label",
    denied: () =>
      send(app, "PATCH", labelPath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated label" },
        mcpEndpoint: "/mcp",
      }),
    rest: () =>
      send(app, "PATCH", labelPath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated label" },
      }),
    allowed: () =>
      send(app, "PATCH", labelPath, {
        as: workspaceAdminKey,
        body: { name: "MCP-updated label" },
        mcpEndpoint: "/mcp",
      }),
  });

  const deleteLabelId = await createOwnedLabel("Label to delete");
  const deleteLabel = (id: string, mcp = false) =>
    send(app, "DELETE", `/api/v1/labels/${id}`, {
      as: workspaceAdminKey,
      ...(mcp ? { mcpEndpoint: "/mcp" as const } : {}),
    });
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "delete a project label",
    denied: () => deleteLabel(deleteLabelId, true),
    rest: () => deleteLabel(deleteLabelId),
    allowed: async () =>
      deleteLabel(await createOwnedLabel("MCP-delete label"), true),
  });

  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "create a project label group",
    denied: () =>
      send(app, "POST", "/api/v1/label-groups", {
        as: workspaceAdminKey,
        body: { name: "REST-created group", projectId: project.id },
        mcpEndpoint: "/mcp",
      }),
    rest: () => createGroup("REST-created group", workspaceAdminKey),
    allowed: () =>
      send(app, "POST", "/api/v1/label-groups", {
        as: workspaceAdminKey,
        body: { name: "MCP-created group", projectId: project.id },
        mcpEndpoint: "/mcp",
      }),
  });

  const groupId = await createOwnedGroup("Group to update");
  const groupPath = `/api/v1/label-groups/${groupId}`;
  await projectManagementBoundary({
    workspace,
    projectKey: project.key,
    workspaceAdminId,
    workspaceAdminKey,
    projectAdmin: mia.credentials,
    context: "update a project label group",
    denied: () =>
      send(app, "PATCH", groupPath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated group" },
        mcpEndpoint: "/mcp",
      }),
    rest: () =>
      send(app, "PATCH", groupPath, {
        as: workspaceAdminKey,
        body: { name: "REST-updated group" },
      }),
    allowed: () =>
      send(app, "PATCH", groupPath, {
        as: workspaceAdminKey,
        body: { name: "MCP-updated group" },
        mcpEndpoint: "/mcp",
      }),
  });
}, 30_000);

test("member sessions, member keys, admin keys without admin, and agents get route-specific refusals on administrative routes", async () => {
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
      expect(
        [sent.status, sent.body],
        `${caller} ${route.method.toUpperCase()} ${route.path}`,
      ).toMatchObject([
        403,
        {
          type: problemType(
            adminSessionOperations.has(route.operationId) &&
              caller !== "member session"
              ? "session-required"
              : "forbidden",
          ),
        },
      ]);
    }
  }
}, 30_000);

async function unjoinedProject() {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const project = await createProject(workspace, mia.credentials, "OPS");
  const task = await newTask(workspace, mia.credentials, {
    projectId: project.id,
    title: "Rotate the keys",
  });
  const workspaceAdminId = await adminId(workspace);
  const scopes = ["read", "tasks:write", "comments:write"];
  return {
    workspace,
    app,
    admin,
    mia,
    project,
    task,
    workspaceAdminId,
    limited: await personalToken(workspace, admin, scopes),
    full: await personalToken(workspace, admin, [...scopes, "admin"]),
    member: await personalToken(workspace, mia.credentials, scopes),
    oauth: await oauthToken(workspace, workspaceAdminId),
  };
}

test("managing a project outside the admin's memberships requires the admin scope", async () => {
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
    expectProblem(await request(limited), 403, "forbidden", name);
    expectSuccess(await request(full), `${name}: token with admin`);
    expectSuccess(await request(admin), `${name}: session`);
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

test("an admin's token without the admin scope still reads and writes tasks in every project", async () => {
  const { app, project, task, limited } = await unjoinedProject();
  const requests: [method: string, path: string, body?: unknown][] = [
    ["GET", `/api/v1/projects/${project.key}`],
    ["GET", `/api/v1/tasks/${task.identifier}`],
    ["POST", "/api/v1/tasks", { projectId: project.id, title: "New task" }],
    ["PATCH", `/api/v1/tasks/${task.identifier}`, { priority: 2 }],
    ["POST", `/api/v1/tasks/${task.identifier}/comments`, { body: "Done." }],
  ];
  for (const [method, path, body] of requests) {
    for (const headers of [{}, { "Resolay-Client": "mcp" }]) {
      expectSuccess(
        await send(app, method, path, { as: limited, body, headers }),
        `${method} ${path} ${JSON.stringify(headers)}`,
      );
    }
  }
});

test("an admin's OAuth connection reads and writes tasks in every project without managing it", async () => {
  const { app, project, task, oauth } = await unjoinedProject();
  const over = { as: oauth, mcpEndpoint: "/mcp" } as const;
  const path = `/api/v1/projects/${project.key}`;
  expectSuccess(await send(app, "GET", path, over), "read the project");
  expectSuccess(
    await send(app, "PATCH", `/api/v1/tasks/${task.identifier}`, {
      ...over,
      body: { priority: 2 },
    }),
    "change a task",
  );
  expectProblem(
    await send(app, "PATCH", path, { ...over, body: { name: "Renamed" } }),
    403,
    "forbidden",
  );
  expectProblem(
    await send(app, "POST", "/api/v1/labels", {
      ...over,
      body: { name: "Shared", color: "#82868e" },
    }),
    403,
    "forbidden",
  );
  const events = await send(app, "GET", "/api/v1/events?limit=500", over);
  expect(events.status).toBe(200);
  expect(events.text).not.toContain("mia@example.test");
  expect(events.text).not.toContain(project.id);
});

test("the webhooks:manage scope alone covers the webhooks of every owner", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const noah = await addUser(workspace, "noah", "admin", "noah@example.test");
  stubLookup("services.example.test", () => [
    { address: "203.0.113.10", family: 4 },
  ]);
  const created = await send(app, "POST", "/api/v1/webhooks", {
    as: noah.credentials,
    body: validBodies.createWebhook,
  });
  const { id } = WebhookWithSecret.parse(created.body);
  const as = await personalToken(workspace, admin, ["webhooks:manage"]);
  expectSuccess(
    await send(app, "GET", `/api/v1/webhooks/${id}`, { as }),
    "read another owner's webhook",
  );
});
