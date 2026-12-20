import { randomUUID } from "node:crypto";
import { contractRoutes, scopesHeldBy } from "@resolay/schema";
import { expect, test } from "vitest";
import { send } from "./client.ts";
import {
  addAgent,
  addUser,
  agentToken,
  personalToken,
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
  getOAuthClientPolicy: undefined,
  updateOAuthClientPolicy: { registeredClientsOnly: true },
  listAdminOAuthClients: undefined,
  registerAdminOAuthClient: {
    name: "Test client",
    redirectUris: ["https://client.example.test/callback"],
    tokenEndpointAuthMethod: "none",
    maximumAccess: "read",
  },
  getAdminOAuthClient: undefined,
  updateAdminOAuthClient: { maximumAccess: "read" },
  rotateAdminOAuthClientSecret: undefined,
  listOAuthClientApprovals: undefined,
  getOAuthClientApproval: undefined,
  disableOAuthClientApproval: { maximumAccess: "read" },
  previewOAuthClientApproval: {
    clientId: "https://client.example.test/client.json",
  },
  approveOAuthClientDocument: {
    preview: "sealed-preview",
    maximumAccess: "read",
  },
  updateWorkspace: { name: "Renamed" },
  listWebhooks: undefined,
  createWebhook: { url: "https://hooks.example.test/resolay" },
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
      issuer: "https://sso.example.test/",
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
  setAgentWebhook: { url: "https://hooks.example.test/agent" },
  deleteAgentWebhook: undefined,
  listAuditEntries: undefined,
  listAuditEntryTypes: undefined,
};

test("every admin route has a valid request in this boundary test", () => {
  expect(Object.keys(validBodies).sort()).toEqual(
    adminRoutes.map((route) => route.operationId).sort(),
  );
});

test("a member session, a member token, an admin token without admin scope, and an agent token get 403 from every invites, users, admin, webhooks, agents and audit route and from PATCH /workspace", async () => {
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
