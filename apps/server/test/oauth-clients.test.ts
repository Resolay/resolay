import { randomBytes } from "node:crypto";
import {
  AdminOAuthClient,
  AuditEntryTypeDescription,
  AuthorizationServerMetadata,
  CreatedAdminOAuthClient,
  Me,
  OAuthClientPolicy,
  OAuthConsent,
  OAuthError,
  OAuthTokenResponse,
  Problem,
  page,
  RotatedOAuthClientSecret,
} from "@resolay/schema";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { lockClientGrantCreation } from "../src/auth/oauth/grant-access.ts";
import { pruneOAuthSignIn } from "../src/auth/oauth/grants.ts";
import { sha256 } from "../src/auth/secrets.ts";
import { parseConfig } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import {
  appFor,
  publicUrl,
  type Sent,
  send,
  sendForm,
  type TestApp,
} from "./client.ts";
import { createDatabase } from "./database.ts";
import { requestDuringChange, waitersOnLocks } from "./during-lock.ts";
import {
  addAgent,
  addIdentityProvider,
  agentToken,
  basicAuthorization,
  personalToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { heldTransaction, settledBeforeTeardown } from "./held-locks.ts";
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
import { person } from "./task-fixtures.ts";

const clientsPath = "/api/v1/admin/oauth-clients";
const policyPath = "/api/v1/admin/oauth-client-policy";
const metadataPath = "/.well-known/oauth-authorization-server";
const input = {
  name: "Test client",
  redirectUris: [redirectUri],
  tokenEndpointAuthMethod: "none",
} as const;
const blockedGrant = {
  error: "invalid_grant",
  error_description: "A workspace admin has not allowed this client.",
};
const stderr: string[] = [];
let restoreStderr: () => void;

beforeAll(() => {
  const capture = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
  restoreStderr = () => capture.mockRestore();
});

afterAll(() => {
  restoreStderr();
  expect(stderr.join("").includes("rss_")).toBe(false);
});

async function createClient(
  { app, admin }: Workspace,
  tokenEndpointAuthMethod: AdminOAuthClient["tokenEndpointAuthMethod"] = "none",
  name: string = input.name,
) {
  const sent = await send(app, "POST", clientsPath, {
    as: admin,
    body: { ...input, name, tokenEndpointAuthMethod },
  });
  expect(sent.status).toBe(201);
  return CreatedAdminOAuthClient.parse(sent.body);
}

function setDisabled({ app, admin }: Workspace, id: string, disabled: boolean) {
  return send(app, "PATCH", `${clientsPath}/${id}`, {
    as: admin,
    body: { disabled },
  });
}

function rotateSecret({ app, admin }: Workspace, id: string) {
  return send(app, "POST", `${clientsPath}/${id}/rotate-secret`, { as: admin });
}

async function metadata(app: TestApp) {
  const response = await app.request(metadataPath);
  expect(response.status).toBe(200);
  return AuthorizationServerMetadata.parse(await response.json());
}

function authenticatedTokenRequest(
  app: TestApp,
  clientId: string,
  secret: string,
  fields: Record<string, string>,
  method: "basic" | "post",
) {
  return method === "basic"
    ? sendForm(app, "/oauth/token", fields, {
        authorization: basicAuthorization({ clientId, clientSecret: secret }),
      })
    : sendForm(app, "/oauth/token", {
        ...fields,
        client_id: clientId,
        client_secret: secret,
      });
}

function secretOf(client: CreatedAdminOAuthClient): string {
  if (client.clientSecret === null)
    throw new Error("Confidential clients receive a secret");
  return client.clientSecret;
}

async function tableLock({ pool }: Workspace, statement: string) {
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query(statement);
  } catch (error) {
    connection.release(true);
    throw error;
  }
  return async () => {
    try {
      await connection.query("ROLLBACK");
    } finally {
      connection.release();
    }
  };
}

test("dynamic client registration is off by default or when empty and accepts only on or off in the environment", () => {
  const environment = {
    DATABASE_URL: "postgres://db.example.test/resolay",
    RESOLAY_PUBLIC_URL: "https://server.example.test",
    RESOLAY_SECRET_KEY: randomBytes(32).toString("base64"),
  };
  expect(parseConfig(environment).oauthClientRegistration).toBe(false);
  for (const [value, enabled] of [
    ["", false],
    ["off", false],
    ["on", true],
  ] as const) {
    expect(
      parseConfig({ ...environment, RESOLAY_OAUTH_CLIENT_REGISTRATION: value })
        .oauthClientRegistration,
    ).toBe(enabled);
  }
  expect(() =>
    parseConfig({
      ...environment,
      RESOLAY_OAUTH_CLIENT_REGISTRATION: "invalid",
    }),
  ).toThrow("RESOLAY_OAUTH_CLIENT_REGISTRATION");
});

test("dynamic registration stays closed until setup creates the workspace", async () => {
  const db = await createDatabase();
  const app = appFor(db, { oauthClientRegistration: true });
  expect((await metadata(app)).registration_endpoint).toBeUndefined();
  expect((await register(app)).status).toBe(404);
  expect((await db.pool.query("SELECT id FROM oauth_client")).rowCount).toBe(0);

  await setUpWorkspace(db);
  expect((await metadata(app)).registration_endpoint).toBeDefined();
  expect((await register(app)).status).toBe(201);
});

test.each([false, true])(
  "dynamic client registration %s controls discovery, registration, and the read-only admin status",
  async (oauthClientRegistration) => {
    const workspace = await setUpWorkspace();
    const app = appFor(workspace, { oauthClientRegistration });
    const { admin } = workspace;

    expect((await metadata(app)).registration_endpoint).toBe(
      oauthClientRegistration
        ? new URL("/oauth/register", publicUrl).href
        : undefined,
    );
    expect((await register(app)).status).toBe(
      oauthClientRegistration ? 201 : 404,
    );
    const status = await send(app, "GET", policyPath, { as: admin });
    expect(status.status).toBe(200);
    expect(OAuthClientPolicy.parse(status.body)).toEqual({
      registeredClientsOnly: false,
      refusedInMode: { grants: 0, people: 0 },
      allowList: { registeredClients: 0, approvedDocuments: 0 },
      dynamicRegistration: {
        configured: oauthClientRegistration,
        accepting: oauthClientRegistration,
        acceptsWhenAnyClient: oauthClientRegistration,
      },
    });
    expect(
      (
        await send(app, "PATCH", policyPath, {
          as: admin,
          body: { dynamicRegistration: !oauthClientRegistration },
        })
      ).status,
    ).toBe(400);
  },
);

test("configured registration is not accepting when OAuth sign-in is unavailable", async () => {
  const workspace = await setUpWorkspace();
  const app = appFor(workspace, {
    publicUrl: new URL("http://server.example.test"),
    oauthClientRegistration: true,
  });

  const status = await send(app, "GET", policyPath, { as: workspace.admin });
  expect(status.status).toBe(200);
  expect(OAuthClientPolicy.parse(status.body)).toEqual({
    registeredClientsOnly: false,
    refusedInMode: { grants: 0, people: 0 },
    allowList: { registeredClients: 0, approvedDocuments: 0 },
    dynamicRegistration: {
      configured: true,
      accepting: false,
      acceptsWhenAnyClient: false,
    },
  });
  expect((await register(app)).status).toBe(404);
});

test("existing dynamically registered clients can sign in and refresh after registration is turned off", async () => {
  const workspace = await setUpWorkspace();
  const accepting = appFor(workspace, { oauthClientRegistration: true });
  const client = await registered(accepting);

  const tokens = await signedIn(
    workspace.app,
    workspace.admin,
    client.client_id,
  );
  expect(
    (await refresh(workspace.app, client.client_id, tokens.refresh_token))
      .status,
  ).toBe(200);
});

test("an admin registers and pages clients and sees validation errors for refused redirect URIs", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const first = await createClient(workspace, "none", "  Public client  ");
  expect(first.id).toMatch(/^[0-9a-f]{32}$/);
  expect(first.clientSecret === null).toBe(true);
  expect(first.name).toBe("Public client");
  const second = await createClient(workspace, "none", "Newer client");
  const clientsPage = page(AdminOAuthClient);
  const list = clientsPage.parse(
    (await send(app, "GET", `${clientsPath}?limit=1`, { as: admin })).body,
  );
  expect(list.data.map((client) => client.id)).toEqual([second.id]);
  const next = clientsPage.parse(
    (
      await send(
        app,
        "GET",
        `${clientsPath}?limit=1&cursor=${list.nextCursor}`,
        { as: admin },
      )
    ).body,
  );
  expect(next.data.map((client) => client.id)).toEqual([first.id]);
  expect(next.nextCursor).toBeNull();
  const refused = await send(app, "POST", clientsPath, {
    as: admin,
    body: { ...input, redirectUris: ["http://client.example.test/callback"] },
  });
  expect([refused.status, refused.body]).toMatchObject([
    400,
    {
      type: "urn:resolay:problem:validation",
      errors: [{ pointer: "/redirectUris/0" }],
    },
  ]);
  for (const response of [
    await send(app, "GET", `${clientsPath}/missing`, { as: admin }),
    await setDisabled(workspace, "missing", true),
    await rotateSecret(workspace, "missing"),
  ])
    expect(response.status).toBe(404);
});

test("admin registration rejects unknown properties", async () => {
  const { app, admin } = await setUpWorkspace();
  const response = await send(app, "POST", clientsPath, {
    as: admin,
    body: { ...input, unexpected: true },
  });
  expect([response.status, response.body]).toMatchObject([
    400,
    { type: "urn:resolay:problem:validation" },
  ]);
});

test("admin registration rejects redirect URI credentials without recording them and dynamic registration accepts the URI", async () => {
  const workspace = await setUpWorkspace();
  const { admin, pool } = workspace;
  const app = appFor(workspace, { oauthClientRegistration: true });
  const password = randomBytes(16).toString("hex");
  const uri = `https://user:${password}@client.example.test/callback`;
  const refused = await send(app, "POST", clientsPath, {
    as: admin,
    body: { ...input, redirectUris: [redirectUri, uri] },
  });
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.body).includes(password)).toBe(false);
  expect(refused.body).toMatchObject({
    type: "urn:resolay:problem:validation",
    errors: [{ pointer: "/redirectUris/1" }],
  });
  expect((await register(app, { redirect_uris: [uri] })).status).toBe(201);
  const { rowCount } = await pool.query(
    "SELECT id FROM auth_audit WHERE strpos(detail::text, $1) > 0",
    [password],
  );
  expect(rowCount).toBe(0);
});

test.each(["basic", "post"] as const)(
  "a confidential client authenticates with its configured %s method and GET omits the secret",
  async (method) => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const client = await createClient(
      workspace,
      method === "basic" ? "client_secret_basic" : "client_secret_post",
    );
    const secret = secretOf(client);
    expect(secret.startsWith("rss_")).toBe(true);
    const fetched = await send(app, "GET", `${clientsPath}/${client.id}`, {
      as: admin,
    });
    expect(fetched.status).toBe(200);
    expect(
      typeof fetched.body === "object" &&
        fetched.body !== null &&
        Object.hasOwn(fetched.body, "clientSecret"),
    ).toBe(false);
    const { code, verifier } = await approvedCode(app, admin, client.id);
    const fields = {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    };
    const wrong = await authenticatedTokenRequest(
      app,
      client.id,
      secret,
      fields,
      method === "basic" ? "post" : "basic",
    );
    expect([wrong.status, OAuthError.parse(wrong.body).error]).toEqual([
      401,
      "invalid_client",
    ]);
    const answer = await authenticatedTokenRequest(
      app,
      client.id,
      secret,
      fields,
      method,
    );
    expect(answer.status).toBe(200);
  },
);

test("disable ends two people's connections and enable never restores either connection", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const member = await person(workspace, "member");
  const client = await createClient(workspace);
  const first = await signedIn(app, admin, client.id);
  const second = await signedIn(app, member.credentials, client.id);
  const readClient = async () =>
    AdminOAuthClient.parse(
      (await send(app, "GET", `${clientsPath}/${client.id}`, { as: admin }))
        .body,
    );
  expect((await readClient()).connections).toEqual({
    grants: 2,
    people: 2,
    writable: { grants: 2, people: 2 },
  });
  expect((await readClient()).lastUsedAt).toBeNull();
  for (const tokens of [first, second]) {
    expect(
      (
        await whoamiOver(app, "/mcp", {
          kind: "token",
          secret: tokens.access_token,
        })
      ).status,
    ).toBe(200);
  }
  expect((await readClient()).lastUsedAt).toEqual(expect.any(String));

  const disabled = await setDisabled(workspace, client.id, true);
  expect([disabled.status, disabled.body]).toMatchObject([
    200,
    { disabled: true, connections: { grants: 0, people: 0 }, lastUsedAt: null },
  ]);
  for (const tokens of [first, second]) {
    const mcp = await whoamiOver(app, "/mcp", {
      kind: "token",
      secret: tokens.access_token,
    });
    expect(mcp.status).toBe(401);
    expect(mcp.challenge).toMatch(/error="invalid_token"/);
    const refreshed = await refresh(app, client.id, tokens.refresh_token);
    expect([refreshed.status, refreshed.body]).toEqual([400, blockedGrant]);
  }
  const { rows } = await pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientDisable'",
  );
  expect(rows).toEqual([
    {
      detail: {
        clientId: client.id,
        name: client.name,
        grantsEnded: 2,
        people: 2,
      },
    },
  ]);
  expect((await setDisabled(workspace, client.id, false)).status).toBe(200);
  for (const tokens of [first, second]) {
    const refreshed = await refresh(app, client.id, tokens.refresh_token);
    expect([refreshed.status, refreshed.body]).toEqual([
      400,
      { error: "invalid_grant" },
    ]);
  }
  await signedIn(app, member.credentials, client.id);
});

test("disable audits only live connections and deletes expired grants too", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const member = await person(workspace, "member");
  const client = await createClient(workspace);
  await approvedCode(app, member.credentials, client.id);
  await pool.query(
    "UPDATE oauth_code SET expires_at = now() - interval '1 minute'",
  );
  await signedIn(app, admin, client.id);

  const detail = await send(app, "GET", `${clientsPath}/${client.id}`, {
    as: admin,
  });
  expect(AdminOAuthClient.parse(detail.body).connections).toEqual({
    grants: 1,
    people: 1,
    writable: { grants: 1, people: 1 },
  });
  expect((await setDisabled(workspace, client.id, true)).status).toBe(200);
  const { rows } = await pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientDisable'",
  );
  expect(rows).toEqual([
    {
      detail: {
        clientId: client.id,
        name: client.name,
        grantsEnded: 1,
        people: 1,
      },
    },
  ]);
  const remaining = await pool.query(
    "SELECT id FROM oauth_grant WHERE client_id = $1",
    [client.id],
  );
  expect(remaining.rowCount).toBe(0);
});

test("code issuance and deletion of the person's identity provider both complete", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const member = await person(workspace, "member");
  const providerId = await addIdentityProvider(workspace);
  await pool.query(
    "INSERT INTO user_identity (user_id, provider_id, subject) VALUES ($1, $2, 'member')",
    [member.id, providerId],
  );
  const client = await createClient(workspace);
  const { request } = await consentRequest(app, member.credentials, client.id);

  let deletion: Promise<Sent> | undefined;
  const issuance = await requestDuringChange(workspace, {
    lock: (tx) => lockClientGrantCreation(tx, client.id),
    request: async () =>
      decide(app, member.credentials, { request, decision: "approve" }),
    beforeCommit: async () => {
      deletion = send(
        app,
        "DELETE",
        `/api/v1/admin/identity-providers/${providerId}`,
        { as: admin },
      );
      settledBeforeTeardown(deletion);
      await waitersOnLocks(pool, 2);
    },
  });

  expect(issuance.status).toBe(302);
  const location = new URL(issuance.headers.get("location") ?? "");
  expect(location.searchParams.has("code")).toBe(true);
  expect((await deletion)?.status).toBe(204);
});

test("disabled clients cannot use outstanding codes, authorize, or redirect either answer to a sealed request", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const client = await createClient(workspace);
  const { request } = await consentRequest(app, admin, client.id);
  const { code, verifier } = await approvedCode(app, admin, client.id);
  const consent = await send(
    app,
    "GET",
    `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
    { as: admin },
  );
  expect(OAuthConsent.parse(consent.body).client.registeredByAdmin).toBe(true);
  await setDisabled(workspace, client.id, true);
  const exchanged = await exchange(app, client.id, code, verifier);
  expect([exchanged.status, exchanged.body]).toEqual([400, blockedGrant]);
  const refusedConsent = await send(
    app,
    "GET",
    `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
    { as: admin },
  );
  expect([
    refusedConsent.status,
    Problem.parse(refusedConsent.body).type,
  ]).toEqual([403, "urn:resolay:problem:client-not-allowed"]);
  for (const response of [
    await authorize(app, admin, authorizeQuery(client.id, pkce().challenge)),
    await decide(app, admin, { request, decision: "approve" }),
    await decide(app, admin, { request, decision: "cancel" }),
  ]) {
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
    expect(await response.text()).toContain("This app cannot connect");
  }
});

test("disable waits for an approval that is issuing its code, then ends the new grant", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const client = await createClient(workspace);
  const { request, verifier } = await consentRequest(app, admin, client.id);
  const release = await tableLock(
    workspace,
    "LOCK TABLE oauth_code IN SHARE MODE",
  );
  let deciding: Promise<Response> | undefined;
  let disabling: Promise<Sent> | undefined;
  try {
    deciding = Promise.resolve(
      decide(app, admin, { request, decision: "approve" }),
    );
    await waitersOnLocks(pool, 1);
    await expect(
      pool.query(
        "SELECT id FROM oauth_client WHERE id = $1 FOR NO KEY UPDATE NOWAIT",
        [client.id],
      ),
    ).rejects.toMatchObject({ code: "55P03" });
    disabling = setDisabled(workspace, client.id, true);
    await waitersOnLocks(pool, 2);
  } finally {
    await release();
    await Promise.allSettled([deciding, disabling]);
  }
  const approval = await deciding;
  expect(approval?.status).toBe(302);
  expect((await disabling)?.status).toBe(200);
  const code =
    new URL(approval?.headers.get("location") ?? "").searchParams.get("code") ??
    "";
  const exchanged = await exchange(app, client.id, code, verifier);
  expect([exchanged.status, exchanged.body]).toEqual([400, blockedGrant]);
  const { rows } = await pool.query(
    "SELECT detail FROM auth_audit WHERE action = 'oauthClientDisable'",
  );
  expect(rows[0]?.detail).toMatchObject({ grantsEnded: 1, people: 1 });
});

test("rotation invalidates the old secret immediately and keeps the confidential client's grant", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const client = await createClient(workspace, "client_secret_basic");
  const { code, verifier } = await approvedCode(app, admin, client.id);
  const secret = secretOf(client);
  const issued = await authenticatedTokenRequest(
    app,
    client.id,
    secret,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    },
    "basic",
  );
  expect(issued.status).toBe(200);
  const rotated = await rotateSecret(workspace, client.id);
  expect(rotated.status).toBe(200);
  const next = RotatedOAuthClientSecret.parse(rotated.body);
  expect(next.clientSecret !== secret).toBe(true);
  const fields = {
    grant_type: "refresh_token",
    refresh_token: OAuthTokenResponse.parse(issued.body).refresh_token ?? "",
  };
  const stale = await authenticatedTokenRequest(
    app,
    client.id,
    secret,
    fields,
    "basic",
  );
  expect([stale.status, OAuthError.parse(stale.body).error]).toEqual([
    401,
    "invalid_client",
  ]);
  expect(
    (
      await authenticatedTokenRequest(
        app,
        client.id,
        next.clientSecret,
        fields,
        "basic",
      )
    ).status,
  ).toBe(200);
  const publicClient = await createClient(workspace);
  const refused = await rotateSecret(workspace, publicClient.id);
  expect([refused.status, Problem.parse(refused.body).type]).toEqual([
    409,
    "urn:resolay:problem:oauth-client-public",
  ]);
});

test("pruning removes unused dynamic clients after 30 days and keeps admin registrations", async () => {
  const workspace = await setUpWorkspace();
  const app = appFor(workspace, { oauthClientRegistration: true });
  const { pool } = workspace;
  const dynamic = await registered(app);
  const configured = await createClient(workspace);
  await pool.query(
    "UPDATE oauth_client SET created_at = now() - interval '31 days'",
  );
  await pruneOAuthSignIn(database(pool));
  const { rows } = await pool.query("SELECT id FROM oauth_client");
  expect(rows).toEqual([{ id: configured.id }]);
  expect((await setDisabled(workspace, dynamic.client_id, true)).status).toBe(
    404,
  );
});

test("client administration audits the admin and the changed fields without recording secrets", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const { body } = await send(app, "GET", "/api/v1/me", { as: admin });
  const client = await createClient(workspace, "client_secret_post");
  expect((await rotateSecret(workspace, client.id)).status).toBe(200);
  expect((await setDisabled(workspace, client.id, true)).status).toBe(200);
  expect((await setDisabled(workspace, client.id, false)).status).toBe(200);
  const { rows } = await pool.query(
    "SELECT action, actor_id, detail FROM auth_audit WHERE action LIKE 'oauthClient%' ORDER BY at",
  );
  expect(rows.every(({ actor_id }) => actor_id === Me.parse(body).id)).toBe(
    true,
  );
  expect(rows.map(({ action }) => action)).toEqual([
    "oauthClientRegister",
    "oauthClientSecretRotate",
    "oauthClientDisable",
    "oauthClientEnable",
  ]);
  const { rows: leaked } = await pool.query(
    "SELECT count(*)::int AS count FROM auth_audit WHERE strpos(detail::text, 'rss_') > 0",
  );
  expect(leaked[0]?.count).toBe(0);
  const identity = { clientId: client.id, name: client.name };
  expect(rows.map(({ detail }) => detail)).toEqual([
    {
      ...identity,
      redirectUris: input.redirectUris,
      tokenEndpointAuthMethod: "client_secret_post",
      maximumAccess: "full",
    },
    identity,
    { ...identity, grantsEnded: 0, people: 0 },
    identity,
  ]);
});

test("agent client credentials and personal MCP tokens work while the workspace row is locked", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin } = workspace;
  const client = await createClient(workspace, "client_secret_post");
  await setDisabled(workspace, client.id, true);
  const agent = await addAgent(workspace, "agent");
  const personal = await personalToken(workspace, admin, ["read"]);
  const lock = await heldTransaction(workspace);
  await lock.query("SELECT id FROM workspace FOR UPDATE");
  const agentRequest = agentToken(workspace, agent, ["read"]).then((bearer) =>
    whoamiOver(app, "/mcp", bearer),
  );
  const requests = Promise.all([
    agentRequest,
    whoamiOver(app, "/mcp", personal),
  ]);
  settledBeforeTeardown(requests);
  const [agentResult, personalResult] = await requests;
  await lock.end("COMMIT");
  expect(agentResult).toMatchObject({
    status: 200,
    id: agent.id,
  });
  expect(personalResult.status).toBe(200);
  const refused = await authenticatedTokenRequest(
    app,
    client.id,
    secretOf(client),
    {
      grant_type: "client_credentials",
      scope: "read",
    },
    "post",
  );
  expect([refused.status, OAuthError.parse(refused.body).error]).toEqual([
    400,
    "unsupported_grant_type",
  ]);
});

test("the policy also refuses a disabled client whose grant rows are still present", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const client = await createClient(workspace);
  const readonlyResource = `${publicUrl.origin}/mcp/readonly`;
  const tokens = await signedIn(
    app,
    admin,
    client.id,
    { resource: readonlyResource },
    "read",
  );
  const { code, verifier } = await approvedCode(app, admin, client.id);
  await pool.query(
    "UPDATE oauth_client SET disabled_at = now() WHERE id = $1",
    [client.id],
  );

  const use = await whoamiOver(app, "/mcp/readonly", {
    kind: "token",
    secret: tokens.access_token,
  });
  expect(use.status).toBe(401);
  expect(use.challenge).toMatch(/error="invalid_token"/);
  for (const answer of [
    await exchange(app, client.id, code, verifier),
    await refresh(app, client.id, tokens.refresh_token),
  ]) {
    expect([answer.status, answer.body]).toEqual([400, blockedGrant]);
  }
  const refreshRows = await pool.query(
    "SELECT used_at, replaced_by FROM oauth_refresh_token WHERE hash = $1",
    [sha256(tokens.refresh_token)],
  );
  expect(refreshRows.rows).toEqual([{ used_at: null, replaced_by: null }]);

  await pool.query("UPDATE oauth_client SET disabled_at = NULL WHERE id = $1", [
    client.id,
  ]);
  const spent = await exchange(app, client.id, code, verifier);
  expect([spent.status, spent.body]).toEqual([400, { error: "invalid_grant" }]);
  expect((await refresh(app, client.id, tokens.refresh_token)).status).toBe(
    200,
  );
});

test("an admin registration binds the exact loopback redirect URI", async () => {
  const workspace = await setUpWorkspace();
  const client = await createClient(workspace);
  const changedPort = new URL(redirectUri);
  changedPort.port = "33419";
  const answer = await authorize(
    workspace.app,
    workspace.admin,
    authorizeQuery(client.id, pkce().challenge, {
      redirect_uri: changedPort.href,
    }),
  );
  expect(answer.status).toBe(400);
  expect(answer.headers.get("location")).toBeNull();
});

test("admin registration accepts Read only and client updates require exactly one supported field", async () => {
  const { app, admin } = await setUpWorkspace();
  const created = await send(app, "POST", clientsPath, {
    as: admin,
    body: { ...input, maximumAccess: "read" },
  });
  expect(created.status).toBe(201);
  const client = CreatedAdminOAuthClient.parse(created.body);
  expect(client.maximumAccess).toBe("read");
  expect((await signedIn(app, admin, client.id)).scope).toBe("read");
  for (const body of [
    {},
    { maximumAccess: "write" },
    { disabled: true, maximumAccess: "full" },
    { maximumAccess: "read", extra: true },
    { disabled: true, extra: true },
  ]) {
    const sent = await send(app, "PATCH", `${clientsPath}/${client.id}`, {
      as: admin,
      body,
    });
    expect([sent.status, Problem.parse(sent.body).type]).toEqual([
      400,
      "urn:resolay:problem:validation",
    ]);
  }
});

test("lowering narrows every writable grant, audits distinct people once, and raising keeps those grants read only", async () => {
  const workspace = await setUpWorkspace();
  const { app, admin, pool } = workspace;
  const client = await createClient(workspace);
  expect(client.maximumAccess).toBe("full");
  const second = await person(workspace, "second");
  const firstPair = await signedIn(app, admin, client.id);
  const anotherPair = await signedIn(app, admin, client.id);
  const secondPair = await signedIn(app, second.credentials, client.id);
  await signedIn(app, second.credentials, client.id, { scope: "read" }, "read");
  const { id, name } = client;
  const path = `${clientsPath}/${id}`;
  const seen = AdminOAuthClient.parse(
    (await send(app, "GET", path, { as: admin })).body,
  );
  expect(seen.connections).toEqual({
    grants: 4,
    people: 2,
    writable: { grants: 3, people: 2 },
  });
  for (const maximumAccess of ["read", "read", "full", "full"]) {
    const response = await send(app, "PATCH", path, {
      as: admin,
      body: { maximumAccess },
    });
    expect(response.status).toBe(200);
    expect(AdminOAuthClient.parse(response.body)).toMatchObject({
      maximumAccess,
      connections: { grants: 4, people: 2, writable: { grants: 0, people: 0 } },
    });
  }
  for (const pair of [firstPair, anotherPair, secondPair]) {
    const old = await whoamiOver(app, "/mcp", {
      kind: "token",
      secret: pair.access_token,
    });
    expect(old.status).toBe(401);
    expect(issued(await refresh(app, id, pair.refresh_token)).scope).toBe(
      "read",
    );
  }
  const by = Me.parse(
    (await send(app, "GET", "/api/v1/me", { as: admin })).body,
  ).id;
  const { rows } = await pool.query(
    "SELECT actor_id, detail FROM auth_audit WHERE action = 'oauthClientAccessChange' ORDER BY id",
  );
  expect(rows).toEqual([
    {
      actor_id: by,
      detail: {
        clientId: id,
        name,
        approvalId: null,
        maximumAccess: { from: "full", to: "read" },
        grantsNarrowed: 3,
        people: 2,
      },
    },
    {
      actor_id: by,
      detail: {
        clientId: id,
        name,
        approvalId: null,
        maximumAccess: { from: "read", to: "full" },
        grantsNarrowed: 0,
        people: 0,
      },
    },
  ]);
  const types = await send(app, "GET", "/api/v1/audit-entry-types", {
    as: admin,
  });
  expect(
    AuditEntryTypeDescription.array().parse(
      (types.body as { data: unknown }).data,
    ),
  ).toContainEqual({
    type: "oauthClientAccessChange",
    description:
      "An admin changed the maximum access of an OAuth client or of an approved metadata document.",
  });
});
