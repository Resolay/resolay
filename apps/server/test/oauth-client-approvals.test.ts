import { randomBytes } from "node:crypto";
import {
  AuthorizationServerMetadata,
  Me,
  OAuthClientApproval,
  OAuthClientDocumentPreview,
  OAuthClientPolicy,
  OAuthError,
  OAuthGrant,
  OAuthTokenResponse,
  Problem,
  page,
  type UpdateOAuthClientPolicy,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { openConsent } from "../src/auth/oauth/authorization.ts";
import { issueCode, pruneOAuthSignIn } from "../src/auth/oauth/grants.ts";
import { clientAllowed, registrationOpen } from "../src/auth/oauth/policy.ts";
import { sha256 } from "../src/auth/secrets.ts";
import { database } from "../src/db/client.ts";
import { callerOfBearer } from "../src/http/caller.ts";
import {
  appFor,
  type Credentials,
  type Sent,
  secretKey,
  send,
  type TestApp,
} from "./client.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  addAgent,
  addUser,
  agentToken,
  setUpWorkspace as createWorkspace,
  personalToken,
  type Workspace,
  adminId as workspaceAdminId,
} from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { whoamiOver } from "./mcp-client.ts";
import {
  approvedCode,
  authorize,
  authorizeQuery,
  consentRequest,
  decide,
  exchange,
  issued,
  pkce,
  redirectUri,
  refresh,
  register,
  registered,
  signedIn,
} from "./oauth-flow.ts";
import { startReceiver } from "./receiver.ts";

const approvals = "/api/v1/admin/oauth-client-approvals";
const oauthPolicyPath = "/api/v1/admin/oauth-client-policy";
const cb1 = redirectUri;
const cb2 = "https://client.example.test/other";
const loopback = "http://127.0.0.1/callback";
const blocked = "A workspace admin has not allowed this client.";

async function setUpWorkspace(): Promise<Workspace> {
  const workspace = await createWorkspace();
  return {
    ...workspace,
    app: appFor(workspace, { oauthClientRegistration: true }),
  };
}

function policy(
  workspace: Workspace,
  registeredClientsOnly: boolean,
  dynamicRegistrationResumes = true,
) {
  return send(workspace.app, "PATCH", oauthPolicyPath, {
    as: workspace.admin,
    body: registeredClientsOnly
      ? { registeredClientsOnly }
      : { registeredClientsOnly, dynamicRegistrationResumes },
  });
}

async function document(workspace: Workspace, name = "Metadata client") {
  const receiver = await startReceiver(trustLoopbackCertificate());
  const clientId = new URL("/client.json", receiver.url).href;
  return {
    receiver,
    clientId,
    name,
    serve(uris: string[], id = clientId) {
      receiver.respondWith([
        {
          status: 200,
          headers: { "cache-control": "max-age=3600" },
          body: JSON.stringify({
            client_id: id,
            client_name: name,
            redirect_uris: uris,
          }),
        },
      ]);
    },
    async change(uris: string[]) {
      await workspace.pool.query(
        "UPDATE oauth_client SET metadata_expires_at = now() WHERE id = $1",
        [clientId],
      );
      this.serve(uris);
    },
  };
}

function preview(workspace: Workspace, clientId: string, as = workspace.admin) {
  return send(workspace.app, "POST", `${approvals}/preview`, {
    as,
    body: { clientId },
  });
}

function confirm(workspace: Workspace, preview: string, as = workspace.admin) {
  return send(workspace.app, "POST", approvals, { as, body: { preview } });
}

async function fetched(workspace: Workspace, clientId: string) {
  const result = await preview(workspace, clientId);
  expect(result.status).toBe(200);
  return OAuthClientDocumentPreview.parse(result.body);
}

async function approve(workspace: Workspace, clientId: string, status = 201) {
  const shown = await fetched(workspace, clientId);
  const result = await confirm(workspace, shown.preview);
  expect(result.status).toBe(status);
  return OAuthClientApproval.parse(result.body);
}

function disable(workspace: Workspace, id: string) {
  return send(workspace.app, "PATCH", `${approvals}/${id}`, {
    as: workspace.admin,
    body: { disabled: true },
  });
}

async function connect(
  app: TestApp,
  as: Credentials,
  clientId: string,
  redirect_uri = cb1,
) {
  const { code, verifier } = await approvedCode(app, as, clientId, {
    redirect_uri,
  });
  const result = await exchange(app, clientId, code, verifier, {
    redirect_uri,
  });
  expect(result.status).toBe(200);
  const tokens = OAuthTokenResponse.parse(result.body);
  if (!tokens.refresh_token) throw new Error("Expected a refresh token");
  return { access: tokens.access_token, refresh: tokens.refresh_token };
}

async function authorizationRefused(
  app: TestApp,
  as: Credentials,
  id: string,
  uri = cb1,
  status = 403,
) {
  const response = await authorize(
    app,
    as,
    authorizeQuery(id, pkce().challenge, { redirect_uri: uri }),
  );
  expect(response.status).toBe(status);
  expect(response.headers.has("location")).toBe(false);
  if (status === 403)
    expect(await response.text()).toContain("This app cannot connect");
}

function expectInvalidGrant(sent: Sent, policyRefusal = false) {
  expect(sent.status).toBe(400);
  expect(OAuthError.parse(sent.body)).toEqual({
    error: "invalid_grant",
    ...(policyRefusal ? { error_description: blocked } : {}),
  });
}

async function use(app: TestApp, token: string) {
  return whoamiOver(app, "/mcp", { kind: "token", secret: token });
}

function view(workspace: Workspace, id: string) {
  return send(workspace.app, "GET", `${approvals}/${id}`, {
    as: workspace.admin,
  });
}

test("clientAllowed requires an enabled client and scopes document approvals to matching redirect URIs", () => {
  for (const policy of ["any", "registeredOnly"] as const) {
    for (const registration of ["dynamic", "admin", "document"] as const) {
      for (const disabled of [false, true]) {
        const approvals = [
          { value: null, lists: false },
          {
            value: { disabledAt: new Date(), redirectUris: [loopback] },
            lists: false,
          },
          { value: { disabledAt: null, redirectUris: [cb2] }, lists: false },
          {
            value: { disabledAt: null, redirectUris: [loopback] },
            lists: true,
          },
        ];
        for (const { value, lists } of approvals) {
          expect(
            clientAllowed({ registration, disabled }, cb1, policy, value),
          ).toBe(
            !disabled &&
              (policy !== "registeredOnly" ||
                registration === "admin" ||
                (registration === "document" && lists)),
          );
        }
      }
    }
  }
});

test("registration opens only when sign-in is available, configured and the stored mode is any", () => {
  for (const oauthSignIn of [false, true]) {
    for (const oauthClientRegistration of [false, true]) {
      for (const mode of ["any", "registeredOnly", undefined] as const) {
        expect(
          registrationOpen({ oauthSignIn, oauthClientRegistration }, mode),
        ).toBe(oauthSignIn && oauthClientRegistration && mode === "any");
      }
    }
  }
});

async function metadata(instance: TestApp) {
  return AuthorizationServerMetadata.parse(
    (await send(instance, "GET", "/.well-known/oauth-authorization-server"))
      .body,
  );
}

test("variable-only and cache: both instances pause registration and refuse an existing refresh until the mode is lifted", async () => {
  const workspace = await setUpWorkspace();
  const app = appFor(workspace, { oauthClientRegistration: true });
  const second = appFor(workspace, { oauthClientRegistration: true });
  const { admin } = workspace;
  const id = (await registered(app)).client_id;
  const tokens = await connect(app, admin, id);
  expect((await metadata(second)).registration_endpoint).toBeDefined();

  const enabled = await policy({ ...workspace, app }, true);
  expect(enabled.status).toBe(200);
  expect(OAuthClientPolicy.parse(enabled.body)).toMatchObject({
    dynamicRegistration: {
      configured: true,
      accepting: false,
      acceptsWhenAnyClient: true,
    },
    registeredClientsOnly: true,
    allowList: { registeredClients: 0, approvedDocuments: 0 },
  });
  for (const instance of [app, second]) {
    expect((await register(instance)).status).toBe(404);
    const answer = await metadata(instance);
    expect(answer.registration_endpoint).toBeUndefined();
    expect(answer.client_id_metadata_document_supported).toBe(true);
  }
  expectInvalidGrant(await refresh(second, id, tokens.refresh), true);
  const doc = await document(workspace);
  doc.serve([cb1]);
  await approve(workspace, doc.clientId);
  expect((await metadata(second)).client_id_metadata_document_supported).toBe(
    true,
  );

  expect((await policy({ ...workspace, app: second }, false)).status).toBe(200);
  expect((await metadata(app)).registration_endpoint).toBeDefined();
  expect((await register(app)).status).toBe(201);
  expect((await refresh(app, id, tokens.refresh)).status).toBe(200);
});

test.each([false, true])(
  "lift-unchecked: with registration configured as %s, a lift requires confirmation of the current value",
  async (oauthClientRegistration) => {
    const workspace = await setUpWorkspace();
    const { admin, pool } = workspace;
    const app = appFor(workspace, { oauthClientRegistration });
    const instance = { ...workspace, app };
    expect((await policy(instance, true)).status).toBe(200);
    const changes = () =>
      pool.query(
        "SELECT actor_id, detail FROM auth_audit WHERE action = 'oauthClientPolicyChange' ORDER BY id",
      );
    const original = (await changes()).rows;
    const adminId = await workspaceAdminId(workspace);
    expect(original).toEqual([
      {
        actor_id: adminId,
        detail: { registeredClientsOnly: { from: false, to: true } },
      },
    ]);
    expect((await policy(instance, true)).status).toBe(200);
    for (const body of [
      { registeredClientsOnly: false },
      {
        registeredClientsOnly: true,
        dynamicRegistrationResumes: oauthClientRegistration,
      },
      {
        registeredClientsOnly: true,
        dynamicRegistration: oauthClientRegistration,
      },
      { dynamicRegistration: oauthClientRegistration },
    ]) {
      const invalid = await send(app, "PATCH", oauthPolicyPath, {
        as: admin,
        body,
      });
      expect(invalid.status).toBe(400);
      expect(Problem.parse(invalid.body).type).toBe(
        "urn:resolay:problem:validation",
      );
    }

    const conflict = await policy(instance, false, !oauthClientRegistration);
    expect(conflict.status).toBe(409);
    expect(Problem.parse(conflict.body).type).toBe(
      "urn:resolay:problem:oauth-registration-changed",
    );
    expect(
      OAuthClientPolicy.parse(
        (await send(app, "GET", oauthPolicyPath, { as: admin })).body,
      ).registeredClientsOnly,
    ).toBe(true);
    expect((await changes()).rows).toEqual(original);

    const lifted = await policy(instance, false, oauthClientRegistration);
    expect(lifted.status).toBe(200);
    expect(OAuthClientPolicy.parse(lifted.body)).toMatchObject({
      registeredClientsOnly: false,
      dynamicRegistration: {
        configured: oauthClientRegistration,
        accepting: oauthClientRegistration,
        acceptsWhenAnyClient: oauthClientRegistration,
      },
    });
    expect((await register(app)).status).toBe(
      oauthClientRegistration ? 201 : 404,
    );
    expect(
      (await policy(instance, false, oauthClientRegistration)).status,
    ).toBe(200);
    expect((await changes()).rows).toEqual([
      ...original,
      {
        actor_id: adminId,
        detail: {
          registeredClientsOnly: { from: true, to: false },
          dynamicRegistrationResumes: oauthClientRegistration,
        },
      },
    ]);
  },
);

test("no-register-lock: a mode change waits for a registration that read the open policy", async () => {
  const workspace = await setUpWorkspace();
  const { pool } = workspace;
  const app = appFor(workspace, { oauthClientRegistration: true });
  let changed: Promise<Sent> | undefined;
  try {
    const registered = await requestDuringChange(workspace, {
      lock: (tx) => tx.execute(sql`LOCK TABLE oauth_client IN SHARE MODE`),
      request: () => register(app),
      beforeCommit: async (_tx, registrationPid) => {
        changed = policy({ ...workspace, app }, true);
        await waitersOnLocks(pool, 2);
        const { rowCount } = await pool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
          [registrationPid],
        );
        expect(rowCount).toBe(1);
      },
    });
    expect(registered.status).toBe(201);
    expect((await changed)?.status).toBe(200);
    expect((await register(app)).status).toBe(404);
  } finally {
    await changed;
  }
});

test("lifting the mode with registration configured and OAuth sign-in unavailable requires confirmation that registration stays off", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const publicUrl = new URL("http://server.example.test");
  const app = appFor(workspace, {
    publicUrl,
    oauthClientRegistration: true,
  });
  const instance = { ...workspace, app };
  const changePolicy = (body: UpdateOAuthClientPolicy) =>
    send(app, "PATCH", oauthPolicyPath, {
      as: admin,
      origin: publicUrl.origin,
      body,
    });
  const agent = await addAgent(workspace, "agent");
  const personal = await personalToken(workspace, admin, ["read"]);
  expect((await changePolicy({ registeredClientsOnly: true })).status).toBe(
    200,
  );
  const conflict = await changePolicy({
    registeredClientsOnly: false,
    dynamicRegistrationResumes: true,
  });
  expect(conflict.status).toBe(409);
  expect(Problem.parse(conflict.body).type).toBe(
    "urn:resolay:problem:oauth-registration-changed",
  );
  const status = await send(app, "GET", oauthPolicyPath, { as: admin });
  expect(status.status).toBe(200);
  expect(OAuthClientPolicy.parse(status.body)).toMatchObject({
    registeredClientsOnly: true,
    dynamicRegistration: {
      configured: true,
      accepting: false,
      acceptsWhenAnyClient: false,
    },
  });
  const existingAgent = await agentToken(instance, agent, ["read"]);
  expect((await whoamiOver(app, "/mcp", existingAgent)).status).toBe(200);
  expect((await whoamiOver(app, "/mcp", personal)).status).toBe(200);

  const lifted = await changePolicy({
    registeredClientsOnly: false,
    dynamicRegistrationResumes: false,
  });
  expect(lifted.status).toBe(200);
  expect(OAuthClientPolicy.parse(lifted.body).registeredClientsOnly).toBe(
    false,
  );
  expect((await register(app)).status).toBe(404);
  const newAgent = await agentToken(instance, agent, ["read"]);
  expect((await whoamiOver(app, "/mcp", newAgent)).status).toBe(200);
  expect((await whoamiOver(app, "/mcp", existingAgent)).status).toBe(200);
  expect((await whoamiOver(app, "/mcp", personal)).status).toBe(200);
  const { rows } = await pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientPolicyChange' ORDER BY id",
  );
  expect(rows.map(({ detail }) => detail)).toEqual([
    { registeredClientsOnly: { from: false, to: true } },
    {
      registeredClientsOnly: { from: true, to: false },
      dynamicRegistrationResumes: false,
    },
  ]);
});

test("fetch-first: unknown, differently spelled and disabled metadata document URLs send no outbound request", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const doc = await document(workspace);
  await policy(workspace, true);
  doc.serve([cb1]);
  await authorizationRefused(app, admin, doc.clientId);
  expect(doc.receiver.received).toHaveLength(0);
  const allowed = await approve(workspace, doc.clientId);
  expect(doc.receiver.received).toHaveLength(1);
  for (const variant of [
    `${doc.clientId}/`,
    doc.clientId.replace("/client", "/Client"),
  ]) {
    doc.serve([cb1], variant);
    await authorizationRefused(app, admin, variant);
  }
  for (const suffix of ["?x=1", "#a"]) {
    const variant = doc.clientId + suffix;
    doc.serve([cb1], variant);
    await authorizationRefused(app, admin, variant, cb1, 400);
    expect(await preview(workspace, variant)).toMatchObject({
      status: 400,
      body: { errors: [{ pointer: "/clientId" }] },
    });
  }
  expect((await disable(workspace, allowed.id)).status).toBe(200);
  doc.serve([cb1]);
  await authorizationRefused(app, admin, doc.clientId);
  expect(doc.receiver.received).toHaveLength(1);
});

test("no-redirect-scope: a redirect added by the document waits for approval and a removed redirect stops new sign-ins", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  const approval = await approve(workspace, doc.clientId);
  doc.serve([cb1, cb2]);
  const prior = await approvedCode(app, admin, doc.clientId, {
    redirect_uri: cb2,
  });
  await policy(workspace, true);
  await authorizationRefused(app, admin, doc.clientId, cb2);
  expectInvalidGrant(
    await exchange(app, doc.clientId, prior.code, prior.verifier, {
      redirect_uri: cb2,
    }),
    true,
  );
  expect(
    OAuthClientApproval.parse((await view(workspace, approval.id)).body)
      .documentNow?.notApproved,
  ).toEqual([cb2]);
  const first = await connect(app, admin, doc.clientId);
  doc.serve([cb1, cb2]);
  const expanded = await fetched(workspace, doc.clientId);
  expect(expanded.added).toEqual([cb2]);
  expect((await confirm(workspace, expanded.preview)).status).toBe(200);
  const second = await connect(app, admin, doc.clientId, cb2);
  await doc.change([cb2]);
  await authorizationRefused(app, admin, doc.clientId, cb1, 400);
  const old = OAuthTokenResponse.parse(
    (await refresh(app, doc.clientId, first.refresh)).body,
  );
  doc.serve([cb2]);
  const narrowed = await fetched(workspace, doc.clientId);
  expect(narrowed.dropped).toEqual([cb1]);
  expect(narrowed.grantsEnding).toEqual({ grants: 1, people: 1 });
  expect((await confirm(workspace, narrowed.preview)).status).toBe(200);
  expectInvalidGrant(await refresh(app, doc.clientId, old.refresh_token ?? ""));
  expect((await use(app, second.access)).status).toBe(200);
});

test.each([true, false])(
  "approval-keeps-grants: disabling while the mode is %s ends grants and approving again never revives them",
  async (mode) => {
    const workspace = await setUpWorkspace();
    const { app, admin, pool } = workspace;
    const second = await addUser(
      workspace,
      "second",
      "member",
      "second@example.test",
    );
    const doc = await document(workspace);
    doc.serve([cb1]);
    const approval = await approve(workspace, doc.clientId);
    const { id: adminId } = Me.parse(
      (await send(app, "GET", "/api/v1/me", { as: admin })).body,
    );
    await policy(workspace, mode);
    doc.serve([cb1]);
    const first = await connect(app, admin, doc.clientId);
    const other = await connect(app, second.credentials, doc.clientId);
    const disabled = await disable(workspace, approval.id);
    expect(disabled.status).toBe(200);
    expect(OAuthClientApproval.parse(disabled.body).connections).toEqual({
      grants: 0,
      people: 0,
      writable: { grants: 0, people: 0 },
    });
    expect((await disable(workspace, approval.id)).status).toBe(200);
    for (const tokens of [first, other]) {
      expect((await use(app, tokens.access)).status).toBe(401);
      const refused = await refresh(app, doc.clientId, tokens.refresh);
      expect(refused.status).toBe(400);
      expect(OAuthError.parse(refused.body).error).toBe("invalid_grant");
    }
    doc.serve([cb1]);
    await approve(workspace, doc.clientId, 200);
    expectInvalidGrant(await refresh(app, doc.clientId, first.refresh));
    expect(
      (await use(app, (await connect(app, admin, doc.clientId)).access)).status,
    ).toBe(200);
    const journal = await pool.query(
      "SELECT action, actor_id, detail FROM auth_audit WHERE action IN ('oauthClientDocumentApprove', 'oauthClientDocumentDisable') ORDER BY id",
    );
    const identity = {
      approvalId: approval.id,
      clientId: doc.clientId,
      name: doc.name,
    };
    expect(journal.rows).toEqual([
      {
        actor_id: adminId,
        action: "oauthClientDocumentApprove",
        detail: {
          ...identity,
          redirectUris: [cb1],
          previousRedirectUris: null,
          wasDisabled: false,
          grantsEnded: 0,
          people: 0,
        },
      },
      {
        actor_id: adminId,
        action: "oauthClientDocumentDisable",
        detail: { ...identity, grantsEnded: 2, people: 2 },
      },
      {
        actor_id: adminId,
        action: "oauthClientDocumentApprove",
        detail: {
          ...identity,
          redirectUris: [cb1],
          previousRedirectUris: [cb1],
          wasDisabled: true,
          grantsEnded: 0,
          people: 0,
        },
      },
    ]);
    const outstanding = await approvedCode(app, admin, doc.clientId);
    await disable(workspace, approval.id);
    const refused = await exchange(
      app,
      doc.clientId,
      outstanding.code,
      outstanding.verifier,
    );
    expect(refused.status).toBe(400);
    expect(OAuthError.parse(refused.body).error).toBe("invalid_grant");
  },
);

test("a disable waits for code issuance and deletes the code and grant issued by that transaction", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  const approval = await approve(workspace, doc.clientId);
  await policy(workspace, true);
  doc.serve([cb1]);
  const { request, verifier } = await consentRequest(app, admin, doc.clientId);
  const pending = openConsent(secretKey, request, new Date());
  if (!pending) throw new Error("Expected a valid consent request");
  let code = "";
  const response = await requestDuringChange(workspace, {
    lock: async (tx) => {
      const issued = await issueCode(
        tx,
        pending,
        { access: "full", agentId: null },
        { ip: null, userAgent: null },
      );
      if (issued.outcome !== "issued")
        throw new Error("Expected code issuance");
      code = issued.code;
    },
    request: () => disable(workspace, approval.id),
  });
  expect(response.status).toBe(200);
  expect(
    (
      await pool.query("SELECT id FROM oauth_grant WHERE client_id = $1", [
        doc.clientId,
      ])
    ).rowCount,
  ).toBe(0);
  const refused = await exchange(app, doc.clientId, code, verifier);
  expect(refused.status).toBe(400);
  expect(OAuthError.parse(refused.body).error).toBe("invalid_grant");
});

test("approving ends grants outside the list and retains loopback grants on a different port", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const doc = await document(workspace);
  doc.serve([loopback, cb2]);
  const kept = await connect(app, admin, doc.clientId);
  const dropped = await connect(app, admin, doc.clientId, cb2);
  await connect(app, admin, doc.clientId);
  await workspace.pool.query(
    "UPDATE oauth_grant SET scopes = '{read}' WHERE id = (SELECT id FROM oauth_grant ORDER BY id DESC LIMIT 1)",
  );
  doc.serve([loopback]);
  const first = await fetched(workspace, doc.clientId);
  expect(first.grantsEnding).toEqual({ grants: 1, people: 1 });
  expect(first.connections).toEqual({
    grants: 2,
    people: 1,
    writable: { grants: 1, people: 1 },
  });
  expect((await confirm(workspace, first.preview)).status).toBe(201);
  expect((await use(app, kept.access)).status).toBe(200);
  expect((await use(app, dropped.access)).status).toBe(401);
  doc.serve([loopback, "https://client.example.test/another"]);
  const second = await fetched(workspace, doc.clientId);
  expect(second.grantsEnding).toEqual({ grants: 0, people: 0 });
  expect((await confirm(workspace, second.preview)).status).toBe(200);
  await policy(workspace, true);
  expect((await refresh(app, doc.clientId, kept.refresh)).status).toBe(200);
});

test.each(["disable", "re-approval"])(
  "%s deletes expired grants but audits only live grants and their people",
  async (change) => {
    const workspace = await setUpWorkspace();
    const { app, admin, pool } = workspace;
    const member = await addUser(
      workspace,
      "member",
      "member",
      "member@example.test",
    );
    const doc = await document(workspace);
    doc.serve([cb1, cb2]);
    const approval = await approve(workspace, doc.clientId);
    doc.serve([cb1, cb2]);
    await approvedCode(app, member.credentials, doc.clientId);
    await pool.query(
      "UPDATE oauth_code SET expires_at = now() - interval '1 minute'",
    );
    await connect(app, admin, doc.clientId);

    if (change === "disable") {
      expect((await disable(workspace, approval.id)).status).toBe(200);
    } else {
      doc.serve([cb2]);
      const narrowed = await fetched(workspace, doc.clientId);
      expect(narrowed.grantsEnding).toEqual({ grants: 1, people: 1 });
      expect((await confirm(workspace, narrowed.preview)).status).toBe(200);
    }
    const { rows } = await pool.query(
      "SELECT detail FROM auth_audit WHERE action = $1 ORDER BY id DESC LIMIT 1",
      [
        change === "disable"
          ? "oauthClientDocumentDisable"
          : "oauthClientDocumentApprove",
      ],
    );
    expect(rows[0]?.detail).toMatchObject({ grantsEnded: 1, people: 1 });
    expect(
      (
        await pool.query("SELECT id FROM oauth_grant WHERE client_id = $1", [
          doc.clientId,
        ])
      ).rowCount,
    ).toBe(0);
  },
);

test("repeating an unchanged approval leaves a later grant through a new redirect URI active", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  await approve(workspace, doc.clientId);
  doc.serve([cb1]);
  const unchanged = await fetched(workspace, doc.clientId);
  expect((await confirm(workspace, unchanged.preview)).status).toBe(200);

  await doc.change([cb1, cb2]);
  const later = await connect(app, admin, doc.clientId, cb2);
  expect((await confirm(workspace, unchanged.preview)).status).toBe(200);
  expect((await use(app, later.access)).status).toBe(200);
  expect((await refresh(app, doc.clientId, later.refresh)).status).toBe(200);
  expect(
    (
      await pool.query(
        "SELECT id FROM auth_audit WHERE action = 'oauthClientDocumentApprove'",
      )
    ).rowCount,
  ).toBe(1);
});

test("metadata approval rejects redirect URI credentials by index without recording them and mode-off sign-in accepts the URI", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const doc = await document(workspace);
  const password = randomBytes(16).toString("hex");
  const uri = `https://user:${password}@client.example.test/callback`;
  doc.serve([cb1, uri]);
  const refused = await preview(workspace, doc.clientId);
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.body).includes(password)).toBe(false);
  expect(refused.body).toMatchObject({
    type: "urn:resolay:problem:validation",
    errors: [
      {
        pointer: "/clientId",
        detail:
          "The redirect URI at index 1 must not contain a username or password.",
      },
    ],
  });
  doc.serve([cb1, uri]);
  await connect(app, admin, doc.clientId, uri);

  doc.serve([cb1]);
  const approval = await approve(workspace, doc.clientId);
  await pool.query(
    "UPDATE oauth_client_approval SET redirect_uris = $1 WHERE id = $2",
    [[cb1, uri], approval.id],
  );
  doc.serve([cb2]);
  await approve(workspace, doc.clientId, 200);
  const { rowCount } = await pool.query(
    "SELECT id FROM auth_audit WHERE strpos(detail::text, $1) > 0",
    [password],
  );
  expect(rowCount).toBe(0);
});

test("with the mode off consent can display a removed redirect URI but neither decision redirects to it", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  await approve(workspace, doc.clientId);
  doc.serve([cb1]);
  const pending = await consentRequest(app, admin, doc.clientId);
  await doc.change([cb2]);
  await authorizationRefused(app, admin, doc.clientId, cb1, 400);
  const consentPath = `/api/v1/oauth/consent?request=${encodeURIComponent(pending.request)}`;
  expect((await send(app, "GET", consentPath, { as: admin })).status).toBe(200);
  for (const decision of ["approve", "cancel"]) {
    const response = await decide(app, admin, {
      request: pending.request,
      decision,
    });
    expect(response.status).toBe(400);
    expect(response.headers.has("location")).toBe(false);
  }
  expect((await policy(workspace, true)).status).toBe(200);
  expect((await send(app, "GET", consentPath, { as: admin })).status).toBe(404);
});

test("approval previews are credential-bound, expire, reject tampering and stale state, and replay without a new audit entry", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const other = await addUser(
    workspace,
    "other",
    "admin",
    "other@example.test",
  );
  const doc = await document(workspace);
  doc.serve([cb1]);
  const first = await fetched(workspace, doc.clientId);
  const changed =
    (first.preview.startsWith("A") ? "B" : "A") + first.preview.slice(1);
  expect((await confirm(workspace, changed)).status).toBe(400);
  expect(
    (await confirm(workspace, first.preview, other.credentials)).status,
  ).toBe(400);
  const future = appFor(workspace, {
    now: () => new Date(Date.now() + 11 * 60_000),
  });
  expect(
    (await confirm({ ...workspace, app: future }, first.preview)).status,
  ).toBe(400);
  expect(
    (await pool.query("SELECT id FROM oauth_client_approval")).rowCount,
  ).toBe(0);
  const created = await confirm(workspace, first.preview);
  expect(created.status).toBe(201);
  const approval = OAuthClientApproval.parse(created.body);
  expect((await confirm(workspace, first.preview)).status).toBe(200);
  expect(
    (
      await pool.query(
        "SELECT id FROM auth_audit WHERE action = 'oauthClientDocumentApprove'",
      )
    ).rowCount,
  ).toBe(1);

  doc.serve([cb1, cb2]);
  const beforeDisable = await fetched(workspace, doc.clientId);
  await disable(workspace, approval.id);
  const stale = await confirm(workspace, beforeDisable.preview);
  expect(stale).toMatchObject({
    status: 400,
    body: {
      errors: [
        {
          pointer: "/preview",
          detail:
            "The approval changed after the document was fetched. Fetch it again.",
        },
      ],
    },
  });
  expect(
    OAuthClientApproval.parse((await view(workspace, approval.id)).body)
      .disabled,
  ).toBe(true);
  doc.serve([cb2]);
  const beforeOther = await fetched(workspace, doc.clientId);
  doc.serve([cb1, cb2]);
  const next = await preview(workspace, doc.clientId, other.credentials);
  const otherPreview = OAuthClientDocumentPreview.parse(next.body);
  expect(
    (await confirm(workspace, otherPreview.preview, other.credentials)).status,
  ).toBe(200);
  expect((await confirm(workspace, beforeOther.preview)).status).toBe(400);
  expect(
    OAuthClientApproval.parse((await view(workspace, approval.id)).body)
      .redirectUris,
  ).toEqual([cb1, cb2]);
  expect(
    (
      await send(app, "PATCH", `${approvals}/${approval.id}`, {
        as: admin,
        body: { disabled: false },
      })
    ).status,
  ).toBe(400);
});

test.each(["dynamic", "document"] as const)(
  "no-exchange-check, no-refresh-check, no-use-check: an existing %s client is refused at every checkpoint in the mode",
  async (kind) => {
    const workspace = await setUpWorkspace();
    const { app, admin, pool } = workspace;

    const doc = kind === "document" ? await document(workspace) : null;
    doc?.serve([cb1]);
    const id = doc?.clientId ?? (await registered(app)).client_id;
    const tokens = await connect(app, admin, id);
    const unspent = await approvedCode(app, admin, id);
    const pending = await consentRequest(app, admin, id);
    await policy(workspace, true);
    await authorizationRefused(app, admin, id);
    const consent = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(pending.request)}`,
      { as: admin },
    );
    expect(consent).toMatchObject({
      status: 403,
      body: { type: "urn:resolay:problem:client-not-allowed" },
    });
    for (const decision of ["approve", "cancel"]) {
      const response = await decide(app, admin, {
        request: pending.request,
        decision,
        access: "full",
      });
      expect(response.status).toBe(403);
      expect(response.headers.has("location")).toBe(false);
    }
    expectInvalidGrant(
      await exchange(app, id, unspent.code, unspent.verifier),
      true,
    );
    expectInvalidGrant(await refresh(app, id, tokens.refresh), true);
    const useRefused = await use(app, tokens.access);
    expect(useRefused.status).toBe(401);
    expect(useRefused.challenge).toContain('error="invalid_token"');
    const { rows } = await pool.query(
      "SELECT used_at FROM oauth_refresh_token WHERE hash = $1",
      [sha256(tokens.refresh)],
    );
    expect(rows).toEqual([{ used_at: null }]);
    const grants = (
      await send(app, "GET", "/api/v1/me/oauth-grants", { as: admin })
    ).body as { data: unknown[] };
    expect(
      grants.data.map((grant) => OAuthGrant.parse(grant).clientAllowed),
    ).toEqual([false]);
    await policy(workspace, false);
    expectInvalidGrant(await exchange(app, id, unspent.code, unspent.verifier));
    expect((await use(app, tokens.access)).status).toBe(200);
    expect((await refresh(app, id, tokens.refresh)).status).toBe(200);
  },
);

async function adminClient(workspace: Workspace, name: string) {
  const result = await send(
    workspace.app,
    "POST",
    "/api/v1/admin/oauth-clients",
    {
      as: workspace.admin,
      body: {
        name,
        redirectUris: [cb1],
        tokenEndpointAuthMethod: "none",
      },
    },
  );
  expect(result.status).toBe(201);
  return (result.body as { id: string }).id;
}

test("allowed admin registrations and approved documents connect in the mode while names confer no access", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const name = "Shared client name";
  const id = await adminClient(workspace, name);

  const dynamic = await registered(app, "none", { client_name: name });
  const doc = await document(workspace, name);
  const another = await document(workspace, name);
  doc.serve([cb1]);
  const accepted = await approve(workspace, doc.clientId);
  const count = await policy(workspace, true);
  expect(OAuthClientPolicy.parse(count.body).allowList).toEqual({
    registeredClients: 1,
    approvedDocuments: 1,
  });
  expect((await use(app, (await connect(app, admin, id)).access)).status).toBe(
    200,
  );
  doc.serve([cb1]);
  const tokens = await connect(app, admin, doc.clientId);
  expect((await use(app, tokens.access)).status).toBe(200);
  another.serve([cb1]);
  await authorizationRefused(app, admin, another.clientId);
  await authorizationRefused(app, admin, dynamic.client_id);
  expect(another.receiver.received).toHaveLength(0);
  await pool.query(
    "UPDATE oauth_grant SET redirect_uri = NULL WHERE client_id = $1",
    [doc.clientId],
  );
  expectInvalidGrant(await refresh(app, doc.clientId, tokens.refresh), true);
  expect((await use(app, tokens.access)).status).toBe(401);
  await policy(workspace, false);
  expect((await refresh(app, doc.clientId, tokens.refresh)).status).toBe(200);
  await disable(workspace, accepted.id);
  await pool.query(
    "UPDATE oauth_client SET metadata_expires_at = now() - interval '11 minutes' WHERE id = $1",
    [doc.clientId],
  );
  await pruneOAuthSignIn(database(pool));
  expect(
    (
      await pool.query("SELECT id FROM oauth_client WHERE id = $1", [
        doc.clientId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    OAuthClientApproval.parse((await view(workspace, accepted.id)).body)
      .disabled,
  ).toBe(true);
});

test("an empty allow list refuses OAuth grants while agent client credentials and personal API keys still work", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const app = appFor(workspace, { oauthClientRegistration: false });
  const agent = await addAgent(workspace, "agent");
  const existing = await agentToken(workspace, agent, ["read"]);
  const personal = await personalToken(workspace, admin, ["read"]);

  const dynamic = await registered(workspace.app);
  const oauth = await connect(app, admin, dynamic.client_id);
  expect((await use(app, oauth.access)).status).toBe(200);
  const enabled = OAuthClientPolicy.parse(
    (await policy({ ...workspace, app }, true)).body,
  );
  expect(enabled.allowList).toEqual({
    registeredClients: 0,
    approvedDocuments: 0,
  });
  expect(enabled.refusedInMode).toEqual({ grants: 1, people: 1 });
  expect((await use(app, oauth.access)).status).toBe(401);
  await authorizationRefused(app, admin, dynamic.client_id);
  expectInvalidGrant(
    await refresh(app, dynamic.client_id, oauth.refresh),
    true,
  );
  const newAgent = await agentToken(workspace, agent, ["read"]);
  expect((await whoamiOver(app, "/mcp", existing)).status).toBe(200);
  expect((await whoamiOver(app, "/mcp", newAgent)).status).toBe(200);
  expect((await whoamiOver(app, "/mcp", personal)).status).toBe(200);
});

test("policy counts live disallowed grants and distinct people across all client sources", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const other = await addUser(
    workspace,
    "other",
    "member",
    "other@example.test",
  );

  const dynamic = await registered(app);
  const configured = await adminClient(workspace, "Configured");
  const unknown = await document(workspace);
  const approved = await document(workspace);
  await connect(app, admin, dynamic.client_id);
  const expired = await connect(app, other.credentials, dynamic.client_id);
  await pool.query(
    "UPDATE oauth_refresh_token SET expires_at = now() WHERE hash = $1",
    [sha256(expired.refresh)],
  );
  unknown.serve([cb1]);
  await connect(app, admin, unknown.clientId);
  approved.serve([cb1]);
  const allowed = await approve(workspace, approved.clientId);
  approved.serve([cb1, cb2]);
  await connect(app, other.credentials, approved.clientId, cb2);
  await connect(app, admin, approved.clientId);
  await connect(app, other.credentials, configured);
  const { body } = await send(app, "GET", oauthPolicyPath, { as: admin });
  expect(OAuthClientPolicy.parse(body).refusedInMode).toEqual({
    grants: 3,
    people: 2,
  });
  unknown.serve([cb1]);
  const newer = await approve(workspace, unknown.clientId);
  const first = page(OAuthClientApproval).parse(
    (await send(app, "GET", `${approvals}?limit=1`, { as: admin })).body,
  );
  expect(first.data.map(({ id }) => id)).toEqual([newer.id]);
  const next = page(OAuthClientApproval).parse(
    (
      await send(
        app,
        "GET",
        `${approvals}?limit=1&cursor=${first.nextCursor}`,
        { as: admin },
      )
    ).body,
  );
  expect(next.data.map(({ id }) => id)).toEqual([allowed.id]);
  expect(next.nextCursor).toBeNull();
});

test("an explicit maximum on approval narrows existing grants, and reapproval keeps it unless specified", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  const old = await signedIn(app, admin, doc.clientId);
  expect(old.scope).toBe("read write");

  doc.serve([cb1]);
  const shown = await fetched(workspace, doc.clientId);
  expect(shown.maximumAccess).toBe("full");
  const created = await send(app, "POST", approvals, {
    as: admin,
    body: { preview: shown.preview, maximumAccess: "read" },
  });
  expect(created.status).toBe(201);
  const approval = OAuthClientApproval.parse(created.body);
  expect(approval).toMatchObject({
    maximumAccess: "read",
    connections: { grants: 1, people: 1, writable: { grants: 0, people: 0 } },
  });
  expect((await use(app, old.access_token)).status).toBe(401);
  await policy(workspace, true);
  expect((await signedIn(app, admin, doc.clientId)).scope).toBe("read");
  await policy(workspace, false);
  expect((await signedIn(app, admin, doc.clientId)).scope).toBe("read");
  const otherId = `${doc.clientId}/`;
  doc.serve([cb1], otherId);
  expect((await signedIn(app, admin, otherId)).scope).toBe("read write");

  const path = `${approvals}/${approval.id}`;
  for (const body of [
    {},
    { disabled: false },
    { disabled: true, maximumAccess: "read" },
    { maximumAccess: "full", extra: true },
    { disabled: true, extra: true },
  ]) {
    const sent = await send(app, "PATCH", path, { as: admin, body });
    expect([sent.status, Problem.parse(sent.body).type]).toEqual([
      400,
      "urn:resolay:problem:validation",
    ]);
  }
  const unchanged = await send(app, "PATCH", path, {
    as: admin,
    body: { maximumAccess: "read" },
  });
  expect(unchanged.status).toBe(200);
  doc.serve([cb1]);
  const again = await fetched(workspace, doc.clientId);
  expect(again.maximumAccess).toBe("read");
  expect(
    OAuthClientApproval.parse((await confirm(workspace, again.preview)).body)
      .maximumAccess,
  ).toBe("read");
  const raised = await send(app, "POST", approvals, {
    as: admin,
    body: { preview: again.preview, maximumAccess: "full" },
  });
  expect(raised.status).toBe(200);
  expect(OAuthClientApproval.parse(raised.body).maximumAccess).toBe("full");
  expect(
    issued(await refresh(app, doc.clientId, old.refresh_token)).scope,
  ).toBe("read");

  const identity = {
    clientId: doc.clientId,
    name: doc.name,
    approvalId: approval.id,
  };
  const actor_id = await workspaceAdminId(workspace);
  expect(
    (
      await pool.query(
        "SELECT actor_id, detail FROM auth_audit WHERE action = 'oauthClientAccessChange' ORDER BY id",
      )
    ).rows,
  ).toEqual([
    {
      actor_id,
      detail: {
        ...identity,
        maximumAccess: { from: "full", to: "read" },
        grantsNarrowed: 1,
        people: 1,
      },
    },
    {
      actor_id,
      detail: {
        ...identity,
        maximumAccess: { from: "read", to: "full" },
        grantsNarrowed: 0,
        people: 0,
      },
    },
  ]);
});

test.each(["while disabled", "on re-approval"])(
  "a read limit set %s narrows writable grants only when the approval is enabled again",
  async (when) => {
    const workspace = await setUpWorkspace();
    const { app, admin, pool } = workspace;
    const doc = await document(workspace);
    doc.serve([cb1]);
    const { id } = await approve(workspace, doc.clientId);
    expect((await disable(workspace, id)).status).toBe(200);
    doc.serve([cb1]);
    const pair = await signedIn(app, admin, doc.clientId);
    expect(pair.scope).toBe("read write");

    if (when === "while disabled") {
      const saved = await send(app, "PATCH", `${approvals}/${id}`, {
        as: admin,
        body: { maximumAccess: "read" },
      });
      expect(saved.status).toBe(200);
      expect(OAuthClientApproval.parse(saved.body)).toMatchObject({
        disabled: true,
        maximumAccess: "read",
        connections: { writable: { grants: 1, people: 1 } },
      });
      const audit = await pool.query(
        "SELECT detail FROM auth_audit WHERE action = 'oauthClientAccessChange'",
      );
      expect(audit.rows).toMatchObject([
        {
          detail: {
            approvalId: id,
            maximumAccess: { from: "full", to: "read" },
            grantsNarrowed: 0,
            people: 0,
          },
        },
      ]);
    }
    const caller = await callerOfBearer(
      database(pool),
      `Bearer ${pair.access_token}`,
      "/mcp",
      "mcp",
    );
    expect(caller?.scopes).toEqual(
      new Set(["read", "tasks:write", "comments:write"]),
    );

    doc.serve([cb1]);
    const { preview } = await fetched(workspace, doc.clientId);
    const reapproved = await send(app, "POST", approvals, {
      as: admin,
      body:
        when === "while disabled"
          ? { preview }
          : { preview, maximumAccess: "read" },
    });
    expect(reapproved.status).toBe(200);
    expect(OAuthClientApproval.parse(reapproved.body)).toMatchObject({
      disabled: false,
      maximumAccess: "read",
      connections: { grants: 1, people: 1, writable: { grants: 0, people: 0 } },
    });
    const audits = await pool.query(
      "SELECT action, detail FROM auth_audit WHERE action IN ('oauthClientAccessChange', 'oauthClientDocumentApprove') ORDER BY id DESC LIMIT 2",
    );
    expect(audits.rows).toMatchObject(
      when === "while disabled"
        ? [
            {
              action: "oauthClientDocumentApprove",
              detail: {
                wasDisabled: true,
                grantsNarrowed: 1,
                peopleNarrowed: 1,
              },
            },
            { action: "oauthClientAccessChange" },
          ]
        : [
            {
              action: "oauthClientAccessChange",
              detail: { grantsNarrowed: 1 },
            },
            { action: "oauthClientDocumentApprove" },
          ],
    );
    expect((await use(app, pair.access_token)).status).toBe(401);
    expect(
      issued(await refresh(app, doc.clientId, pair.refresh_token)).scope,
    ).toBe("read");
  },
);

test("lowering an approval narrows expired grants but counts only live grants and their people", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const member = await addUser(workspace, "member");
  const doc = await document(workspace);
  doc.serve([cb1]);
  const { id } = await approve(workspace, doc.clientId);
  doc.serve([cb1]);
  await approvedCode(app, member.credentials, doc.clientId);
  await pool.query(
    "UPDATE oauth_code SET expires_at = now() - interval '1 minute'",
  );
  await signedIn(app, admin, doc.clientId);

  const lowered = await send(app, "PATCH", `${approvals}/${id}`, {
    as: admin,
    body: { maximumAccess: "read" },
  });
  expect(lowered.status).toBe(200);
  const grants = await pool.query(
    "SELECT scopes FROM oauth_grant WHERE client_id = $1",
    [doc.clientId],
  );
  expect(grants.rows).toEqual([{ scopes: ["read"] }, { scopes: ["read"] }]);
  const audit = await pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientAccessChange'",
  );
  expect(audit.rows).toMatchObject([
    { detail: { approvalId: id, grantsNarrowed: 1, people: 1 } },
  ]);
});

test("lowering an approval narrows its writable grants, including connections made while disabled when re-enabled", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const doc = await document(workspace);
  doc.serve([cb1]);
  const { id } = await approve(workspace, doc.clientId);
  doc.serve([cb1]);
  const before = await signedIn(app, admin, doc.clientId);
  expect(before.scope).toBe("read write");
  const path = `${approvals}/${id}`;
  const beforeLowering = OAuthClientApproval.parse(
    (await view(workspace, id)).body,
  );
  expect(beforeLowering.connections.writable).toEqual({ grants: 1, people: 1 });
  const lowered = await send(app, "PATCH", path, {
    as: admin,
    body: { maximumAccess: "read" },
  });
  expect(lowered.status).toBe(200);
  expect(OAuthClientApproval.parse(lowered.body).connections.writable).toEqual({
    grants: 0,
    people: 0,
  });
  expect((await use(app, before.access_token)).status).toBe(401);
  expect(
    issued(await refresh(app, doc.clientId, before.refresh_token)).scope,
  ).toBe("read");
  expect((await disable(workspace, id)).status).toBe(200);
  doc.serve([cb1]);
  const whileDisabled = await signedIn(app, admin, doc.clientId);
  expect(whileDisabled.scope).toBe("read write");
  doc.serve([cb1]);
  const shown = await fetched(workspace, doc.clientId);
  expect(shown.connections.writable).toEqual({ grants: 1, people: 1 });
  const reapproved = await send(app, "POST", approvals, {
    as: admin,
    body: { preview: shown.preview },
  });
  expect(OAuthClientApproval.parse(reapproved.body).maximumAccess).toBe("read");
  expect((await use(app, whileDisabled.access_token)).status).toBe(401);
  const audits = await workspace.pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientAccessChange' ORDER BY id",
  );
  expect(audits.rows).toHaveLength(1);
  const approved = await workspace.pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientDocumentApprove' ORDER BY id DESC LIMIT 1",
  );
  expect(approved.rows[0]?.detail).toMatchObject({
    approvalId: id,
    wasDisabled: true,
    grantsNarrowed: 1,
    peopleNarrowed: 1,
  });
  doc.serve([cb1]);
  await approve(workspace, doc.clientId, 200);
  const afterUnchanged = await workspace.pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientAccessChange' ORDER BY id",
  );
  expect(afterUnchanged.rows).toEqual(audits.rows);
  const raised = await send(app, "PATCH", path, {
    as: admin,
    body: { maximumAccess: "full" },
  });
  expect(raised.status).toBe(200);
  expect(
    issued(await refresh(app, doc.clientId, whileDisabled.refresh_token)).scope,
  ).toBe("read");
});
