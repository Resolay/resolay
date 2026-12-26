import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  ActorId,
  CreatedAdminOAuthClient,
  Handle,
  type McpEndpoint,
  mcpEndpoints,
  OAuthClientApproval,
  OAuthClientDocumentPreview,
  OAuthConsent,
  type OAuthError,
  OAuthRegisteredClient,
  oauthAuthorizationRequestMaxLength,
} from "@resolay/schema";
import { sql } from "drizzle-orm";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { changeApprovalMaximum } from "../src/auth/oauth/approvals.ts";
import { changeAdminClientMaximum } from "../src/auth/oauth/clients.ts";
import { lockClientGrantCreation } from "../src/auth/oauth/grant-access.ts";
import {
  applyRefresh,
  endGrant,
  type IssuedPair,
  issuePair,
  type LockedRefresh,
  lockGrantOfToken,
  lockRefresh,
  spendCode,
} from "../src/auth/oauth/grants.ts";
import { sha256 } from "../src/auth/secrets.ts";
import { endAccessOf } from "../src/auth/sessions.ts";
import { accessTokenPrefix } from "../src/auth/tokens.ts";
import { database, type Transaction } from "../src/db/client.ts";
import { deactivateActor } from "../src/db/deactivation.ts";
import { lockUserAccount } from "../src/db/locks.ts";
import { pruneExpired } from "../src/events/dispatcher.ts";
import { parseEgressAllow } from "../src/events/egress.ts";
import { callerOfBearer } from "../src/http/caller.ts";
import {
  appFor,
  type Credentials,
  send,
  sendForm,
  session,
  type TestApp,
} from "./client.ts";
import { requestDuringChange } from "./during-lock.ts";
import {
  addAgentCreatedBy,
  adminId,
  agentToken,
  basicAuthorization,
  createProject,
  memberPassword,
  oauthRefused,
  requestToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import { trustLoopbackCertificate } from "./loopback-tls.ts";
import { postMcp, toolCall, whoamiOver } from "./mcp-client.ts";
import {
  approvedCode,
  authorize,
  authorizeQuery,
  consentRequest,
  cookieOf,
  decide,
  exchange,
  issued,
  locationOf,
  pkce,
  redirectUri,
  refresh,
  register,
  registered,
  signedIn,
} from "./oauth-flow.ts";
import { startReceiver } from "./receiver.ts";
import { person } from "./task-fixtures.ts";

const issuer = "https://resolay.test";
const frameAncestors = "frame-ancestors 'none'";
const responseParameters = [
  "code",
  "state",
  "iss",
  "error",
  "error_description",
  "error_uri",
];

type Registered = OAuthRegisteredClient;

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const project = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", mia.id);
  await setMember(workspace, "ENG", coder.id);
  const app = appFor(workspace, { oauthClientRegistration: true });
  return { workspace, app, mia, coder, project };
}

function whoami(app: TestApp, endpoint: McpEndpoint, secret: string) {
  return whoamiOver(app, endpoint, { kind: "token", secret });
}

async function rows<Row>(
  workspace: Pick<Workspace, "pool">,
  query: string,
  values: unknown[] = [],
): Promise<Row[]> {
  return (await workspace.pool.query(query, values)).rows as Row[];
}

async function count(workspace: Pick<Workspace, "pool">, table: string) {
  const [row] = await rows<{ count: number }>(
    workspace,
    `SELECT count(*)::int AS count FROM ${table}`,
  );
  return row?.count ?? 0;
}

function refusalPage(response: Response, status = 400) {
  expect(response.status).toBe(status);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("content-type")).toMatch(/^text\/html/);
  expect(response.headers.get("content-security-policy")).toBe(frameAncestors);
}

async function endedByReuse(
  workspace: Workspace,
  app: TestApp,
  personId: string,
  client: Registered,
  pairs: { access_token: string; refresh_token: string }[],
) {
  for (const table of [
    "oauth_grant",
    "oauth_code",
    "oauth_refresh_token",
    "api_token WHERE grant_id IS NOT NULL",
  ]) {
    expect(await count(workspace, table), table).toBe(0);
  }
  for (const pair of pairs) {
    expect((await whoami(app, "/mcp", pair.access_token)).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, pair.refresh_token),
      400,
      "invalid_grant",
    );
  }
  expect(
    await rows(
      workspace,
      "SELECT actor_id, user_id, detail FROM auth_audit WHERE action = 'oauthRevoke'",
    ),
  ).toEqual([
    {
      actor_id: personId,
      user_id: personId,
      detail: {
        clientId: client.client_id,
        scopes: ["read", "write"],
        reason: "refresh-reuse",
      },
    },
  ]);
}

describe("client registration", () => {
  test("with registration on, a public client registers with no secret and a client with a secret gets an rss_ secret once, stored only as its hash", async () => {
    const { workspace, app } = await team();
    const pub = await register(app);
    expect(pub.status).toBe(201);
    expect(pub.body).toEqual({
      client_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      client_name: "Test client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    for (const method of ["client_secret_basic", "client_secret_post"]) {
      const secret = await register(app, {
        token_endpoint_auth_method: method,
        logo_uri: "https://client.example.test/logo.png",
      });
      expect(secret.status).toBe(201);
      expect(secret.body).toEqual({
        client_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        client_secret: expect.stringMatching(/^rss_[0-9A-Za-z]{43}$/),
        client_secret_expires_at: 0,
        client_name: "Test client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
      });
      const { client_secret } = OAuthRegisteredClient.parse(secret.body);
      const stored = await rows<{ text: string }>(
        workspace,
        "SELECT row_to_json(oauth_client)::text AS text FROM oauth_client",
      );
      expect(stored.map((row) => row.text).join()).not.toContain(client_secret);
    }
  });

  test.each([
    "http://client.example.test/callback",
    "https://client.example.test/callback#done",
    "javascript:alert(1)",
    "data:text/html,approved",
    "file:///tmp/callback",
    "myapp:/callback",
  ])(
    "a redirect URI %s is refused with invalid_redirect_uri and no client is stored",
    async (uri) => {
      const { workspace, app } = await team();
      const sent = await register(app, {
        redirect_uris: ["https://client.example.test/callback", uri],
      });
      expect([sent.status, sent.body]).toEqual([
        400,
        {
          error: "invalid_redirect_uri",
          error_description: expect.any(String),
        },
      ]);
      expect(await count(workspace, "oauth_client")).toBe(0);
    },
  );

  test.each([
    ["an https", "https://client.example.test/a\0b"],
    ["a loopback", "http://127.0.0.1:33418/a\0b"],
    ["a private-use", "com.example.client:/a\0b"],
    ["a query", "https://client.example.test/callback?a=\0b"],
  ])(
    "%s redirect URI with a NUL character is refused with invalid_redirect_uri and no client is stored",
    async (_form, uri) => {
      const { workspace, app } = await team();
      const sent = await register(app, { redirect_uris: [redirectUri, uri] });
      expect([sent.status, (sent.body as OAuthError).error]).toEqual([
        400,
        "invalid_redirect_uri",
      ]);
      expect(await count(workspace, "oauth_client")).toBe(0);
    },
  );

  test.each(responseParameters)(
    "a redirect URI whose query already holds %s, which Resolay adds when it sends the browser back, is refused with invalid_redirect_uri and no client is stored",
    async (name) => {
      const { workspace, app } = await team();
      const sent = await register(app, {
        redirect_uris: [
          redirectUri,
          `https://client.example.test/cb?${name}=1`,
        ],
      });
      expect([sent.status, (sent.body as OAuthError).error]).toEqual([
        400,
        "invalid_redirect_uri",
      ]);
      expect(await count(workspace, "oauth_client")).toBe(0);
    },
  );

  test("https, http on a loopback host with any port, and a private-use scheme with a dot are accepted redirect URIs", async () => {
    const { app } = await team();
    const sent = await register(app, {
      redirect_uris: [
        "https://client.example.test/callback",
        "http://127.0.0.1/callback",
        "http://[::1]:61234/callback",
        "http://localhost:8080/callback",
        "com.example.client:/callback",
      ],
    });
    expect(sent.status).toBe(201);
  });

  test("no redirect URI, no client name, or a client name with a NUL character is refused, as is a grant type or authentication method Resolay does not serve", async () => {
    const { app } = await team();
    const answers = [
      await register(app, { redirect_uris: [] }),
      await register(app, { client_name: " " }),
      await register(app, { client_name: "Test\0client" }),
      await register(app, { grant_types: ["client_credentials"] }),
      await register(app, { token_endpoint_auth_method: "private_key_jwt" }),
    ];
    expect(
      answers.map((sent) => [sent.status, (sent.body as OAuthError).error]),
    ).toEqual([
      [400, "invalid_redirect_uri"],
      [400, "invalid_client_metadata"],
      [400, "invalid_client_metadata"],
      [400, "invalid_client_metadata"],
      [400, "invalid_client_metadata"],
    ]);
  });

  test("grant_types authorization_code with refresh_token in either order, or absent, and response_types code, or absent, register a client whose answer names both grants and code", async () => {
    const { app } = await team();
    for (const fields of [
      {},
      { grant_types: ["authorization_code", "refresh_token"] },
      {
        grant_types: ["refresh_token", "authorization_code"],
        response_types: ["code"],
      },
    ]) {
      const sent = await register(app, fields);
      expect(sent.status, JSON.stringify(fields)).toBe(201);
      expect(sent.body).toMatchObject({
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
  });

  test.each([
    { grant_types: ["authorization_code"] },
    { grant_types: ["refresh_token"] },
    { grant_types: ["authorization_code", "authorization_code"] },
    {
      grant_types: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
      ],
    },
    { grant_types: [] },
    { response_types: ["token"] },
    { response_types: ["code", "code"] },
    { response_types: [] },
  ])(
    "a registration with %o is refused with invalid_client_metadata and stores no client",
    async (fields) => {
      const { workspace, app } = await team();
      const sent = await register(app, fields);
      expect([sent.status, (sent.body as OAuthError).error]).toEqual([
        400,
        "invalid_client_metadata",
      ]);
      expect(await count(workspace, "oauth_client")).toBe(0);
    },
  );

  test("with registration off, POST /oauth/register answers 404 and stores no client", async () => {
    const workspace = await setUpWorkspace();
    const sent = await register(workspace.app);
    expect(sent.status).toBe(404);
    expect(await count(workspace, "oauth_client")).toBe(0);
  });
});

describe("the authorization request", () => {
  test("without a session, the browser goes to sign-in with the request as its return path, and no metadata document is fetched and no row is written", async () => {
    const { workspace, app } = await team();
    const document = await startReceiver(trustLoopbackCertificate());
    const { challenge } = pkce();
    const query = authorizeQuery(document.url, challenge);
    const response = await authorize(app, { kind: "anonymous" }, query);
    const signIn = locationOf(response);
    expect(`${signIn.origin}${signIn.pathname}`).toBe(`${issuer}/sign-in`);
    expect(signIn.searchParams.get("redirect")).toBe(
      `/oauth/authorize?${query}`,
    );
    expect(response.headers.get("content-security-policy")).toBe(
      frameAncestors,
    );
    expect(document.received).toEqual([]);
    for (const table of ["oauth_client", "oauth_grant", "oauth_code"]) {
      expect(await count(workspace, table)).toBe(0);
    }
  });

  test.each([
    { case: "a plain challenge", fields: { code_challenge_method: "plain" } },
    { case: "no challenge method", fields: { code_challenge_method: null } },
    { case: "no challenge", fields: { code_challenge: null } },
    { case: "a malformed challenge", fields: { code_challenge: "short" } },
    { case: "no redirect URI", fields: { redirect_uri: null } },
    { case: "an implicit grant", fields: { response_type: "token" } },
    { case: "no client ID", fields: { client_id: null } },
    { case: "a client ID that names no client", fields: { client_id: "x" } },
  ])(
    "$case shows the error page before and after sign-in and never redirects",
    async ({ fields }) => {
      const { app, mia } = await team();
      const client = await registered(app);
      const { challenge } = pkce();
      const query = authorizeQuery(client.client_id, challenge, fields);
      for (const as of [{ kind: "anonymous" } as const, mia.credentials]) {
        refusalPage(await authorize(app, as, query));
      }
    },
  );

  test("an unknown client, or a redirect URI the client did not register, shows the error page with fixed text and never redirects", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { challenge } = pkce();
    for (const fields of [
      { client_id: "0".repeat(32) },
      { redirect_uri: "http://127.0.0.1:33419/elsewhere" },
      { redirect_uri: "http://127.0.0.1:33418/callback/" },
      { redirect_uri: "http://127.0.0.1:33418/callback?next=1" },
      { redirect_uri: "http://localhost:33418/callback" },
      { redirect_uri: "https://127.0.0.1:33418/callback" },
      { redirect_uri: "https://attacker.example.test/callback" },
    ]) {
      const response = await authorize(
        app,
        mia.credentials,
        authorizeQuery(client.client_id, challenge, fields),
      );
      refusalPage(response);
      expect(await response.text()).not.toMatch(
        /attacker|elsewhere|Test client/,
      );
    }
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("an http redirect URI on a loopback host matches with any port, and only the port is free: http://127.0.0.1/cb accepts http://127.0.0.1:53111/cb, whose code is exchanged only with that same URI, and refuses another path or host, while an https URI's port must match", async () => {
    const { workspace, app, mia } = await team();
    const client = OAuthRegisteredClient.parse(
      (
        await register(app, {
          redirect_uris: [
            "http://127.0.0.1/cb",
            "https://app.example.test:8443/cb",
          ],
        })
      ).body,
    );
    const requested = "http://127.0.0.1:53111/cb";
    const first = await approvedCode(app, mia.credentials, client.client_id, {
      redirect_uri: requested,
    });
    expect(`${first.back.origin}${first.back.pathname}`).toBe(requested);
    oauthRefused(
      await exchange(app, client.client_id, first.code, first.verifier, {
        redirect_uri: "http://127.0.0.1:53112/cb",
      }),
      400,
      "invalid_grant",
    );
    const second = await approvedCode(app, mia.credentials, client.client_id, {
      redirect_uri: requested,
    });
    issued(
      await exchange(app, client.client_id, second.code, second.verifier, {
        redirect_uri: requested,
      }),
    );
    const grants = await count(workspace, "oauth_grant");
    const { challenge } = pkce();
    for (const refused of [
      "http://127.0.0.1:53111/other",
      "http://localhost:53111/cb",
      "https://app.example.test:8444/cb",
    ]) {
      refusalPage(
        await authorize(
          app,
          mia.credentials,
          authorizeQuery(client.client_id, challenge, {
            redirect_uri: refused,
          }),
        ),
      );
    }
    expect(await count(workspace, "oauth_grant")).toBe(grants);
  });

  test("once the client and redirect URI check out, a resource that is not an MCP endpoint redirects with invalid_target and an unknown scope with invalid_scope, each with state and iss", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { challenge } = pkce();
    for (const [fields, error] of [
      [{ resource: `${issuer}/api/v1` }, "invalid_target"],
      [{ resource: "https://elsewhere.example.test/mcp" }, "invalid_target"],
      [{ scope: "read admin" }, "invalid_scope"],
      [{ scope: "tasks:write" }, "invalid_scope"],
    ] as const) {
      const back = locationOf(
        await authorize(
          app,
          mia.credentials,
          authorizeQuery(client.client_id, challenge, fields),
        ),
      );
      expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
      expect([...back.searchParams]).toEqual([
        ["error", error],
        ["state", "state-1"],
        ["iss", issuer],
      ]);
    }
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("a request whose path and query exceed 1,280 characters shows the error page before and after sign-in and never redirects, and one of 1,280 characters reaches the consent page and is approved", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { challenge, verifier } = pkce();
    const query = authorizeQuery(client.client_id, challenge, { state: "" });
    const room =
      oauthAuthorizationRequestMaxLength - `/oauth/authorize?${query}`.length;
    const longest = `${query}${"\\".repeat(room)}`;
    for (const as of [{ kind: "anonymous" } as const, mia.credentials]) {
      refusalPage(await authorize(app, as, `${longest}\\`));
    }
    const consent = locationOf(await authorize(app, mia.credentials, longest));
    expect(consent.pathname).toBe("/oauth/consent");
    const back = locationOf(
      await decide(app, mia.credentials, {
        request: consent.searchParams.get("request") ?? "",
        decision: "approve",
        access: "full",
      }),
    );
    expect(back.searchParams.get("state")).toBe(
      new URLSearchParams(longest).get("state"),
    );
    issued(
      await exchange(
        app,
        client.client_id,
        back.searchParams.get("code") ?? "",
        verifier,
      ),
    );
    expect(await count(workspace, "oauth_grant")).toBe(1);
  });

  test("every redirect to the client carries iss: a code after approval, with state only when the client sent one, access_denied on cancel, and an error", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const approved = await approvedCode(app, mia.credentials, client.client_id);
    const { back: withoutState } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
      { state: null },
    );
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    const cancelled = locationOf(
      await decide(app, mia.credentials, { request, decision: "cancel" }),
    );
    const failed = locationOf(
      await authorize(
        app,
        mia.credentials,
        authorizeQuery(client.client_id, pkce().challenge, { scope: "admin" }),
      ),
    );
    expect(
      [approved.back, withoutState, cancelled, failed].map((url) => [
        ...url.searchParams.keys(),
      ]),
    ).toEqual([
      ["code", "state", "iss"],
      ["code", "iss"],
      ["error", "state", "iss"],
      ["error", "state", "iss"],
    ]);
    for (const url of [approved.back, withoutState, cancelled, failed]) {
      expect(url.searchParams.get("iss")).toBe(issuer);
    }
    expect(cancelled.searchParams.get("error")).toBe("access_denied");
  });

  test("the redirect URI's own query stays as the client encoded it, x=a%20b&y=1+2 byte for byte, and code, state, and iss follow it", async () => {
    const { app, mia } = await team();
    const own = "https://client.example.test/cb?x=a%20b&y=1+2";
    const client = await registered(app, "none", { redirect_uris: [own] });
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
      { redirect_uri: own },
    );
    const response = await decide(app, mia.credentials, {
      request,
      decision: "approve",
      access: "full",
    });
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    const [kept, answer] = location.split("&code=");
    expect(kept).toBe(own);
    expect([...new URLSearchParams(`code=${answer}`).entries()]).toEqual([
      ["code", expect.stringMatching(/^[0-9A-Za-z]{43}$/)],
      ["state", "state-1"],
      ["iss", issuer],
    ]);
  });

  test("a redirect URI with an apostrophe in its path gets the answer on that path as written", async () => {
    const { app, mia } = await team();
    const own = "https://client.example.test/o'neil/cb";
    const client = await registered(app, "none", { redirect_uris: [own] });
    const { code, back } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
      { redirect_uri: own },
    );
    expect(back.href).toBe(
      `${own}?${new URLSearchParams({ code, state: "state-1", iss: issuer })}`,
    );
  });

  test("a redirect URI with LOCALHOST in capitals gets the answer on localhost in lowercase, takes no other port, and its code is exchanged with the URI as written", async () => {
    const { app, mia } = await team();
    const own = "http://LOCALHOST:33418/cb";
    const client = await registered(app, "none", { redirect_uris: [own] });
    const { code, verifier, back } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
      { redirect_uri: own },
    );
    expect(back.href).toBe(
      `http://localhost:33418/cb?${new URLSearchParams({ code, state: "state-1", iss: issuer })}`,
    );
    refusalPage(
      await authorize(
        app,
        mia.credentials,
        authorizeQuery(client.client_id, pkce().challenge, {
          redirect_uri: "http://LOCALHOST:53111/cb",
        }),
      ),
    );
    issued(
      await exchange(app, client.client_id, code, verifier, {
        redirect_uri: own,
      }),
    );
  });

  test("the consent page shows on every request, also when the person already granted the client as much on that resource, and whatever prompt says", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    await signedIn(app, mia.credentials, client.client_id);
    for (const prompt of [null, "none", "consent"]) {
      await consentRequest(app, mia.credentials, client.client_id, {
        scope: "read",
        prompt,
      });
    }
    expect(await count(workspace, "oauth_grant")).toBe(1);
  });
});

describe("the consent page and the decision", () => {
  test.each([
    {
      endpoint: "/mcp",
      scope: "read write",
      access: "full",
      tokenScopes: ["read", "tasks:write", "comments:write"],
    },
    {
      endpoint: "/mcp/readonly",
      scope: "read",
      access: "read",
      tokenScopes: ["read"],
    },
  ] as const)(
    "an admin's $endpoint grant issues only $scope scopes after approval and refresh",
    async ({ endpoint, scope, access, tokenScopes }) => {
      const workspace = await setUpWorkspace();
      const { admin } = workspace;
      const app = appFor(workspace, { oauthClientRegistration: true });
      const { client_id: clientId } = await registered(app);
      const fields = { resource: `${issuer}${endpoint}`, scope };
      const first = await signedIn(app, admin, clientId, fields, access);
      const refreshed = issued(
        await refresh(app, clientId, first.refresh_token),
      );
      for (const issued of [first, refreshed]) {
        expect(issued.scope).toBe(scope);
        expect(
          await rows(
            workspace,
            "SELECT scopes FROM api_token WHERE hash = $1",
            [sha256(issued.access_token)],
          ),
        ).toEqual([{ scopes: tokenScopes }]);
        const answer = await postMcp(app, endpoint, {
          kind: "token",
          secret: issued.access_token,
        });
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({
          result: { structuredContent: { role: "admin", scopes: tokenScopes } },
        });
      }
    },
  );

  test("the consent API describes the request to its person: the client, where the approval goes, the account, the resource, and the access asked", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const cases = [
      [{}, { resource: "/mcp", access: "full" }],
      [{ scope: "read" }, { resource: "/mcp", access: "read" }],
      [
        { resource: `${issuer}/mcp/readonly` },
        { resource: "/mcp/readonly", access: "read" },
      ],
    ] as const;
    for (const [fields, asked] of cases) {
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
        fields,
      );
      const sent = await send(
        app,
        "GET",
        `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
        { as: mia.credentials },
      );
      expect(sent.status).toBe(200);
      expect(OAuthConsent.parse(sent.body)).toEqual({
        client: {
          id: client.client_id,
          name: "Test client",
          host: null,
          registeredByAdmin: false,
        },
        redirectHost: "127.0.0.1:33418",
        redirectAppScheme: null,
        loopbackRedirect: true,
        account: { name: "mia", email: "mia@example.test" },
        maximumAccess: "full",
        ...asked,
      });
    }
  });

  test("the consent API names where the approval goes: a loopback host under any scheme is loopback, and a private-use redirect URI names its app scheme, with its authority as the host when it has one", async () => {
    const { app, mia } = await team();
    const cases = [
      ["https://localhost:8443/cb", "localhost:8443", null, true],
      ["http://127.0.0.1/cb", "127.0.0.1", null, true],
      ["http://[::1]/cb", "[::1]", null, true],
      ["https://client.example.test/cb", "client.example.test", null, false],
      [
        "com.example.app://callback.example.test/cb",
        "callback.example.test",
        "com.example.app",
        false,
      ],
      ["com.example.app:/cb", null, "com.example.app", false],
    ] as const;
    const client = await registered(app, "none", {
      redirect_uris: cases.map(([uri]) => uri),
    });
    const described = [];
    for (const [uri] of cases) {
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
        { redirect_uri: uri },
      );
      const sent = await send(
        app,
        "GET",
        `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
        { as: mia.credentials },
      );
      expect(sent.status).toBe(200);
      const consent = OAuthConsent.parse(sent.body);
      described.push([
        uri,
        consent.redirectHost,
        consent.redirectAppScheme,
        consent.loopbackRedirect,
      ]);
    }
    expect(described).toEqual(cases);
  });

  test("another person's sealed request is refused: the consent API answers 404 and the decision shows the error page and grants nothing", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    const sent = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as: workspace.admin },
    );
    expect(sent.status).toBe(404);
    refusalPage(
      await decide(app, workspace.admin, { request, decision: "approve" }),
    );
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("a sealed request made in another sign-in of the same person is refused: the consent API answers 404, Approve and Cancel show the error page, and nothing is granted", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    const otherSignIn = session(
      await send(app, "POST", "/api/v1/auth/login", {
        body: { email: "mia@example.test", password: memberPassword },
      }),
    );
    const consentFor = (as: Credentials) =>
      send(
        app,
        "GET",
        `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
        { as },
      );
    expect((await consentFor(otherSignIn)).status).toBe(404);
    for (const decision of ["approve", "cancel"]) {
      refusalPage(
        await decide(app, otherSignIn, { request, decision, access: "full" }),
      );
    }
    expect(await count(workspace, "oauth_grant")).toBe(0);
    expect((await consentFor(mia.credentials)).status).toBe(200);
  });

  const accountChanges = [
    {
      change: "a deactivation",
      apply: (tx: Transaction, userId: string) =>
        deactivateActor(
          tx,
          {
            id: ActorId.parse(userId),
            kind: "human",
            handle: Handle.parse("mia"),
          },
          { by: null },
        ),
    },
    {
      change: "a password reset that ends the person's sessions",
      apply: (tx: Transaction, userId: string) =>
        endAccessOf(tx, userId, { by: null }),
    },
  ];

  test.each(accountChanges)(
    "$change that commits while Approve waits for the account lock wins: it shows the signed-out page and leaves no grant and no code",
    async ({ apply }) => {
      const { workspace, app, mia } = await team();
      const client = await registered(app);
      const { request } = await consentRequest(
        app,
        mia.credentials,
        client.client_id,
      );
      const response = await requestDuringChange(workspace, {
        lock: (tx) => lockUserAccount(tx, mia.id, "change"),
        request: async () =>
          decide(app, mia.credentials, {
            request,
            decision: "approve",
            access: "full",
          }),
        beforeCommit: (tx) => apply(tx, mia.id),
      });
      refusalPage(response, 401);
      expect(await count(workspace, "oauth_grant")).toBe(0);
      expect(await count(workspace, "oauth_code")).toBe(0);
    },
  );

  test("POST /oauth/authorize with a foreign or missing Origin answers 403 with the error page and grants nothing", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    for (const origin of ["https://attacker.example.test", null]) {
      refusalPage(
        await decide(
          app,
          mia.credentials,
          { request, decision: "approve", access: "full" },
          origin,
        ),
        403,
      );
    }
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("a decision without a session answers 401, and a sealed request older than 10 minutes is refused by the consent API and the decision", async () => {
    const workspace = await setUpWorkspace();
    const mia = await person(workspace, "mia");
    let now = new Date();
    const app = appFor(workspace, {
      oauthClientRegistration: true,
      now: () => now,
    });
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    refusalPage(
      await decide(
        app,
        { kind: "anonymous" },
        { request, decision: "approve" },
      ),
      401,
    );
    now = new Date(now.getTime() + 10 * 60 * 1000 + 1);
    const sent = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as: mia.credentials },
    );
    expect(sent.status).toBe(404);
    refusalPage(
      await decide(app, mia.credentials, { request, decision: "approve" }),
    );
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("full access is refused when the request asked only read, and an approval records oauthAuthorize with the client ID and the scopes granted", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const readOnly = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
      { scope: "read" },
    );
    refusalPage(
      await decide(app, mia.credentials, {
        request: readOnly.request,
        decision: "approve",
        access: "full",
      }),
    );
    await approvedCode(app, mia.credentials, client.client_id, {}, "read");
    await approvedCode(app, mia.credentials, client.client_id, {}, "full");
    expect(
      await rows(
        workspace,
        "SELECT actor_id, user_id, outcome, detail FROM auth_audit WHERE action = 'oauthAuthorize' ORDER BY at, id",
      ),
    ).toEqual([
      {
        actor_id: mia.id,
        user_id: mia.id,
        outcome: "success",
        detail: { clientId: client.client_id, scopes: ["read"] },
      },
      {
        actor_id: mia.id,
        user_id: mia.id,
        outcome: "success",
        detail: { clientId: client.client_id, scopes: ["read", "write"] },
      },
    ]);
  });
});

describe("an authorization end to end", () => {
  test("a test client registers, the person signs in and approves on the consent page, and the test client exchanges the code with PKCE and calls whoami over /mcp as the person", async () => {
    const { app, mia } = await team();
    const appFetch = async (url: string | URL, init?: RequestInit) =>
      app.request(url.toString(), init);
    let information: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier = "";
    let authorizationUrl: URL | undefined;
    const provider = {
      redirectUrl: redirectUri,
      clientMetadata: {
        client_name: "Test client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      state: () => "state-1",
      clientInformation: () => information,
      saveClientInformation: (saved: OAuthClientInformationMixed) => {
        information = saved;
      },
      tokens: () => tokens,
      saveTokens: (saved: OAuthTokens) => {
        tokens = saved;
      },
      redirectToAuthorization: (url: URL) => {
        authorizationUrl = url;
      },
      saveCodeVerifier: (saved: string) => {
        verifier = saved;
      },
      codeVerifier: () => verifier,
    };
    const mcpUrl = new URL("/mcp", issuer);
    const first = new StreamableHTTPClientTransport(mcpUrl, {
      authProvider: provider,
      fetch: appFetch,
    });
    await expect(
      new Client({ name: "test client", version: "0.0.0" }).connect(first),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(information?.client_id).toMatch(/^[0-9a-f]{32}$/);
    const asked = authorizationUrl ?? new URL(issuer);
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({
      response_type: "code",
      code_challenge_method: "S256",
      resource: `${issuer}/mcp`,
      scope: "read write",
    });

    const consent = locationOf(
      await app.request(`${asked.pathname}${asked.search}`, {
        headers: cookieOf(mia.credentials),
      }),
    );
    const request = consent.searchParams.get("request") ?? "";
    const shown = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as: mia.credentials },
    );
    expect(OAuthConsent.parse(shown.body)).toMatchObject({
      client: { name: "Test client" },
      access: "full",
    });
    const back = locationOf(
      await decide(app, mia.credentials, {
        request,
        decision: "approve",
        access: "full",
      }),
    );
    expect(back.searchParams.get("state")).toBe("state-1");
    expect(back.searchParams.get("iss")).toBe(issuer);
    await first.finishAuth(back.searchParams.get("code") ?? "");
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 86400,
      scope: "read write",
    });
    expect(tokens?.access_token.startsWith(accessTokenPrefix)).toBe(true);
    expect(tokens?.refresh_token).toMatch(/^rsr_[0-9A-Za-z]{43}$/);

    const mcp = new Client({ name: "test client", version: "0.0.0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(mcpUrl, {
        authProvider: provider,
        fetch: appFetch,
      }),
    );
    onTestFinished(() => mcp.close());
    const me = await mcp.callTool({ name: "whoami", arguments: {} });
    expect(me.structuredContent).toMatchObject({ id: mia.id });
  });

  test("a client ID metadata document client signs in: its document, served over TLS, is fetched once after sign-in and kept for its max-age, and the consent API names its host", async () => {
    const { workspace, app, mia } = await team();
    const document = await startReceiver(trustLoopbackCertificate());
    const metadata = {
      client_id: document.url,
      client_name: "Test client",
      redirect_uris: [redirectUri],
    };
    document.respondWith([
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "max-age=3600",
        },
        body: JSON.stringify(metadata),
      },
    ]);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      document.url,
    );
    const shown = await send(
      app,
      "GET",
      `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
      { as: mia.credentials },
    );
    expect(OAuthConsent.parse(shown.body).client).toEqual({
      id: document.url,
      name: "Test client",
      host: new URL(document.url).host,
      registeredByAdmin: false,
    });
    const tokens = await signedIn(app, mia.credentials, document.url);
    expect(await whoami(app, "/mcp", tokens.access_token)).toMatchObject({
      status: 200,
      id: mia.id,
    });
    expect(document.received).toHaveLength(1);
    expect(
      await rows(
        workspace,
        "SELECT auth_method, metadata_expires_at > now() + interval '59 minutes' AS kept FROM oauth_client",
      ),
    ).toEqual([{ auth_method: "none", kept: true }]);
  });

  test.each([
    {
      case: "a document whose client_id differs from its URL",
      document: (url: string) => ({
        client_id: `${url}/other`,
        client_name: "Test client",
        redirect_uris: [redirectUri],
      }),
      egress: undefined,
    },
    {
      case: "a document without the request's redirect URI",
      document: (url: string) => ({
        client_id: url,
        client_name: "Test client",
        redirect_uris: ["http://127.0.0.1:1/elsewhere"],
      }),
      egress: undefined,
    },
    {
      case: "a document with a NUL in client_name",
      document: (url: string) => ({
        client_id: url,
        client_name: "Test\0client",
        redirect_uris: [redirectUri],
      }),
      egress: undefined,
    },
    {
      case: "a document with a NUL in redirect_uris",
      document: (url: string) => ({
        client_id: url,
        client_name: "Test client",
        redirect_uris: [redirectUri, "https://client.example.test/a\0b"],
      }),
      egress: undefined,
    },
    {
      case: "a document on a private address, refused by the outbound rule",
      document: (url: string) => ({
        client_id: url,
        client_name: "Test client",
        redirect_uris: [redirectUri],
      }),
      egress: "",
    },
  ])(
    "$case shows the error page and grants nothing",
    async ({ document: body, egress }) => {
      const { workspace, mia } = await team();
      const app = appFor(workspace, {
        egressAllow: parseEgressAllow(egress ?? "127.0.0.1"),
      });
      const document = await startReceiver(trustLoopbackCertificate());
      document.respondWith([
        {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body(document.url)),
        },
      ]);
      const { challenge } = pkce();
      refusalPage(
        await authorize(
          app,
          mia.credentials,
          authorizeQuery(document.url, challenge),
        ),
      );
      expect(await count(workspace, "oauth_grant")).toBe(0);
      expect(document.received).toHaveLength(egress === "" ? 0 : 1);
    },
  );

  test.each(responseParameters)(
    "a metadata document that lists a redirect URI whose query already holds %s, which Resolay adds when it sends the browser back, shows the error page and grants nothing",
    async (name) => {
      const { workspace, app, mia } = await team();
      const document = await startReceiver(trustLoopbackCertificate());
      document.respondWith([
        {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_id: document.url,
            client_name: "Test client",
            redirect_uris: [
              redirectUri,
              `https://client.example.test/cb?${name}=1`,
            ],
          }),
        },
      ]);
      const { challenge } = pkce();
      refusalPage(
        await authorize(
          app,
          mia.credentials,
          authorizeQuery(document.url, challenge),
        ),
      );
      expect(await count(workspace, "oauth_grant")).toBe(0);
      expect(document.received).toHaveLength(1);
    },
  );

  test("Approve and Cancel fetch a metadata document again once it expired, and when its new version drops the redirect URI both show the error page, never redirect, and grant nothing", async () => {
    const { workspace, app, mia } = await team();
    const document = await startReceiver(trustLoopbackCertificate());
    const version = (redirectUris: string[]) => ({
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "max-age=3600",
      },
      body: JSON.stringify({
        client_id: document.url,
        client_name: "Test client",
        redirect_uris: redirectUris,
      }),
    });
    const elsewhere = "http://127.0.0.1:33418/elsewhere";
    document.respondWith([
      version([redirectUri]),
      version([elsewhere]),
      version([elsewhere]),
    ]);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      document.url,
    );
    for (const decision of ["cancel", "approve"]) {
      await workspace.pool.query(
        "UPDATE oauth_client SET metadata_expires_at = now() - interval '1 second'",
      );
      refusalPage(
        await decide(app, mia.credentials, {
          request,
          decision,
          access: "full",
        }),
      );
    }
    expect(document.received).toHaveLength(3);
    expect(await count(workspace, "oauth_grant")).toBe(0);
    expect(await count(workspace, "oauth_code")).toBe(0);
  });

  test("Approve and Cancel show the error page and never redirect once the registered client is gone", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { request } = await consentRequest(
      app,
      mia.credentials,
      client.client_id,
    );
    await workspace.pool.query("DELETE FROM oauth_client WHERE id = $1", [
      client.client_id,
    ]);
    for (const decision of ["approve", "cancel"]) {
      refusalPage(
        await decide(app, mia.credentials, {
          request,
          decision,
          access: "full",
        }),
      );
    }
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test.each([
    { cacheControl: "max-age=3600", age: "3500", seconds: 100 },
    { cacheControl: "max-age=3600", age: "3600", seconds: 0 },
    { cacheControl: "max-age=3600", age: "4000", seconds: 0 },
    { cacheControl: "max-age=3600", age: null, seconds: 3600 },
    { cacheControl: "max-age=3600", age: "soon", seconds: 0 },
    { cacheControl: "max-age=172800", age: "100", seconds: 86400 },
  ])(
    "a metadata document answered with Cache-Control $cacheControl and Age $age is kept for $seconds seconds: its max-age less its Age, at most 24 hours",
    async ({ cacheControl, age, seconds }) => {
      const { workspace, app, mia } = await team();
      const document = await startReceiver(trustLoopbackCertificate());
      document.respondWith([
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cache-control": cacheControl,
            ...(age === null ? {} : { age }),
          },
          body: JSON.stringify({
            client_id: document.url,
            client_name: "Test client",
            redirect_uris: [redirectUri],
          }),
        },
      ]);
      await consentRequest(app, mia.credentials, document.url);
      expect(
        await rows(
          workspace,
          "SELECT extract(epoch FROM metadata_expires_at - created_at)::int AS seconds FROM oauth_client",
        ),
      ).toEqual([{ seconds }]);
    },
  );
});

describe("the code grant", () => {
  test("a wrong code_verifier, a spent code, an expired code, a wrong redirect URI, and another client's code each get invalid_grant and no token", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const other = await registered(app);
    const code = () => approvedCode(app, mia.credentials, client.client_id);

    const wrongVerifier = await code();
    oauthRefused(
      await exchange(
        app,
        client.client_id,
        wrongVerifier.code,
        pkce().verifier,
      ),
      400,
      "invalid_grant",
    );
    oauthRefused(
      await exchange(
        app,
        client.client_id,
        wrongVerifier.code,
        wrongVerifier.verifier,
      ),
      400,
      "invalid_grant",
    );

    const spent = await code();
    issued(await exchange(app, client.client_id, spent.code, spent.verifier));
    oauthRefused(
      await exchange(app, client.client_id, spent.code, spent.verifier),
      400,
      "invalid_grant",
    );

    const expired = await code();
    await workspace.pool.query(
      "UPDATE oauth_code SET expires_at = now() - interval '1 second'",
    );
    oauthRefused(
      await exchange(app, client.client_id, expired.code, expired.verifier),
      400,
      "invalid_grant",
    );

    const elsewhere = await code();
    oauthRefused(
      await exchange(
        app,
        client.client_id,
        elsewhere.code,
        elsewhere.verifier,
        {
          redirect_uri: "http://127.0.0.1:33418/other",
        },
      ),
      400,
      "invalid_grant",
    );

    const stolen = await code();
    oauthRefused(
      await exchange(app, other.client_id, stolen.code, stolen.verifier),
      400,
      "invalid_grant",
    );
    expect(await count(workspace, "api_token WHERE grant_id IS NOT NULL")).toBe(
      1,
    );
  });

  test("a resource on the token request that is not the grant's gets invalid_target, on the code grant and on a refresh, and the grant's own resource is accepted", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const first = await approvedCode(app, mia.credentials, client.client_id);
    oauthRefused(
      await exchange(app, client.client_id, first.code, first.verifier, {
        resource: `${issuer}/mcp/readonly`,
      }),
      400,
      "invalid_target",
    );
    const second = await approvedCode(app, mia.credentials, client.client_id);
    const tokens = issued(
      await exchange(app, client.client_id, second.code, second.verifier, {
        resource: `${issuer}/mcp`,
      }),
    );
    oauthRefused(
      await refresh(app, client.client_id, tokens.refresh_token, {
        resource: `${issuer}/mcp/readonly`,
      }),
      400,
      "invalid_target",
    );
    issued(
      await refresh(app, client.client_id, tokens.refresh_token, {
        resource: `${issuer}/mcp`,
      }),
    );
  });

  test("a client registered with client_secret_basic authenticates only with HTTP Basic and its secret, one with client_secret_post only with the form fields, and a public client that sends a secret gets invalid_client", async () => {
    const { app, mia } = await team();
    const basic = await registered(app, "client_secret_basic");
    const post = await registered(app, "client_secret_post");
    const pub = await registered(app);
    const exchangeAs = async (
      client: Registered,
      how: "basic" | "post" | "id" | "wrong",
    ) => {
      const { code, verifier } = await approvedCode(
        app,
        mia.credentials,
        client.client_id,
      );
      const fields = {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      };
      const secret = client.client_secret ?? "rss_none";
      switch (how) {
        case "basic":
          return sendForm(app, "/oauth/token", fields, {
            authorization: basicAuthorization({
              clientId: client.client_id,
              clientSecret: secret,
            }),
          });
        case "post":
          return sendForm(app, "/oauth/token", {
            ...fields,
            client_id: client.client_id,
            client_secret: secret,
          });
        case "id":
          return sendForm(app, "/oauth/token", {
            ...fields,
            client_id: client.client_id,
          });
        case "wrong":
          return sendForm(app, "/oauth/token", fields, {
            authorization: basicAuthorization({
              clientId: client.client_id,
              clientSecret: `${secret}x`,
            }),
          });
      }
    };
    issued(await exchangeAs(basic, "basic"));
    issued(await exchangeAs(post, "post"));
    issued(await exchangeAs(pub, "id"));
    for (const [client, how] of [
      [basic, "post"],
      [basic, "id"],
      [basic, "wrong"],
      [post, "basic"],
      [post, "id"],
      [pub, "post"],
      [pub, "basic"],
    ] as const) {
      const sent = await exchangeAs(client, how);
      oauthRefused(sent, 401, "invalid_client");
    }
  });
});

describe("HTTP Basic with the client_id in the form", () => {
  test("a confidential client that repeats its client_id exchanges a code, refreshes, and revokes, and another client_id or a client_secret in the form gets invalid_request", async () => {
    const { app, mia } = await team();
    const client = await registered(app, "client_secret_basic");
    const other = await registered(app, "client_secret_basic");
    const client_secret = client.client_secret ?? "";
    const post = (path: string, fields: Record<string, string>) =>
      sendForm(app, path, fields, {
        authorization: basicAuthorization({
          clientId: client.client_id,
          clientSecret: client_secret,
        }),
      });
    const accepted = async (path: string, fields: Record<string, string>) => {
      for (const beside of [
        { client_id: other.client_id },
        { client_secret },
      ]) {
        oauthRefused(
          await post(path, { ...fields, ...beside }),
          400,
          "invalid_request",
        );
      }
      return post(path, fields);
    };
    const { code, verifier } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
    );
    const resource = `${issuer}/mcp`;
    const first = issued(
      await accepted("/oauth/token", {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource,
      }),
    );
    const second = issued(
      await accepted("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: client.client_id,
        resource,
      }),
    );
    const revoked = await accepted("/oauth/revoke", {
      token: second.refresh_token,
      client_id: client.client_id,
    });
    expect(revoked.status).toBe(200);
    oauthRefused(
      await post("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: second.refresh_token,
        client_id: client.client_id,
        resource,
      }),
      400,
      "invalid_grant",
    );
  });
});

describe("the refresh chain", () => {
  test("a refresh returns a new pair valid for 25 days, and the earlier access token keeps working until it expires", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const second = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    expect(second).toMatchObject({
      token_type: "Bearer",
      expires_in: 86400,
      scope: "read write",
    });
    expect(second.refresh_token).not.toBe(first.refresh_token);
    for (const token of [first.access_token, second.access_token]) {
      expect(await whoami(app, "/mcp", token)).toMatchObject({
        status: 200,
        id: mia.id,
      });
    }
    expect(
      await rows(
        workspace,
        "SELECT expires_at BETWEEN now() + interval '25 days' - interval '1 minute' AND now() + interval '25 days' AS lasts FROM oauth_refresh_token WHERE used_at IS NULL",
      ),
    ).toEqual([{ lasts: true }]);
  });

  test("the used refresh token works again within 30 minutes while its successor is unused, and the repeat replaces the successor pair", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const lost = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET used_at = used_at - interval '29 minutes' WHERE used_at IS NOT NULL",
    );
    const retried = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    oauthRefused(
      await refresh(app, client.client_id, lost.refresh_token),
      400,
      "invalid_grant",
    );
    expect((await whoami(app, "/mcp", lost.access_token)).status).toBe(401);
    expect((await whoami(app, "/mcp", retried.access_token)).status).toBe(200);
    issued(await refresh(app, client.client_id, retried.refresh_token));
  });

  test("the used refresh token presented by its client more than 30 minutes after its first use ends the grant: invalid_grant, every pair of the grant stops working, and oauthRevoke records refresh-reuse", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const next = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET used_at = used_at - interval '31 minutes' WHERE used_at IS NOT NULL",
    );
    oauthRefused(
      await refresh(app, client.client_id, first.refresh_token),
      400,
      "invalid_grant",
    );
    await endedByReuse(workspace, app, mia.id, client, [first, next]);
  });

  test("the used refresh token presented by its client once its successor has been used ends the grant: invalid_grant, the newest pair stops working, and oauthRevoke records refresh-reuse", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const second = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    const third = issued(
      await refresh(app, client.client_id, second.refresh_token),
    );
    oauthRefused(
      await refresh(app, client.client_id, first.refresh_token),
      400,
      "invalid_grant",
    );
    await endedByReuse(workspace, app, mia.id, client, [first, second, third]);
  });

  test("a used refresh token presented by another client, or by its own once past its 25 days, gets invalid_grant and changes nothing", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const other = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const second = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    const third = issued(
      await refresh(app, client.client_id, second.refresh_token),
    );
    oauthRefused(
      await refresh(app, other.client_id, first.refresh_token),
      400,
      "invalid_grant",
    );
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET expires_at = now() - interval '1 second' WHERE used_at IS NOT NULL",
    );
    oauthRefused(
      await refresh(app, client.client_id, first.refresh_token),
      400,
      "invalid_grant",
    );
    expect((await whoami(app, "/mcp", third.access_token)).status).toBe(200);
    issued(await refresh(app, client.client_id, third.refresh_token));
    expect(
      await count(workspace, "auth_audit WHERE action = 'oauthRevoke'"),
    ).toBe(0);
  });

  test("a refresh token unused for 25 days is refused", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET expires_at = expires_at - interval '25 days'",
    );
    oauthRefused(
      await refresh(app, client.client_id, first.refresh_token),
      400,
      "invalid_grant",
    );
  });

  test("a refresh token is refused to another client and to an unknown one, and nothing changes", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const other = await registered(app);
    const full = await signedIn(app, mia.credentials, client.client_id);
    oauthRefused(
      await refresh(app, other.client_id, full.refresh_token),
      400,
      "invalid_grant",
    );
    oauthRefused(
      await refresh(app, client.client_id, "rsr_unknown"),
      400,
      "invalid_grant",
    );
    expect(
      issued(await refresh(app, client.client_id, full.refresh_token)).scope,
    ).toBe("read write");
  });

  test("scope on a refresh narrows the grant itself: later refreshes of the chain, a repeat within 30 minutes included, stay read without scope and get invalid_scope for read write", async () => {
    const { workspace, app, mia, project } = await team();
    const client = await registered(app);
    const full = await signedIn(app, mia.credentials, client.client_id);
    const narrowed = issued(
      await refresh(app, client.client_id, full.refresh_token, {
        scope: "read",
      }),
    );
    expect(narrowed.scope).toBe("read");
    oauthRefused(
      await refresh(app, client.client_id, full.refresh_token, {
        scope: "read write",
      }),
      400,
      "invalid_scope",
    );
    const repeated = issued(
      await refresh(app, client.client_id, full.refresh_token),
    );
    expect(repeated.scope).toBe("read");
    oauthRefused(
      await refresh(app, client.client_id, repeated.refresh_token, {
        scope: "read write",
      }),
      400,
      "invalid_scope",
    );
    const next = issued(
      await refresh(app, client.client_id, repeated.refresh_token),
    );
    expect(next.scope).toBe("read");
    expect(await rows(workspace, "SELECT scopes FROM oauth_grant")).toEqual([
      { scopes: ["read"] },
    ]);
    const write = await postMcp(
      app,
      "/mcp",
      { kind: "token", secret: next.access_token },
      toolCall("save_task", { projectId: project.id, title: "Parse" }),
    );
    expect(write.status).toBe(403);
    expect(write.headers.get("www-authenticate")).toMatch(
      /^Bearer error="insufficient_scope"/,
    );
  });

  test("a read-only grant's token reads over /mcp, and a write tool there gets 403 insufficient_scope", async () => {
    const { app, mia, project } = await team();
    const client = await registered(app);
    const tokens = await signedIn(
      app,
      mia.credentials,
      client.client_id,
      { scope: "read" },
      "read",
    );
    expect(tokens.scope).toBe("read");
    expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(200);
    const write = await app.request("/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_task",
          arguments: { projectId: project.id, title: "Parse" },
        },
      }),
    });
    expect(write.status).toBe(403);
    expect(write.headers.get("www-authenticate")).toMatch(
      /^Bearer error="insufficient_scope"/,
    );
  });

  test("a token is refused on /api/v1 and on the other MCP endpoint", async () => {
    const { app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(
      app,
      mia.credentials,
      client.client_id,
      { resource: `${issuer}/mcp/readonly` },
      "read",
    );
    expect(tokens.scope).toBe("read");
    expect(
      await whoami(app, "/mcp/readonly", tokens.access_token),
    ).toMatchObject({
      status: 200,
      id: mia.id,
    });
    expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(401);
    const direct = await send(app, "GET", "/api/v1/me", {
      as: { kind: "token", secret: tokens.access_token },
    });
    expect(direct.status).toBe(401);
  });
});

describe("revocation and deactivation", () => {
  test.each(["access_token", "refresh_token"] as const)(
    "revoking the %s ends the grant: both tokens stop working and oauthRevoke records the client ID and the scopes",
    async (which) => {
      const { workspace, app, mia } = await team();
      const client = await registered(app);
      const tokens = await signedIn(app, mia.credentials, client.client_id);
      const revoked = await sendForm(app, "/oauth/revoke", {
        token: tokens[which],
        client_id: client.client_id,
      });
      expect(revoked.status).toBe(200);
      expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(401);
      oauthRefused(
        await refresh(app, client.client_id, tokens.refresh_token),
        400,
        "invalid_grant",
      );
      expect(await count(workspace, "oauth_grant")).toBe(0);
      expect(
        await rows(
          workspace,
          "SELECT actor_id, user_id, detail FROM auth_audit WHERE action = 'oauthRevoke'",
        ),
      ).toEqual([
        {
          actor_id: mia.id,
          user_id: mia.id,
          detail: { clientId: client.client_id, scopes: ["read", "write"] },
        },
      ]);
    },
  );

  test("revoking an expired access token of a grant whose refresh token is live ends the grant: the refresh token stops working", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    await workspace.pool.query(
      "UPDATE api_token SET expires_at = now() - interval '1 second' WHERE grant_id IS NOT NULL",
    );
    expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(401);
    const revoked = await sendForm(app, "/oauth/revoke", {
      token: tokens.access_token,
      client_id: client.client_id,
    });
    expect(revoked.status).toBe(200);
    oauthRefused(
      await refresh(app, client.client_id, tokens.refresh_token),
      400,
      "invalid_grant",
    );
    expect(await count(workspace, "oauth_grant")).toBe(0);
    expect(
      await count(workspace, "auth_audit WHERE action = 'oauthRevoke'"),
    ).toBe(1);
  });

  test("revoking a used refresh token ends its grant: the pair that replaced it stops working", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const first = await signedIn(app, mia.credentials, client.client_id);
    const next = issued(
      await refresh(app, client.client_id, first.refresh_token),
    );
    const revoked = await sendForm(app, "/oauth/revoke", {
      token: first.refresh_token,
      client_id: client.client_id,
    });
    expect(revoked.status).toBe(200);
    expect((await whoami(app, "/mcp", next.access_token)).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, next.refresh_token),
      400,
      "invalid_grant",
    );
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });

  test("revoking another client's token or an unknown token answers 200 and changes nothing", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const other = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    for (const token of [tokens.access_token, tokens.refresh_token, "x"]) {
      const sent = await sendForm(app, "/oauth/revoke", {
        token,
        client_id: other.client_id,
      });
      expect(sent.status).toBe(200);
    }
    expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(200);
    issued(await refresh(app, client.client_id, tokens.refresh_token));
    expect(
      await count(workspace, "auth_audit WHERE action = 'oauthRevoke'"),
    ).toBe(0);
  });

  test("a deactivated person's code and refresh token get invalid_grant, and deactivating a person ends their grants", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const pending = await approvedCode(app, mia.credentials, client.client_id);
    await workspace.pool.query(
      "UPDATE actor SET deactivated_at = now() WHERE id = $1",
      [mia.id],
    );
    oauthRefused(
      await exchange(app, client.client_id, pending.code, pending.verifier),
      400,
      "invalid_grant",
    );
    oauthRefused(
      await refresh(app, client.client_id, tokens.refresh_token),
      400,
      "invalid_grant",
    );
    await workspace.pool.query(
      "UPDATE actor SET deactivated_at = NULL WHERE id = $1",
      [mia.id],
    );
    const deactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${mia.id}`,
      { as: workspace.admin, body: { deactivated: true } },
    );
    expect(deactivated.status).toBe(200);
    expect(await count(workspace, "oauth_grant")).toBe(0);
    expect((await whoami(app, "/mcp", tokens.access_token)).status).toBe(401);
  });
});

describe("requests that overlap on one grant", () => {
  const from = { ip: null, userAgent: null };

  async function noTokenOfAGrant(workspace: Workspace) {
    for (const table of [
      "oauth_grant",
      "oauth_code",
      "oauth_refresh_token",
      "api_token WHERE grant_id IS NOT NULL",
    ]) {
      expect(await count(workspace, table), table).toBe(0);
    }
  }

  test("a refresh without scope that waits while a narrowing refresh of the same token holds the grant answers read once the narrowing commits: it replaces the narrowed pair, and its token cannot write", async () => {
    const { workspace, app, mia, project } = await team();
    const client = await registered(app);
    const full = await signedIn(app, mia.credentials, client.client_id);
    let narrowed: IssuedPair | undefined;
    const retried = await requestDuringChange(workspace, {
      lock: async (tx) => {
        const locked = await lockRefresh(tx, full.refresh_token);
        if (!locked) throw new Error("The refresh token is gone");
        narrowed = await applyRefresh(tx, locked, { kind: "rotate" }, "read");
      },
      request: () => refresh(app, client.client_id, full.refresh_token),
    });
    if (!narrowed) throw new Error("The narrowing refresh issued no pair");
    const retry = issued(retried);
    expect(retry.scope).toBe("read");
    expect(await rows(workspace, "SELECT scopes FROM oauth_grant")).toEqual([
      { scopes: ["read"] },
    ]);
    expect((await whoami(app, "/mcp", narrowed.accessToken)).status).toBe(401);
    const write = await postMcp(
      app,
      "/mcp",
      { kind: "token", secret: retry.access_token },
      toolCall("save_task", { projectId: project.id, title: "Parse" }),
    );
    expect(write.status).toBe(403);
  });

  test("a revoke that holds the grant when a refresh of its token arrives wins: the refresh answers invalid_grant and no token of the grant remains", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    const refreshed = await requestDuringChange(workspace, {
      lock: async (tx) => {
        const grant = await lockGrantOfToken(tx, tokens.refresh_token);
        if (!grant) throw new Error("The grant is gone");
        await endGrant(tx, grant, { by: null, from });
      },
      request: () => refresh(app, client.client_id, tokens.refresh_token),
    });
    oauthRefused(refreshed, 400, "invalid_grant");
    await noTokenOfAGrant(workspace);
  });

  test("a refresh that holds the grant when a revoke of its token arrives commits its pair, then the revoke answers 200 and ends the grant with that pair", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const tokens = await signedIn(app, mia.credentials, client.client_id);
    let locked: LockedRefresh | null = null;
    let pair: IssuedPair | undefined;
    const revoked = await requestDuringChange(workspace, {
      lock: async (tx) => {
        locked = await lockRefresh(tx, tokens.refresh_token);
      },
      request: () =>
        sendForm(app, "/oauth/revoke", {
          token: tokens.access_token,
          client_id: client.client_id,
        }),
      beforeCommit: async (tx) => {
        if (!locked) throw new Error("The refresh token is gone");
        pair = await applyRefresh(tx, locked, { kind: "rotate" }, "full");
      },
    });
    if (!pair) throw new Error("The refresh issued no pair");
    expect(revoked.status).toBe(200);
    expect((await whoami(app, "/mcp", pair.accessToken)).status).toBe(401);
    oauthRefused(
      await refresh(app, client.client_id, pair.refreshToken),
      400,
      "invalid_grant",
    );
    await noTokenOfAGrant(workspace);
    expect(
      await count(workspace, "auth_audit WHERE action = 'oauthRevoke'"),
    ).toBe(1);
  });

  test("a code exchange that holds the grant when the person is deactivated commits its pair, then the deactivation answers 200 and ends the grant with that pair", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { code } = await approvedCode(app, mia.credentials, client.client_id);
    let spent: Awaited<ReturnType<typeof spendCode>> = null;
    const deactivated = await requestDuringChange(workspace, {
      lock: async (tx) => {
        spent = await spendCode(tx, code);
      },
      request: () =>
        send(workspace.app, "PATCH", `/api/v1/users/${mia.id}`, {
          as: workspace.admin,
          body: { deactivated: true },
        }),
      beforeCommit: async (tx) => {
        if (!spent) throw new Error("The code is gone");
        await issuePair(tx, spent.grant, spent.grant.access);
      },
    });
    expect(deactivated.status).toBe(200);
    await noTokenOfAGrant(workspace);
  });

  test("a code exchange that arrives while a password reset ends the person's grants answers invalid_grant and leaves no grant", async () => {
    const { workspace, app, mia } = await team();
    const client = await registered(app);
    const { code, verifier } = await approvedCode(
      app,
      mia.credentials,
      client.client_id,
    );
    const exchanged = await requestDuringChange(workspace, {
      lock: (tx) => endAccessOf(tx, mia.id, { by: null }),
      request: () => exchange(app, client.client_id, code, verifier),
    });
    oauthRefused(exchanged, 400, "invalid_grant");
    await noTokenOfAGrant(workspace);
  });
});

describe("beside MCP clients", () => {
  test("an agent's client credentials are unchanged: the same token answer without a refresh token, the same refusal of other grants, and the same revoke", async () => {
    const { workspace, app, coder } = await team();
    const sent = await requestToken({ app }, coder, {
      grant_type: "client_credentials",
      scope: "read tasks:write",
    });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({
      access_token: expect.stringMatching(/^rso_[0-9A-Za-z]{43}$/),
      token_type: "Bearer",
      expires_in: 30 * 24 * 60 * 60,
      scope: "read tasks:write",
    });
    for (const grant_type of ["authorization_code", "refresh_token"]) {
      const refused = await requestToken({ app }, coder, {
        grant_type,
        scope: "read",
      });
      expect([refused.status, refused.body]).toEqual([
        400,
        {
          error: "unsupported_grant_type",
          error_description: "The only grant is client_credentials.",
        },
      ]);
    }
    const token = await agentToken(workspace, coder);
    const revoked = await sendForm(
      app,
      "/oauth/revoke",
      { token: token.secret },
      { authorization: basicAuthorization(coder) },
    );
    expect(revoked.status).toBe(200);
    expect((await send(app, "GET", "/api/v1/me", { as: token })).status).toBe(
      401,
    );
  });

  test("every /oauth/ answer carries Content-Security-Policy frame-ancestors 'none'", async () => {
    const { app } = await team();
    const answers = [
      (await app.request("/oauth/authorize")).headers,
      (await app.request("/oauth/authorize", { method: "POST" })).headers,
      (await register(app)).headers,
      (await sendForm(app, "/oauth/token", { grant_type: "password" })).headers,
      (await sendForm(app, "/oauth/revoke", { token: "x" })).headers,
    ];
    for (const headers of answers) {
      expect(headers.get("content-security-policy")).toBe(frameAncestors);
    }
  });

  test("pruning deletes expired codes and refresh tokens, grants left with neither, registered clients without a grant 30 days after they registered or were last granted, and metadata document clients without a grant 10 minutes after their document expired", async () => {
    const { workspace, app, mia } = await team();
    const kept = await registered(app);
    const unused = await registered(app);
    const recent = await registered(app);
    await signedIn(app, mia.credentials, kept.client_id);
    const dying = await registered(app);
    await approvedCode(app, mia.credentials, dying.client_id);
    await workspace.pool.query(
      "UPDATE oauth_code SET expires_at = now() - interval '1 second'",
    );
    await workspace.pool.query(
      "UPDATE oauth_client SET created_at = now() - interval '31 days', last_granted_at = NULL WHERE id = $1",
      [unused.client_id],
    );
    await workspace.pool.query(
      "UPDATE oauth_client SET created_at = now() - interval '31 days', last_granted_at = now() - interval '29 days' WHERE id = $1",
      [recent.client_id],
    );
    await workspace.pool.query(
      `INSERT INTO oauth_client (id, name, redirect_uris, auth_method, registration, metadata_expires_at) VALUES
        ('https://old.example.test/client.json', 'Old', '{${redirectUri}}', 'none', 'document', now() - interval '11 minutes'),
        ('https://new.example.test/client.json', 'New', '{${redirectUri}}', 'none', 'document', now() - interval '1 minute')`,
    );
    await pruneExpired(database(workspace.pool));
    expect(
      (
        await rows<{ id: string }>(
          workspace,
          "SELECT id FROM oauth_client ORDER BY id",
        )
      ).map((row) => row.id),
    ).toEqual(
      [
        kept.client_id,
        recent.client_id,
        dying.client_id,
        "https://new.example.test/client.json",
      ].sort(),
    );
    expect(await count(workspace, "oauth_code")).toBe(0);
    expect(await count(workspace, "oauth_grant")).toBe(1);
    await workspace.pool.query(
      "UPDATE oauth_refresh_token SET expires_at = now() - interval '1 second'",
    );
    await pruneExpired(database(workspace.pool));
    expect(await count(workspace, "oauth_refresh_token")).toBe(0);
    expect(await count(workspace, "oauth_grant")).toBe(0);
  });
});

const maximumClientKinds = ["admin client", "approved document"] as const;
type ManagedClient = (typeof maximumClientKinds)[number];
const registeredClientPath = "/api/v1/admin/oauth-clients";
const approvedDocumentPath = "/api/v1/admin/oauth-client-approvals";

async function documentClientId() {
  const receiver = await startReceiver(trustLoopbackCertificate());
  const reply = {
    status: 200,
    headers: { "cache-control": "max-age=3600" },
    body: JSON.stringify({
      client_id: receiver.url,
      client_name: "Document client",
      redirect_uris: [redirectUri],
    }),
  };
  receiver.respondWith([reply, reply]);
  return receiver.url;
}

async function managedClient(
  { app, workspace: { admin } }: Awaited<ReturnType<typeof team>>,
  kind: ManagedClient,
) {
  if (kind === "admin client") {
    const created = await send(app, "POST", registeredClientPath, {
      as: admin,
      body: {
        name: "Admin client",
        redirectUris: [redirectUri],
        tokenEndpointAuthMethod: "none",
      },
    });
    expect(created.status).toBe(201);
    const { id } = CreatedAdminOAuthClient.parse(created.body);
    return { id, clientId: id, path: `${registeredClientPath}/${id}` };
  }
  const clientId = await documentClientId();
  const shown = await send(app, "POST", `${approvedDocumentPath}/preview`, {
    as: admin,
    body: { clientId },
  });
  expect(shown.status).toBe(200);
  const approved = await send(app, "POST", approvedDocumentPath, {
    as: admin,
    body: { preview: OAuthClientDocumentPreview.parse(shown.body).preview },
  });
  expect(approved.status).toBe(201);
  const { id } = OAuthClientApproval.parse(approved.body);
  return { id, clientId, path: `${approvedDocumentPath}/${id}` };
}

describe.each(maximumClientKinds)("%s maximum access", (kind) => {
  test.each(["exchange", "refresh"] as const)(
    "%s holds the grant until issuance, then lowering removes its writable token",
    async (operation) => {
      const setup = await team();
      const { app, workspace, mia } = setup;
      const { admin, pool } = workspace;
      const { clientId, path } = await managedClient(setup, kind);
      const code =
        operation === "exchange"
          ? await approvedCode(app, mia.credentials, clientId)
          : null;
      const tokens =
        operation === "refresh"
          ? await signedIn(app, mia.credentials, clientId)
          : null;
      let lowering: ReturnType<typeof send> | undefined;
      const response = await requestDuringChange(workspace, {
        lock: async (tx) => {
          await tx.execute(
            sql`SELECT id FROM oauth_client WHERE id = ${clientId} FOR UPDATE`,
          );
        },
        request: () =>
          code
            ? exchange(app, clientId, code.code, code.verifier)
            : refresh(app, clientId, tokens?.refresh_token ?? ""),
        beforeCommit: async (_tx, issuancePid) => {
          lowering = send(app, "PATCH", path, {
            as: admin,
            body: { maximumAccess: "read" },
          });
          await vi.waitFor(
            async () => {
              const blocked = await pool.query(
                "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
                [issuancePid],
              );
              expect(blocked.rowCount).toBe(1);
            },
            { timeout: 3000 },
          );
        },
      });
      const pair = issued(response);
      expect(pair.scope).toBe("read write");
      expect((await lowering)?.status).toBe(200);
      expect((await whoami(app, "/mcp", pair.access_token)).status).toBe(401);
      expect(await rows(workspace, "SELECT scopes FROM oauth_grant")).toEqual([
        { scopes: ["read"] },
      ]);
    },
  );

  test.each(["exchange", "refresh"] as const)(
    "%s waits for lowering and issues a read-only token",
    async (operation) => {
      const setup = await team();
      const { app, workspace, mia } = setup;
      const { id, clientId } = await managedClient(setup, kind);
      const code =
        operation === "exchange"
          ? await approvedCode(app, mia.credentials, clientId)
          : null;
      const tokens =
        operation === "refresh"
          ? await signedIn(app, mia.credentials, clientId)
          : null;
      const change =
        kind === "admin client"
          ? changeAdminClientMaximum
          : changeApprovalMaximum;
      const userId = await adminId(workspace);
      const response = await requestDuringChange(workspace, {
        lock: (tx) =>
          change(tx, id, "read", {
            userId,
            client: { ip: null, userAgent: null },
          }),
        request: () =>
          code
            ? exchange(app, clientId, code.code, code.verifier)
            : refresh(app, clientId, tokens?.refresh_token ?? ""),
      });
      const pair = issued(response);
      expect(pair.scope).toBe("read");
      const caller = await callerOfBearer(
        database(workspace.pool),
        `Bearer ${pair.access_token}`,
        "/mcp",
        "mcp",
      );
      expect(caller?.scopes).toEqual(new Set(["read"]));
    },
  );

  describe.each(mcpEndpoints)("on %s", (endpoint) => {
    const fields = { resource: `${issuer}${endpoint}` };
    const requested = endpoint === "/mcp" ? "full" : "read";

    test("consent reports Read only after lowering, and approving the access asked for then grants read", async () => {
      const setup = await team();
      const { app, workspace, mia } = setup;
      const { admin } = workspace;
      const { clientId, path } = await managedClient(setup, kind);
      const pending = await consentRequest(
        app,
        mia.credentials,
        clientId,
        fields,
      );
      const consentPath = `/api/v1/oauth/consent?request=${encodeURIComponent(pending.request)}`;
      const getConsent = async () =>
        OAuthConsent.parse(
          (await send(app, "GET", consentPath, { as: mia.credentials })).body,
        );
      expect(await getConsent()).toMatchObject({
        access: requested,
        maximumAccess: "full",
      });
      expect(
        (
          await send(app, "PATCH", path, {
            as: admin,
            body: { maximumAccess: "read" },
          })
        ).status,
      ).toBe(200);
      expect(await getConsent()).toMatchObject({
        access: "read",
        maximumAccess: "read",
        resource: endpoint,
      });
      const decision = locationOf(
        await decide(app, mia.credentials, {
          request: pending.request,
          decision: "approve",
          access: requested,
        }),
      );
      expect(decision.searchParams.get("code")).toBeTruthy();
      expect(await rows(workspace, "SELECT scopes FROM oauth_grant")).toEqual([
        { scopes: ["read"] },
      ]);

      expect(
        issued(
          await exchange(
            app,
            clientId,
            decision.searchParams.get("code") ?? "",
            pending.verifier,
          ),
        ).scope,
      ).toBe("read");
    });

    test("exchange, refresh, and token use honor the current maximum with grants left unchanged by the admin update", async () => {
      const setup = await team();
      const { app, workspace, project } = setup;
      const { admin, pool } = workspace;
      const { id, clientId } = await managedClient(setup, kind);
      const before = await signedIn(app, admin, clientId, fields, requested);
      const outstanding = await approvedCode(
        app,
        admin,
        clientId,
        fields,
        requested,
      );
      const adminClient = kind === "admin client";
      await pool.query(
        adminClient
          ? "UPDATE oauth_client SET maximum_access = 'read' WHERE id = $1"
          : "UPDATE oauth_client_approval SET maximum_access = 'read' WHERE id = $1",
        [id],
      );
      const as = { kind: "token", secret: before.access_token } as const;
      expect((await whoamiOver(app, endpoint, as)).status).toBe(200);
      const write = await postMcp(
        app,
        endpoint,
        as,
        toolCall("save_task", {
          projectId: project.id,
          title: "A task",
        }),
      );
      if (endpoint === "/mcp") {
        expect(write.status).toBe(403);
        expect(write.headers.get("www-authenticate")).toContain(
          'error="insufficient_scope", scope="read write", resource_metadata=',
        );
        expect(write.headers.get("www-authenticate")).toContain(
          ', error_description="The maximum access of this OAuth client is read only."',
        );
      } else {
        expect(await write.json()).toMatchObject({
          result: {
            isError: true,
            content: [
              { text: expect.stringContaining("Tool save_task not found") },
            ],
          },
        });
      }
      const exchanged = issued(
        await exchange(app, clientId, outstanding.code, outstanding.verifier),
      );
      expect(exchanged.scope).toBe("read");
      const untouched = endpoint === "/mcp" ? ["read", "write"] : ["read"];
      expect(
        await rows(workspace, "SELECT scopes FROM oauth_grant ORDER BY id"),
      ).toEqual([{ scopes: untouched }, { scopes: untouched }]);
      const refreshed = issued(
        await refresh(app, clientId, before.refresh_token),
      );
      expect(refreshed.scope).toBe("read");
      for (const pair of [exchanged, refreshed]) {
        const caller = await callerOfBearer(
          database(pool),
          `Bearer ${pair.access_token}`,
          endpoint,
          "mcp",
        );
        expect(caller?.scopes).toEqual(new Set(["read"]));
      }
    });

    test("approval waits for an in-flight lowering and records a read grant", async () => {
      const setup = await team();
      const { app, workspace, mia } = setup;
      const { id, clientId } = await managedClient(setup, kind);
      const { request, verifier } = await consentRequest(
        app,
        mia.credentials,
        clientId,
        fields,
      );
      const change =
        kind === "admin client"
          ? changeAdminClientMaximum
          : changeApprovalMaximum;
      const userId = await adminId(workspace);
      const decision = locationOf(
        await requestDuringChange(workspace, {
          lock: (tx) => lockClientGrantCreation(tx, clientId),
          request: async () =>
            decide(app, mia.credentials, {
              request,
              decision: "approve",
              access: requested,
            }),
          beforeCommit: async (tx) => {
            expect(
              await change(tx, id, "read", {
                userId,
                client: { ip: null, userAgent: null },
              }),
            ).toMatchObject({ maximumAccess: "read" });
          },
        }),
      );
      expect(await rows(workspace, "SELECT scopes FROM oauth_grant")).toEqual([
        { scopes: ["read"] },
      ]);
      expect(
        issued(
          await exchange(
            app,
            clientId,
            decision.searchParams.get("code") ?? "",
            verifier,
          ),
        ).scope,
      ).toBe("read");
    });
  });
});

test.each(["self-registered client", "unapproved metadata document"])(
  "%s can use the requested access on both endpoints within the endpoint and OAuth scopes",
  async (kind) => {
    const { app, workspace } = await team();
    const { admin, pool } = workspace;
    const clientId =
      kind === "self-registered client"
        ? (await registered(app, "none", { maximumAccess: "read" })).client_id
        : await documentClientId();
    for (const endpoint of mcpEndpoints) {
      const access = endpoint === "/mcp" ? "full" : "read";
      const fields = { resource: `${issuer}${endpoint}`, scope: "read write" };
      const { request } = await consentRequest(app, admin, clientId, fields);
      const shown = await send(
        app,
        "GET",
        `/api/v1/oauth/consent?request=${encodeURIComponent(request)}`,
        { as: admin },
      );
      expect(OAuthConsent.parse(shown.body)).toMatchObject({
        maximumAccess: "full",
        access,
      });
      const token = await signedIn(app, admin, clientId, fields, access);
      const pair = issued(await refresh(app, clientId, token.refresh_token));
      const caller = await callerOfBearer(
        database(pool),
        `Bearer ${pair.access_token}`,
        endpoint,
        "mcp",
      );
      expect(caller?.scopes).toEqual(
        new Set(
          access === "full"
            ? ["read", "tasks:write", "comments:write"]
            : ["read"],
        ),
      );
    }
  },
);
