import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentClientSecret, OAuthTokenResponse } from "@resolay/schema";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { failureLimits } from "../src/auth/throttle.ts";
import {
  accessTokenLifetimeDays,
  accessTokenPrefix,
  liveTokensPerAgent,
} from "../src/auth/tokens.ts";
import { type Credentials, publicUrl, send, sendForm } from "./client.ts";
import { closePool } from "./database.ts";
import {
  addAgent,
  addUser,
  agentToken,
  basicAuthorization,
  type ClientCredentials,
  oauthRefused,
  personalToken,
  requestToken,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

const grant = { grant_type: "client_credentials", scope: "read" };

const failureLimit = failureLimits["account-ip"];

async function meStatus(workspace: Workspace, as: Credentials) {
  return (await send(workspace.app, "GET", "/api/v1/me", { as })).status;
}

function revoke(
  workspace: Workspace,
  client: ClientCredentials,
  token: string,
) {
  return sendForm(
    workspace.app,
    "/oauth/revoke",
    { token },
    { authorization: basicAuthorization(client) },
  );
}

async function liveTokenCount(
  workspace: Workspace,
  agentId: string,
): Promise<number> {
  const { rows } = await workspace.pool.query<{ live: number }>(
    "SELECT count(*)::int AS live FROM api_token WHERE actor_id = $1 AND revoked_at IS NULL AND expires_at > now()",
    [agentId],
  );
  return rows[0]?.live ?? 0;
}

describe("POST /oauth/token", () => {
  test("OAuth token and revocation forms accept 32 parameters and refuse excess parameters or overlong names or values before client authentication", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const coder = await addAgent(workspace, "coder");
    const headers = { authorization: basicAuthorization(coder) };
    const longName = "x".repeat(128);
    const accepted = { [longName]: "x".repeat(4096) };
    for (const [path, required] of [
      ["/oauth/token", grant],
      ["/oauth/revoke", { token: "unused-token" }],
    ] as const) {
      const extras = Object.fromEntries(
        Array.from({ length: 31 - Object.keys(required).length }, (_, i) => [
          `x${i}`,
          "x",
        ]),
      );
      const send = (form: Record<string, string>) =>
        sendForm(workspace.app, path, { ...required, ...form }, headers);
      expect((await send({ ...accepted, ...extras })).status).toBe(200);
      using query = vi.spyOn(workspace.pool, "query");
      using connect = vi.spyOn(workspace.pool, "connect");
      for (const [form, description] of [
        [{ ...accepted, ...extras, extra: "x" }, "Send at most 32 parameters."],
        [
          { [`${longName}x`]: "x" },
          "Use at most 128 characters per parameter name.",
        ],
        [
          { field: "x".repeat(4097) },
          "Use at most 4096 characters per parameter value.",
        ],
      ] as const) {
        const refused = await send(form);
        expect(refused.status).toBe(400);
        expect(refused.headers.get("cache-control")).toBe("no-store");
        expect(refused.headers.get("content-type")).toMatch(
          /^application\/json\b/,
        );
        expect(refused.body).toEqual({
          error: "invalid_request",
          error_description: description,
        });
      }
      expect(query).toHaveBeenCalledTimes(3);
      expect(connect).toHaveBeenCalledTimes(3);
    }
  });

  test("the OAuth scope list accepts 32 entries and refuses 33 or a name over 128 characters before client authentication", async () => {
    const workspace = await setUpWorkspace();
    onTestFinished(() => closePool(workspace.pool));
    const coder = await addAgent(workspace, "coder");
    const issue = (scope: string) =>
      requestToken(workspace, coder, { ...grant, scope });
    const limit = Array<string>(32).fill("read").join(" ");
    const accepted = await issue(limit);
    expect(accepted.status).toBe(200);
    expect(OAuthTokenResponse.parse(accepted.body).scope).toBe("read");
    oauthRefused(await issue("x".repeat(128)), 400, "invalid_scope");
    using query = vi.spyOn(workspace.pool, "query");
    using connect = vi.spyOn(workspace.pool, "connect");
    for (const [scope, description] of [
      [`${limit},read`, "Send at most 32 scope entries."],
      ["x".repeat(129), "Use at most 128 characters per scope."],
    ] as const) {
      for (const refused of [
        await issue(scope),
        await sendForm(workspace.app, "/oauth/token", { ...grant, scope }),
      ]) {
        expect(refused.status).toBe(400);
        expect(refused.headers.get("content-type")).toMatch(
          /^application\/json\b/,
        );
        expect(refused.body).toEqual({
          error: "invalid_scope",
          error_description: description,
        });
      }
    }
    expect(query).toHaveBeenCalledTimes(4);
    expect(connect).toHaveBeenCalledTimes(4);
  });

  test("HTTP Basic and the client_id and client_secret fields each get a 30-day rso_ token with no refresh token, as does HTTP Basic with the same client_id in the form", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const basic = await requestToken(workspace, coder, grant);
    const form = await sendForm(workspace.app, "/oauth/token", {
      ...grant,
      client_id: coder.clientId,
      client_secret: coder.clientSecret,
    });
    const repeated = await sendForm(
      workspace.app,
      "/oauth/token",
      { ...grant, client_id: coder.clientId },
      { authorization: basicAuthorization(coder) },
    );
    for (const sent of [basic, form, repeated]) {
      expect(sent.status).toBe(200);
      const issued = OAuthTokenResponse.parse(sent.body);
      expect(issued).toMatchObject({
        token_type: "Bearer",
        expires_in: accessTokenLifetimeDays * 24 * 60 * 60,
        scope: "read",
      });
      expect(sent.body).not.toHaveProperty("refresh_token");
      expect(issued.access_token.startsWith(accessTokenPrefix)).toBe(true);
      expect(
        await meStatus(workspace, {
          kind: "token",
          secret: issued.access_token,
        }),
      ).toBe(200);
    }
  });

  test("beside HTTP Basic, another client_id or any client_secret in the form gets invalid_request from /oauth/token and /oauth/revoke, and the same client_id revokes", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const reviewer = await addAgent(workspace, "reviewer");
    const token = await agentToken(workspace, coder, ["read"]);
    const headers = { authorization: basicAuthorization(coder) };
    const revocation = { token: token.secret };
    for (const [path, required] of [
      ["/oauth/token", grant],
      ["/oauth/revoke", revocation],
    ] as const) {
      for (const beside of [
        { client_id: reviewer.clientId },
        { client_secret: coder.clientSecret },
        { client_id: coder.clientId, client_secret: coder.clientSecret },
      ]) {
        oauthRefused(
          await sendForm(
            workspace.app,
            path,
            { ...required, ...beside },
            headers,
          ),
          400,
          "invalid_request",
        );
      }
    }
    expect(await meStatus(workspace, token)).toBe(200);
    const revoked = await sendForm(
      workspace.app,
      "/oauth/revoke",
      { ...revocation, client_id: coder.clientId },
      headers,
    );
    expect(revoked.status).toBe(200);
    expect(await meStatus(workspace, token)).toBe(401);
  });

  test("a client_id with a NUL character gets invalid_request from /oauth/token and /oauth/revoke, in HTTP Basic and in the form", async () => {
    const workspace = await setUpWorkspace();
    const client = { clientId: "a\0b", clientSecret: "rss_none" };
    for (const [path, required] of [
      ["/oauth/token", grant],
      ["/oauth/revoke", { token: "unused-token" }],
    ] as const) {
      for (const sent of [
        await sendForm(workspace.app, path, required, {
          authorization: basicAuthorization(client),
        }),
        await sendForm(workspace.app, path, {
          ...required,
          client_id: client.clientId,
          client_secret: client.clientSecret,
        }),
      ]) {
        oauthRefused(sent, 400, "invalid_request");
      }
    }
  });

  test.each([{}, { scope: "read write" }])(
    "the client credentials provider of the MCP SDK with the options %j connects to /mcp as the agent with every scope an agent holds",
    async (options) => {
      const workspace = await setUpWorkspace();
      const coder = await addAgent(workspace, "coder");
      const provider = new ClientCredentialsProvider({
        clientId: coder.clientId,
        clientSecret: coder.clientSecret,
        expectedIssuer: publicUrl.origin,
        ...options,
      });
      const mcp = new Client({ name: "test client", version: "0.0.0" });
      onTestFinished(() => mcp.close());
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", publicUrl), {
          authProvider: provider,
          fetch: async (url, init) =>
            workspace.app.request(url.toString(), init),
        }),
      );
      const me = await mcp.callTool({ name: "whoami", arguments: {} });
      expect(me.structuredContent).toMatchObject({ id: coder.id });
      expect(provider.tokens()?.scope).toBe("read tasks:write comments:write");
    },
  );

  test("every answer of /oauth/token and /oauth/revoke carries Cache-Control no-store and Pragma no-cache", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const issued = await requestToken(workspace, coder, grant);
    const answers = [
      issued,
      await requestToken(workspace, coder, { grant_type: "password" }),
      await sendForm(workspace.app, "/oauth/token", grant),
      await revoke(
        workspace,
        coder,
        OAuthTokenResponse.parse(issued.body).access_token,
      ),
      await sendForm(workspace.app, "/oauth/revoke", { token: "x" }),
    ];
    expect(answers.map((sent) => sent.status)).toEqual([
      200, 400, 401, 200, 401,
    ]);
    for (const sent of answers) {
      expect([
        sent.headers.get("cache-control"),
        sent.headers.get("pragma"),
      ]).toEqual(["no-store", "no-cache"]);
    }
  });

  test("a wrong secret, an unknown client ID, a malformed or missing client authentication each get 401 invalid_client with WWW-Authenticate Basic", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const attempts = [
      await requestToken(
        workspace,
        { clientId: coder.clientId, clientSecret: `${coder.clientSecret}x` },
        grant,
      ),
      await requestToken(
        workspace,
        { clientId: "0".repeat(32), clientSecret: coder.clientSecret },
        grant,
      ),
      await sendForm(workspace.app, "/oauth/token", grant, {
        authorization: "Basic not-base64!",
      }),
      await sendForm(workspace.app, "/oauth/token", {
        ...grant,
        client_id: coder.clientId,
      }),
      await sendForm(workspace.app, "/oauth/token", grant),
    ];
    for (const sent of attempts) {
      oauthRefused(sent, 401, "invalid_client");
      expect(sent.headers.get("www-authenticate")).toBe(
        'Basic realm="resolay"',
      );
    }
  });

  test("a grant type other than client_credentials gets unsupported_grant_type, and a missing grant_type, a scope of separators alone, or a body that is not a form gets invalid_request", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    oauthRefused(
      await requestToken(workspace, coder, {
        grant_type: "authorization_code",
        scope: "read",
      }),
      400,
      "unsupported_grant_type",
    );
    oauthRefused(
      await requestToken(workspace, coder, { scope: "read" }),
      400,
      "invalid_request",
    );
    oauthRefused(
      await requestToken(workspace, coder, { ...grant, scope: " , " }),
      400,
      "invalid_request",
    );
    const json = await workspace.app.request("/oauth/token", {
      method: "POST",
      headers: {
        authorization: basicAuthorization(coder),
        "content-type": "application/json",
      },
      body: JSON.stringify(grant),
    });
    expect([json.status, await json.json()]).toMatchObject([
      400,
      { error: "invalid_request" },
    ]);
    const repeated = await workspace.app.request("/oauth/token", {
      method: "POST",
      headers: {
        authorization: basicAuthorization(coder),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials&scope=read&scope=read",
    });
    expect([repeated.status, await repeated.json()]).toMatchObject([
      400,
      { error: "invalid_request" },
    ]);
  });

  test("an unknown scope, or one agents never hold, gets invalid_scope", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    for (const scope of ["write admin", "read admin", "webhooks:manage"]) {
      oauthRefused(
        await requestToken(workspace, coder, { ...grant, scope }),
        400,
        "invalid_scope",
      );
    }
  });

  test.each([
    ["write", "read tasks:write comments:write"],
    ["tasks:write", "tasks:write"],
    ["read write", "read tasks:write comments:write"],
    ["read tasks:write write", "read tasks:write comments:write"],
    ["", "read tasks:write comments:write"],
  ])(
    "the scope %j is granted, named in the answer, and held by the token as %j",
    async (scope, granted) => {
      const workspace = await setUpWorkspace();
      const coder = await addAgent(workspace, "coder");
      const sent = await requestToken(workspace, coder, { ...grant, scope });
      expect(OAuthTokenResponse.parse(sent.body).scope).toBe(granted);
      const { rows } = await workspace.pool.query(
        "SELECT scopes FROM api_token WHERE actor_id = $1",
        [coder.id],
      );
      expect(rows).toEqual([{ scopes: granted.split(" ") }]);
    },
  );

  test("scopes separated by commas, spaces, or both are granted once each, and the answer lists them space-separated in canonical order", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    for (const scope of [
      "comments:write,read",
      "comments:write read",
      "read, comments:write,read",
    ]) {
      const sent = await requestToken(workspace, coder, { ...grant, scope });
      expect(OAuthTokenResponse.parse(sent.body).scope).toBe(
        "read comments:write",
      );
    }
    expect(await liveTokenCount(workspace, coder.id)).toBe(3);
  });

  test("a token for a different set of scopes revokes the agent's earlier tokens, while tokens for the same set coexist", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const reviewer = await addAgent(workspace, "reviewer");
    const first = await agentToken(workspace, coder, ["read"]);
    const second = await agentToken(workspace, coder, ["read"]);
    const others = await agentToken(workspace, reviewer, ["read"]);
    expect([
      await meStatus(workspace, first),
      await meStatus(workspace, second),
    ]).toEqual([200, 200]);
    const wider = await agentToken(workspace, coder, ["read", "tasks:write"]);
    expect([
      await meStatus(workspace, first),
      await meStatus(workspace, second),
      await meStatus(workspace, wider),
      await meStatus(workspace, others),
    ]).toEqual([401, 401, 200, 200]);
  });

  test("a deactivated agent's token is refused and its token request gets invalid_client, and reactivating restores its tokens", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const token = await agentToken(workspace, coder);
    const deactivate = (deactivated: boolean) =>
      send(workspace.app, "PATCH", `/api/v1/agents/${coder.id}`, {
        as: workspace.admin,
        body: { deactivated },
      });
    expect((await deactivate(true)).status).toBe(200);
    expect(await meStatus(workspace, token)).toBe(401);
    oauthRefused(
      await requestToken(workspace, coder, grant),
      401,
      "invalid_client",
    );
    oauthRefused(
      await revoke(workspace, coder, token.secret),
      401,
      "invalid_client",
    );
    expect((await deactivate(false)).status).toBe(200);
    expect(await meStatus(workspace, token)).toBe(200);
  });

  test(`after ${failureLimit} failed client authentications for one client ID from one address, the next wrong secret gets 429 with Retry-After`, async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const wrong = { clientId: coder.clientId, clientSecret: "rss_wrong" };
    for (let attempt = 0; attempt < failureLimit; attempt++) {
      oauthRefused(
        await requestToken(workspace, wrong, grant),
        401,
        "invalid_client",
      );
    }
    const blocked = await requestToken(workspace, wrong, grant);
    expect([blocked.status, blocked.body]).toEqual([
      429,
      {
        error: "invalid_client",
        error_description: "Too many failed attempts",
      },
    ]);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    const reviewer = await addAgent(workspace, "reviewer");
    await agentToken(workspace, reviewer);
  });

  test("a token past its expires_at is refused and drops out of the agent's token list", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const token = await agentToken(workspace, coder);
    expect(await meStatus(workspace, token)).toBe(200);
    await workspace.pool.query(
      "UPDATE api_token SET expires_at = now() - interval '1 second' WHERE hash = $1",
      [sha256(token.secret)],
    );
    expect(await meStatus(workspace, token)).toBe(401);
    const listed = await send(
      workspace.app,
      "GET",
      `/api/v1/agents/${coder.id}/tokens`,
      { as: workspace.admin },
    );
    expect(listed.body).toMatchObject({ data: [] });
  });

  test(`issuing a token to an agent with ${liveTokensPerAgent} live tokens revokes the least recently used, so ${liveTokensPerAgent} stay live`, async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const leastRecentlyUsed = await agentToken(workspace, coder);
    await workspace.pool.query(
      "UPDATE api_token SET last_used_at = now() - interval '1 day' WHERE hash = $1",
      [sha256(leastRecentlyUsed.secret)],
    );
    await workspace.pool.query(
      `INSERT INTO api_token (actor_id, kind, prefix, hash, scopes, expires_at, last_used_at)
       SELECT $1, 'agent', 'rso_seeded', sha256(convert_to('seeded ' || n, 'UTF8')), $2::text[],
              now() + interval '1 day', now() - make_interval(secs => n)
       FROM generate_series(1, $3::int - 1) AS n`,
      [coder.id, ["read", "tasks:write", "comments:write"], liveTokensPerAgent],
    );
    expect(await liveTokenCount(workspace, coder.id)).toBe(liveTokensPerAgent);

    const newest = await agentToken(workspace, coder);

    expect(await meStatus(workspace, leastRecentlyUsed)).toBe(401);
    expect(await meStatus(workspace, newest)).toBe(200);
    expect(await liveTokenCount(workspace, coder.id)).toBe(liveTokensPerAgent);
  });

  test("client secrets and access tokens are stored only as hashes: no row of any table holds one in plain text", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const rotated = AgentClientSecret.parse(
      (
        await send(
          workspace.app,
          "POST",
          `/api/v1/agents/${coder.id}/rotate-secret`,
          { as: workspace.admin },
        )
      ).body,
    );
    const token = await agentToken(workspace, rotated);
    const { rows: stored } = await workspace.pool.query<{ hash: Buffer }>(
      "SELECT client_secret_hash AS hash FROM agent WHERE actor_id = $1",
      [coder.id],
    );
    expect(stored).toEqual([{ hash: sha256(rotated.clientSecret) }]);
    const { rows: tables } = await workspace.pool.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    );
    for (const secret of [
      coder.clientSecret,
      rotated.clientSecret,
      token.secret,
    ]) {
      const body = secret.slice(secret.indexOf("_") + 1);
      for (const { name } of tables) {
        const { rows } = await workspace.pool.query<{ found: number }>(
          `SELECT count(*)::int AS found FROM "${name}" AS row WHERE row::text LIKE '%' || $1 || '%'`,
          [body],
        );
        expect([name, rows[0]?.found]).toEqual([name, 0]);
      }
    }
  });
});

describe("POST /oauth/revoke", () => {
  test("an agent revokes its own access token, which then gets 401", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const token = await agentToken(workspace, coder);
    const sent = await revoke(workspace, coder, token.secret);
    expect([sent.status, sent.body]).toEqual([200, null]);
    expect(await meStatus(workspace, token)).toBe(401);
  });

  test("an unknown, already revoked, expired, or personal token, or another agent's token, answers 200 and changes nothing, so a client never revokes another client's token", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const coder = await addAgent(workspace, "coder");
    const reviewer = await addAgent(workspace, "reviewer");
    const others = await agentToken(workspace, reviewer);
    const personal = await personalToken(workspace, mia.credentials, ["read"]);
    if (personal.kind !== "token") throw new Error("token expected");
    const revoked = await agentToken(workspace, coder);
    await revoke(workspace, coder, revoked.secret);
    const expired = await agentToken(workspace, coder);
    await workspace.pool.query(
      "UPDATE api_token SET expires_at = now() - interval '1 second' WHERE hash = $1",
      [sha256(expired.secret)],
    );
    const before = await workspace.pool.query(
      "SELECT id, revoked_at FROM api_token ORDER BY id",
    );
    for (const token of [
      `${accessTokenPrefix}${"0".repeat(43)}`,
      "not a token",
      revoked.secret,
      expired.secret,
      personal.secret,
      others.secret,
    ]) {
      const sent = await revoke(workspace, coder, token);
      expect([sent.status, sent.body]).toEqual([200, null]);
    }
    const after = await workspace.pool.query(
      "SELECT id, revoked_at FROM api_token ORDER BY id",
    );
    expect(after.rows).toEqual(before.rows);
    expect(await meStatus(workspace, others)).toBe(200);
    expect(await meStatus(workspace, personal)).toBe(200);
  });

  test("a revoke without a token gets invalid_request, and one without client authentication gets invalid_client", async () => {
    const workspace = await setUpWorkspace();
    const coder = await addAgent(workspace, "coder");
    const token = await agentToken(workspace, coder);
    oauthRefused(
      await sendForm(
        workspace.app,
        "/oauth/revoke",
        { token_type_hint: "access_token" },
        { authorization: basicAuthorization(coder) },
      ),
      400,
      "invalid_request",
    );
    oauthRefused(
      await sendForm(workspace.app, "/oauth/revoke", { token: token.secret }),
      401,
      "invalid_client",
    );
    expect(await meStatus(workspace, token)).toBe(200);
  });
});
