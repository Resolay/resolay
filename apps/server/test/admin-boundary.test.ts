import { randomUUID } from "node:crypto";
import {
  CreatedInvite,
  CreatedPersonalAccessToken,
  contractRoutes,
  Label,
  LabelGroup,
  problemType,
  SamlIdentityProvider,
  scopesHeldBy,
  WebhookWithSecret,
} from "@resolay/schema";
import { expect, test } from "vitest";
import { publicUrl, type Sent, send } from "./client.ts";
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
} from "./fixtures.ts";

const adminPath =
  /^\/api\/v1\/(invites|users|admin|webhooks|agents|audit-entries|audit-entry-types)(\/|$)/;

const adminRoutes = contractRoutes.filter(
  ({ method, path }) =>
    adminPath.test(path) ||
    (method === "patch" && path === "/api/v1/workspace"),
);

const validBodies: Record<string, unknown> = {
  listInvites: undefined,
  createInvite: { email: "new@example.test" },
  deleteInvite: undefined,
  listUsers: undefined,
  updateUser: { role: "admin" },
  resetUserTotp: undefined,
  getAuthPolicy: undefined,
  updateAuthPolicy: { passwordSignIn: true },
  updateWorkspace: { name: "Renamed" },
  listWebhooks: undefined,
  createWebhook: { url: "https://services.example.test/resolay" },
  getWebhook: undefined,
  updateWebhook: { description: "Renamed" },
  deleteWebhook: undefined,
  rotateWebhookSecret: undefined,
  listWebhookDeliveries: undefined,
  replayWebhook: { fromSeq: 1 },
  pingWebhook: undefined,
  listIdentityProviderPresets: undefined,
  listIdentityProviders: undefined,
  createIdentityProvider: {
    preset: "generic-oidc",
    slug: "generic",
    displayName: "Generic",
    fields: {
      issuer: "https://services.example.test/sso/",
      clientId: "resolay-client",
      clientSecret: "client-secret-value",
    },
  },
  updateIdentityProvider: { displayName: "Renamed" },
  refreshIdentityProviderMetadata: undefined,
  deleteIdentityProvider: undefined,
  listAgents: undefined,
  createAgent: { handle: "spawned", displayName: "Spawned" },
  getAgent: undefined,
  updateAgent: { displayName: "Renamed" },
  listAgentTokens: undefined,
  revokeAgentToken: undefined,
  rotateAgentSecret: undefined,
  getAgentWebhook: undefined,
  setAgentWebhook: { url: "https://services.example.test/agent" },
  deleteAgentWebhook: undefined,
  listAuditEntries: undefined,
  listAuditEntryTypes: undefined,
};

const adminSessionOperations = new Set([
  "resetUserTotp",
  "revokeAgentToken",
  "rotateAgentSecret",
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

test("every admin route has a valid request in this boundary test", () => {
  expect(Object.keys(validBodies).sort()).toEqual(
    adminRoutes.map((route) => route.operationId).sort(),
  );
});

test("REST accepts a scoped admin key on every admin and webhook route that accepts keys and refuses a key without those scopes", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const mia = await addUser(workspace, "mia", "member", "mia@example.test");
  const coder = await addAgent(workspace, "coder");
  const asAdmin = await personalToken(workspace, admin, [
    "read",
    "admin",
    "webhooks:manage",
  ]);
  const readOnly = await personalToken(workspace, admin, ["read"]);
  const withoutWebhooks = await personalToken(workspace, admin, ["admin"]);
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
  for (const { method, path, operationId } of routes) {
    const target = path
      .replace("{id}", resourceIds[path.split("/")[3] ?? ""] ?? "")
      .replace("{tokenId}", randomUUID());
    const body = validBodies[operationId];
    const denied = await send(app, method.toUpperCase(), target, {
      as: path.startsWith("/api/v1/webhooks") ? withoutWebhooks : readOnly,
      body,
    });
    expectProblem(denied, 403, "forbidden", operationId);
    const allowed = await send(app, method.toUpperCase(), target, {
      as: asAdmin,
      body,
    });
    if (adminSessionOperations.has(operationId)) {
      expectProblem(allowed, 403, "session-required", operationId);
    } else {
      expect(
        allowed.status,
        `${operationId}: ${JSON.stringify(allowed.body)}`,
      ).toBeGreaterThanOrEqual(200);
      expect(allowed.status, operationId).toBeLessThan(300);
    }
  }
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
      .replace("{tokenId}", randomUUID());
    for (const [name, options] of Object.entries(callers)) {
      const sent = await send(app, method.toUpperCase(), target, {
        ...options,
        body: validBodies[operationId],
      });
      expectProblem(sent, 403, "forbidden", `${name}: ${operationId}`);
    }
  }
});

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
});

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

test("a member session, a member token and an agent token get 403 from every invites, users, admin, webhooks, agents and audit route and from PATCH /workspace", async () => {
  const workspace = await setUpWorkspace();
  const mia = await addUser(workspace, "mia");
  const coder = await addAgent(workspace, "coder");
  const callers = {
    "member session": mia.credentials,
    "member token": await personalToken(workspace, mia.credentials, [
      ...scopesHeldBy("member"),
    ]),
    "agent token": await agentToken(workspace, coder, [
      ...scopesHeldBy("agent"),
    ]),
  };
  for (const route of adminRoutes) {
    const path = route.path
      .replace("{id}", coder.id)
      .replace("{tokenId}", randomUUID());
    for (const [caller, as] of Object.entries(callers)) {
      const sent = await send(workspace.app, route.method.toUpperCase(), path, {
        as,
        body: validBodies[route.operationId],
      });
      expect(
        [sent.status, sent.body],
        `${caller} ${route.method.toUpperCase()} ${route.path}`,
      ).toMatchObject([403, { type: "urn:resolay:problem:forbidden" }]);
    }
  }
});
