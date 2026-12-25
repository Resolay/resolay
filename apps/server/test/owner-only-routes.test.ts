import { randomUUID } from "node:crypto";
import {
  page,
  problemType,
  SamlIdentityProvider,
  User,
  WebhookSubscription,
  WebhookWithSecret,
  Workspace as WorkspaceSettings,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import {
  adminRoutes,
  type OperationId,
  stubAccessDns,
  validBodies,
} from "./access-contract.ts";
import { type Credentials, publicUrl, type Sent, send } from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import { fakeSamlIdp } from "./fake-saml-idp.ts";
import {
  addAgent,
  addUser,
  adminId,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

async function adminWhoIsNotAnOwner(workspace: Workspace, handle: string) {
  const admin = await addUser(workspace, handle, "admin");
  for (const change of ["DROP EXPRESSION", "SET DEFAULT false"]) {
    await workspace.pool.query(
      `ALTER TABLE app_user ALTER COLUMN owner ${change}`,
    );
  }
  await workspace.pool.query(
    "UPDATE app_user SET owner = false WHERE actor_id = $1",
    [admin.id],
  );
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
];

const ownerAnswers: Partial<Record<OperationId, number>> = {
  previewOAuthClientApproval: 422,
  approveOAuthClientDocument: 400,
  getOAuthClientApproval: 404,
  disableOAuthClientApproval: 404,
};

const adminAnswers: Partial<Record<OperationId, number>> = {
  revokeAgentToken: 404,
  revokeAgentOAuthGrant: 404,
};

function expectAnswer(sent: Sent, status: number | undefined, context: string) {
  const answered =
    status === undefined
      ? sent.status >= 200 && sent.status < 300
      : sent.status === status;
  expect(answered, `${context}: ${sent.status} ${sent.text}`).toBe(true);
}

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
  const idp = fakeSamlIdp({
    acsUrl: `${publicUrl.origin}/api/v1/auth/saml/corp/acs`,
    entityId: `${publicUrl.origin}/api/v1/auth/saml/corp/metadata`,
  });
  const provider = await send(app, "POST", "/api/v1/admin/identity-providers", {
    as: owner,
    body: {
      preset: "generic-saml",
      slug: "corp",
      displayName: "Corp",
      fields: { metadata: idp.metadata() },
    },
  });
  const pending = await send(app, "POST", "/api/v1/invites", {
    as: owner,
    body: { email: "pending@example.test" },
  });
  const client = await send(app, "POST", "/api/v1/admin/oauth-clients", {
    as: owner,
    body: {
      ...validBodies.registerAdminOAuthClient,
      tokenEndpointAuthMethod: "client_secret_basic",
    },
  });
  expect(
    [agentWebhook, provider, pending, client].map(({ status }) => status),
  ).toEqual([201, 201, 201, 201]);
  const resourceIds: Record<string, string> = {
    invites: (pending.body as { id: string }).id,
    users: mia.id,
    admin: SamlIdentityProvider.parse(provider.body).id,
    agents: coder.id,
    webhooks: webhook.id,
  };
  const bodies: Partial<Record<OperationId, unknown>> = validBodies;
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
    if (asAdmin.status === 403) {
      expectOwnerRequired(asAdmin, operationId);
      refused.push(operationId);
      expectAnswer(
        await request(owner),
        ownerAnswers[operationId],
        operationId,
      );
    } else if (!ownerOnly.includes(operationId)) {
      expectAnswer(asAdmin, adminAnswers[operationId], operationId);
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
  const olga = await addUser(workspace, "olga", "admin");
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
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

test("an owner who stops being one while a change or a reset of another owner waits gets 403 workspace-owner-required", async () => {
  const workspace = await setUpWorkspace();
  const { app, pool } = workspace;
  const olga = await addUser(workspace, "olga", "admin");
  const noa = await adminWhoIsNotAnOwner(workspace, "noa");
  const olgaStored = () =>
    pool.query(
      "SELECT role, deactivated_at FROM app_user JOIN actor ON actor.id = actor_id WHERE actor_id = $1",
      [olga.id],
    );
  const before = (await olgaStored()).rows;
  for (const [method, path, body] of [
    ["PATCH", `/api/v1/users/${olga.id}`, { role: "member" }],
    ["PATCH", `/api/v1/users/${olga.id}`, { deactivated: true }],
    ["DELETE", `/api/v1/users/${olga.id}/totp`, undefined],
  ] as const) {
    await pool.query("UPDATE app_user SET owner = true WHERE actor_id = $1", [
      noa.id,
    ]);
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET owner = false WHERE actor_id = ${noa.id}`,
        ),
      request: () => send(app, method, path, { as: noa.credentials, body }),
    });
    expectOwnerRequired(sent, `${method} ${JSON.stringify(body)}`);
  }
  expect((await olgaStored()).rows).toEqual(before);
}, 30_000);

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

test("an admin who is not an owner and loses the admin role during a request manages no webhook", async () => {
  const workspace = await setUpWorkspace();
  const { app, pool } = workspace;
  const ada = await adminWhoIsNotAnOwner(workspace, "ada");
  stubAccessDns();
  const webhook = await createWebhook(workspace, ada.credentials);
  const whileTheRoleIsTaken = async (path: string) => {
    const sent = await requestDuringChange(workspace, {
      lock: (tx) =>
        tx.execute(
          sql`LOCK TABLE webhook_subscription IN ACCESS EXCLUSIVE MODE`,
        ),
      request: () => send(app, "GET", path, { as: ada.credentials }),
      beforeCommit: (tx) =>
        tx.execute(
          sql`UPDATE app_user SET role = 'member' WHERE actor_id = ${ada.id}`,
        ),
    });
    await pool.query("UPDATE app_user SET role = 'admin' WHERE actor_id = $1", [
      ada.id,
    ]);
    return sent;
  };

  const listed = await whileTheRoleIsTaken("/api/v1/webhooks");
  expect([listed.status, listed.body]).toMatchObject([200, { data: [] }]);
  const read = await whileTheRoleIsTaken(`/api/v1/webhooks/${webhook.id}`);
  expect(read.status).toBe(404);
  expect(await listedWebhookIds(workspace, ada.credentials)).toEqual([
    webhook.id,
  ]);
}, 30_000);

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
