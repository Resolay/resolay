import { randomUUID } from "node:crypto";
import {
  page,
  problemType,
  User,
  WebhookSubscription,
  WebhookWithSecret,
  Workspace as WorkspaceSettings,
} from "@resolay/schema";
import { expect, test, vi } from "vitest";
import type { Caller } from "../src/http/caller.ts";
import {
  adminRoutes,
  type OperationId,
  stubAccessDns,
  validBodies,
} from "./access-contract.ts";
import { type Credentials, type Sent, send } from "./client.ts";
import {
  addAgent,
  addIdentityProvider,
  addUser,
  adminId,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

const rebuilt = vi.hoisted(() => new Map<string, Partial<Caller>>());

vi.mock("../src/http/caller.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/http/caller.ts")>();
  const resolveCaller: typeof original.resolveCaller = (...dependencies) => {
    const resolve = original.resolveCaller(...dependencies);
    return (c, next) =>
      resolve(c, async () => {
        const caller = c.get("caller");
        if (caller) {
          c.set("caller", { ...caller, ...rebuilt.get(caller.actor.id) });
        }
        await next();
      });
  };
  return { ...original, resolveCaller };
});

async function adminWhoIsNotAnOwner(workspace: Workspace, handle: string) {
  const admin = await addUser(workspace, handle, "admin");
  rebuilt.set(admin.id, { owner: false });
  return admin;
}

function expectOwnerRequired(sent: Sent, context?: string) {
  expect([sent.status, sent.body], context).toMatchObject([
    403,
    { type: problemType("workspace-owner-required") },
  ]);
}

async function createWebhook({ app }: Workspace, as: Credentials) {
  const sent = await send(app, "POST", "/api/v1/webhooks", {
    as,
    body: validBodies.createWebhook,
  });
  expect(sent.status).toBe(201);
  return WebhookWithSecret.parse(sent.body);
}

async function listedWebhookIds({ app }: Workspace, as: Credentials) {
  const sent = await send(app, "GET", "/api/v1/webhooks", { as });
  expect(sent.status).toBe(200);
  return page(WebhookSubscription)
    .parse(sent.body)
    .data.map((webhook) => webhook.id);
}

const ownerOnly: OperationId[] = [
  "updateWorkspace",
  "getAuthPolicy",
  "updateAuthPolicy",
  "listIdentityProviderPresets",
  "listIdentityProviders",
  "createIdentityProvider",
  "updateIdentityProvider",
  "refreshIdentityProviderMetadata",
  "deleteIdentityProvider",
  "getOAuthClientPolicy",
  "updateOAuthClientPolicy",
  "listAdminOAuthClients",
  "registerAdminOAuthClient",
  "getAdminOAuthClient",
  "updateAdminOAuthClient",
  "rotateAdminOAuthClientSecret",
  "previewOAuthClientApproval",
  "approveOAuthClientDocument",
  "listOAuthClientApprovals",
  "getOAuthClientApproval",
  "disableOAuthClientApproval",
  "listAuditEntries",
  "listAuditEntryTypes",
  "createGitHubManifest",
  "connectGitHub",
  "getGitHubConnection",
  "replaceGitHubPrivateKey",
  "disconnectGitHub",
];

const unknownResource = new Set<OperationId>([
  "revokeAgentToken",
  "revokeAgentOAuthGrant",
]);

test("an admin who is not an owner gets 403 workspace-owner-required on every owner-only admin route, which an owner passes, and uses every other admin route", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const mia = await addUser(workspace, "mia");
  const coder = await addAgent(workspace, "coder");
  stubAccessDns();
  const webhook = await createWebhook(workspace, ada.credentials);
  const agentWebhook = await send(
    app,
    "PUT",
    `/api/v1/agents/${coder.id}/webhook`,
    { as: ada.credentials, body: validBodies.setAgentWebhook },
  );
  expect(agentWebhook.status).toBe(201);
  const providerId = await addIdentityProvider(workspace);
  const inviteId = await send(app, "POST", "/api/v1/invites", {
    as: owner,
    body: { email: "pending@example.test" },
  });
  const client = await send(app, "POST", "/api/v1/admin/oauth-clients", {
    as: owner,
    body: validBodies.registerAdminOAuthClient,
  });
  expect([inviteId.status, client.status]).toEqual([201, 201]);
  const resourceIds: Record<string, string> = {
    invites: (inviteId.body as { id: string }).id,
    users: mia.id,
    admin: providerId,
    agents: coder.id,
    webhooks: webhook.id,
  };
  const bodies: Partial<Record<OperationId, unknown>> = {
    ...validBodies,
    updateUser: { role: "member" },
  };
  const routes = adminRoutes.toSorted(
    (a, b) => Number(a.method === "delete") - Number(b.method === "delete"),
  );
  const refused: OperationId[] = [];
  for (const { method, path, operationId } of routes) {
    const id = path.startsWith("/api/v1/admin/oauth-clients/")
      ? (client.body as { id: string }).id
      : (resourceIds[path.split("/")[3] ?? ""] ?? "");
    const target = path
      .replace("{id}", id)
      .replace("{tokenId}", randomUUID())
      .replace("{grantId}", randomUUID());
    const request = (as: Credentials) =>
      send(app, method.toUpperCase(), target, {
        as,
        body: bodies[operationId],
      });
    const asAdmin = await request(ada.credentials);
    const context = `${operationId}: ${JSON.stringify(asAdmin.body)}`;
    if (asAdmin.status === 403) {
      expectOwnerRequired(asAdmin, operationId);
      refused.push(operationId);
      expect([401, 403], operationId).not.toContain(
        (await request(owner)).status,
      );
    } else if (!ownerOnly.includes(operationId)) {
      const answered = unknownResource.has(operationId)
        ? asAdmin.status === 404
        : asAdmin.status >= 200 && asAdmin.status < 300;
      expect(answered, context).toBe(true);
    }
  }
  expect(refused.toSorted()).toEqual([...ownerOnly].toSorted());
}, 30_000);

test("an admin who is not an owner edits the workspace's agent guidance and no other workspace setting", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const settings = async () =>
    WorkspaceSettings.parse(
      (await send(app, "GET", "/api/v1/workspace", { as: owner })).body,
    );
  const before = await settings();
  for (const body of [
    { name: "Renamed" },
    { eventRetentionDays: 30 },
    { auditRetentionDays: 30 },
    { agentGuidance: "Ask first.", name: "Renamed" },
  ]) {
    expectOwnerRequired(
      await send(app, "PATCH", "/api/v1/workspace", {
        as: ada.credentials,
        body,
      }),
      JSON.stringify(body),
    );
  }
  expect(await settings()).toEqual(before);
  const guided = await send(app, "PATCH", "/api/v1/workspace", {
    as: ada.credentials,
    body: { agentGuidance: "Ask first." },
  });
  expect(guided.status).toBe(200);
  const renamed = await send(app, "PATCH", "/api/v1/workspace", {
    as: owner,
    body: { name: "Renamed", eventRetentionDays: 30, auditRetentionDays: 30 },
  });
  expect(renamed.status).toBe(200);
  expect(await settings()).toEqual({
    ...before,
    agentGuidance: "Ask first.",
    name: "Renamed",
    eventRetentionDays: 30,
    auditRetentionDays: 30,
  });
});

test("an owner-only route answers an owner's key that holds admin, and refuses the key of an admin who is not an owner", async () => {
  const workspace = await setUpWorkspace();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const adminKey = await personalToken(workspace, ada.credentials, ["admin"]);
  const ownerKey = await personalToken(workspace, workspace.admin, ["admin"]);
  const read = (as: Credentials) =>
    send(workspace.app, "GET", "/api/v1/audit-entries", { as });
  expectOwnerRequired(await read(adminKey));
  expect((await read(ownerKey)).status).toBe(200);
});

test("an admin who is not an owner changes, suspends, restores and resets a member, and no owner", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const olga = await addUser(workspace, "olga", "admin");
  const mia = await addUser(workspace, "mia");
  const rootId = await adminId(workspace);
  const change = (as: Credentials, id: string, body: unknown) =>
    send(app, "PATCH", `/api/v1/users/${id}`, { as, body });
  const reset = (as: Credentials, id: string) =>
    send(app, "DELETE", `/api/v1/users/${id}/totp`, { as });
  const people = async () =>
    page(User)
      .parse((await send(app, "GET", "/api/v1/users", { as: owner })).body)
      .data.map(({ handle, role, deactivatedAt }) => ({
        handle,
        role,
        suspended: deactivatedAt !== null,
      }));
  const before = await people();

  for (const id of [olga.id, rootId]) {
    for (const body of [{ role: "member" }, { deactivated: true }]) {
      expectOwnerRequired(await change(ada.credentials, id, body));
    }
    expectOwnerRequired(await reset(ada.credentials, id));
  }
  expect(await people()).toEqual(before);

  expect((await change(owner, olga.id, { deactivated: true })).status).toBe(
    200,
  );
  expectOwnerRequired(
    await change(ada.credentials, olga.id, { deactivated: false }),
  );
  expect(await people()).toContainEqual({
    handle: "olga",
    role: "admin",
    suspended: true,
  });
  expect((await change(owner, olga.id, { deactivated: false })).status).toBe(
    200,
  );
  expect((await reset(owner, olga.id)).status).toBe(204);
  expect((await change(owner, olga.id, { role: "member" })).status).toBe(200);

  for (const body of [
    { deactivated: true },
    { deactivated: false },
    { role: "member" },
  ]) {
    expect((await change(ada.credentials, mia.id, body)).status).toBe(200);
  }
  expect((await reset(ada.credentials, mia.id)).status).toBe(204);
});

test("an admin who is not an owner manages the webhooks they created, and an owner manages every webhook", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  stubAccessDns();
  const ofOwner = await createWebhook(workspace, owner);
  const ofAdmin = await createWebhook(workspace, ada.credentials);
  const moved = { url: "https://services.example.test/moved" };

  expect(await listedWebhookIds(workspace, ada.credentials)).toEqual([
    ofAdmin.id,
  ]);
  expect((await listedWebhookIds(workspace, owner)).toSorted()).toEqual(
    [ofOwner.id, ofAdmin.id].toSorted(),
  );
  const onTheOwners = (method: string, suffix = "", body?: unknown) =>
    send(app, method, `/api/v1/webhooks/${ofOwner.id}${suffix}`, {
      as: ada.credentials,
      body,
    });
  for (const refused of [
    await onTheOwners("GET"),
    await onTheOwners("PATCH", "", moved),
    await onTheOwners("PATCH", "", { disabledReason: "paused" }),
    await onTheOwners("POST", "/rotate-secret"),
    await onTheOwners("GET", "/deliveries"),
    await onTheOwners("POST", "/replay", { fromSeq: 1 }),
    await onTheOwners("POST", "/ping"),
    await onTheOwners("DELETE"),
  ]) {
    expect([refused.status, refused.body]).toMatchObject([
      404,
      { type: problemType("not-found") },
    ]);
  }
  const unchanged = await send(app, "GET", `/api/v1/webhooks/${ofOwner.id}`, {
    as: owner,
  });
  expect(unchanged.body).toMatchObject({
    url: ofOwner.url,
    disabledReason: null,
  });

  for (const [as, id] of [
    [ada.credentials, ofAdmin.id],
    [owner, ofAdmin.id],
    [owner, ofOwner.id],
  ] as const) {
    const changed = await send(app, "PATCH", `/api/v1/webhooks/${id}`, {
      as,
      body: moved,
    });
    expect([changed.status, changed.body]).toMatchObject([200, moved]);
  }
});

test("a person who created a webhook as an admin and is a member now manages none", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin: owner } = workspace;
  const mia = await addUser(workspace, "mia", "admin");
  stubAccessDns();
  const webhook = await createWebhook(workspace, mia.credentials);
  const demoted = await send(app, "PATCH", `/api/v1/users/${mia.id}`, {
    as: owner,
    body: { role: "member" },
  });
  expect(demoted.status).toBe(200);
  rebuilt.set(mia.id, { scopes: new Set(["read", "webhooks:manage"]) });

  expect(await listedWebhookIds(workspace, mia.credentials)).toEqual([]);
  const read = await send(app, "GET", `/api/v1/webhooks/${webhook.id}`, {
    as: mia.credentials,
  });
  expect(read.status).toBe(404);
  const removed = await send(app, "DELETE", `/api/v1/webhooks/${webhook.id}`, {
    as: mia.credentials,
  });
  expect(removed.status).toBe(404);
  expect(await listedWebhookIds(workspace, owner)).toEqual([webhook.id]);
});

test("an admin who is not an owner still creates a Team, manages it, reads events and writes workspace labels", async () => {
  const workspace = await setUpWorkspace();
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  const requests: [string, string, unknown, number][] = [
    ["POST", "/api/v1/teams", { key: "OPS", name: "Operations" }, 201],
    ["GET", "/api/v1/teams/OPS", undefined, 200],
    ["PATCH", "/api/v1/teams/OPS", { name: "Ops" }, 200],
    ["GET", "/api/v1/events", undefined, 200],
    ["POST", "/api/v1/labels", { name: "Urgent", color: "#eb5757" }, 201],
    ["POST", "/api/v1/label-groups", { name: "Kind" }, 201],
  ];
  for (const [method, path, body, status] of requests) {
    const sent = await send(workspace.app, method, path, {
      as: ada.credentials,
      body,
    });
    expect(sent.status, `${method} ${path}`).toBe(status);
  }
});
