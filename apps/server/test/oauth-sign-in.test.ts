import { type McpEndpoint, PersonalAccessToken, page } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { sha256 } from "../src/auth/secrets.ts";
import { appFor, type Credentials, send, type TestApp } from "./client.ts";
import { createDatabase } from "./database.ts";
import {
  addAgentCreatedBy,
  agentToken,
  createProject,
  oauthToken,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { person, refused } from "./task-fixtures.ts";

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const project = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", mia.id);
  await setMember(workspace, "ENG", coder.id);
  return { workspace, mia, coder, project };
}

type Team = Awaited<ReturnType<typeof team>>;

function toolCall(name: string, args: Record<string, unknown> = {}) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

async function postMcp(
  app: TestApp,
  endpoint: McpEndpoint,
  as: Credentials,
  message: object = toolCall("whoami"),
): Promise<Response> {
  return await app.request(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(as.kind === "token" ? { authorization: `Bearer ${as.secret}` } : {}),
    },
    body: JSON.stringify(message),
  });
}

async function whoamiOver(
  app: TestApp,
  endpoint: McpEndpoint,
  as: Credentials,
): Promise<{ status: number; id: unknown; challenge: string | null }> {
  const response = await postMcp(app, endpoint, as);
  const body = (await response.json()) as {
    result?: { structuredContent?: { id?: unknown } };
  };
  return {
    status: response.status,
    id: body.result?.structuredContent?.id,
    challenge: response.headers.get("www-authenticate"),
  };
}

const otherEndpoint: Record<McpEndpoint, McpEndpoint> = {
  "/mcp": "/mcp/readonly",
  "/mcp/readonly": "/mcp",
};

describe("a person's OAuth access token", () => {
  test.each<McpEndpoint>(["/mcp", "/mcp/readonly"])(
    'from a grant on %s calls tools there as the person, and the other MCP endpoint answers it 401 with error="invalid_token"',
    async (endpoint) => {
      const { workspace, mia } = await team();
      const token = await oauthToken(workspace, mia.id, { resource: endpoint });
      expect(await whoamiOver(workspace.app, endpoint, token)).toMatchObject({
        status: 200,
        id: mia.id,
      });
      const elsewhere = await whoamiOver(
        workspace.app,
        otherEndpoint[endpoint],
        token,
      );
      expect(elsewhere.status).toBe(401);
      expect(elsewhere.challenge).toMatch(/, error="invalid_token"$/);
    },
  );

  test("gets 401 from every /api/v1 route called directly, reads and writes alike", async () => {
    const { workspace, mia, project } = await team();
    const token = await oauthToken(workspace, mia.id);
    for (const [method, path, body] of [
      ["GET", "/api/v1/me", undefined],
      ["GET", "/api/v1/tasks", undefined],
      ["POST", "/api/v1/tasks", { projectId: project.id, title: "Direct" }],
    ] as const) {
      refused(
        await send(workspace.app, method, path, { as: token, body }),
        "unauthenticated",
      );
    }
  });

  test("is not listed by GET /me/tokens, and DELETE /me/tokens/{id} answers 404 for it and leaves it working", async () => {
    const { workspace, mia } = await team();
    const personal = await personalToken(workspace, mia.credentials, ["read"]);
    const token = await oauthToken(workspace, mia.id);
    const listed = await send(workspace.app, "GET", "/api/v1/me/tokens", {
      as: mia.credentials,
    });
    expect(listed.status).toBe(200);
    const { data } = page(PersonalAccessToken).parse(listed.body);
    expect(data.map((row) => row.prefix)).toEqual([
      personal.secret.slice(0, 12),
    ]);
    const { rows } = await workspace.pool.query<{ id: string }>(
      "SELECT id FROM api_token WHERE hash = $1",
      [sha256(token.secret)],
    );
    refused(
      await send(workspace.app, "DELETE", `/api/v1/me/tokens/${rows[0]?.id}`, {
        as: mia.credentials,
      }),
      "not-found",
    );
    expect(await whoamiOver(workspace.app, "/mcp", token)).toMatchObject({
      status: 200,
      id: mia.id,
    });
  });

  test('of a deactivated person gets 401 with error="invalid_token" on its endpoint', async () => {
    const { workspace, mia } = await team();
    const token = await oauthToken(workspace, mia.id);
    const deactivated = await send(
      workspace.app,
      "PATCH",
      `/api/v1/users/${mia.id}`,
      { as: workspace.admin, body: { deactivated: true } },
    );
    expect(deactivated.status).toBe(200);
    const answer = await whoamiOver(workspace.app, "/mcp", token);
    expect(answer.status).toBe(401);
    expect(answer.challenge).toMatch(/, error="invalid_token"$/);
  });
});

describe("the challenges of the MCP endpoints", () => {
  test.each([
    { endpoint: "/mcp", scope: "read write" },
    { endpoint: "/mcp/readonly", scope: "read" },
  ] as const)(
    '$endpoint answers 401 without a token with a challenge naming its resource metadata and scope "$scope", and an expired OAuth token of its grant gets the same challenge with error="invalid_token"',
    async ({ endpoint, scope }) => {
      const { workspace, mia } = await team();
      const challenge = `Bearer realm="resolay", resource_metadata="https://resolay.test/.well-known/oauth-protected-resource${endpoint}", scope="${scope}"`;
      const anonymous = await whoamiOver(workspace.app, endpoint, {
        kind: "anonymous",
      });
      expect([anonymous.status, anonymous.challenge]).toEqual([401, challenge]);
      const token = await oauthToken(workspace, mia.id, { resource: endpoint });
      await workspace.pool.query(
        "UPDATE api_token SET expires_at = now() - interval '1 second' WHERE hash = $1",
        [sha256(token.secret)],
      );
      const expired = await whoamiOver(workspace.app, endpoint, token);
      expect([expired.status, expired.challenge]).toEqual([
        401,
        `${challenge}, error="invalid_token"`,
      ]);
    },
  );

  test.each([
    {
      bearer: "a person's OAuth token of a read-only grant on /mcp",
      token: async ({ workspace, mia }: Team) =>
        oauthToken(workspace, mia.id, { access: "read" }),
    },
    {
      bearer: "an agent's access token with only read",
      token: async ({ workspace, coder }: Team) =>
        agentToken(workspace, coder, ["read"]),
    },
  ])(
    "$bearer reads over /mcp, and a write tool there gets 403 with an insufficient_scope challenge for read and write before the tool runs",
    async ({ token }) => {
      const crew = await team();
      const as = await token(crew);
      expect((await whoamiOver(crew.workspace.app, "/mcp", as)).status).toBe(
        200,
      );
      const response = await postMcp(
        crew.workspace.app,
        "/mcp",
        as,
        toolCall("save_task", {
          projectId: crew.project.id,
          title: "Parse the fixtures",
        }),
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="read write", resource_metadata="https://resolay.test/.well-known/oauth-protected-resource/mcp"',
      );
      const tasks = await send(crew.workspace.app, "GET", "/api/v1/tasks", {
        as: crew.workspace.admin,
      });
      expect((tasks.body as { data: unknown[] }).data).toEqual([]);
    },
  );
});

describe("the OAuth metadata documents", () => {
  test.each([
    { endpoint: "/mcp", scopes: ["read", "write"] },
    { endpoint: "/mcp/readonly", scopes: ["read"] },
  ])(
    "the protected resource metadata of $endpoint names it as the resource, the public URL as its authorization server, and the scopes it grants",
    async ({ endpoint, scopes }) => {
      const app = appFor(await createDatabase());
      const response = await app.request(
        `/.well-known/oauth-protected-resource${endpoint}`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        resource: `https://resolay.test${endpoint}`,
        authorization_servers: ["https://resolay.test"],
        scopes_supported: scopes,
        bearer_methods_supported: ["header"],
      });
    },
  );

  test.each([
    {
      setting: "off",
      registration: false,
      named: {},
      says: "no registration endpoint",
    },
    {
      setting: "on",
      registration: true,
      named: { registration_endpoint: "https://resolay.test/oauth/register" },
      says: "the registration endpoint",
    },
  ])(
    "with client registration $setting, the authorization server metadata names the public URL as issuer, its endpoints, S256 only, metadata document clients, and $says",
    async ({ registration, named }) => {
      const app = appFor(await createDatabase(), {
        oauthClientRegistration: registration,
      });
      const response = await app.request(
        "/.well-known/oauth-authorization-server",
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        issuer: "https://resolay.test",
        authorization_endpoint: "https://resolay.test/oauth/authorize",
        token_endpoint: "https://resolay.test/oauth/token",
        revocation_endpoint: "https://resolay.test/oauth/revoke",
        ...named,
        scopes_supported: ["read", "write"],
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: [
          "authorization_code",
          "refresh_token",
          "client_credentials",
        ],
        token_endpoint_auth_methods_supported: [
          "client_secret_basic",
          "client_secret_post",
          "none",
        ],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      });
    },
  );
});

describe("an agent's access token beside OAuth sign-in", () => {
  test("still calls tools on /mcp and /mcp/readonly and every /api/v1 route as the agent", async () => {
    const { workspace, coder, project } = await team();
    const token = await agentToken(workspace, coder);
    for (const endpoint of ["/mcp", "/mcp/readonly"] as const) {
      expect(await whoamiOver(workspace.app, endpoint, token)).toMatchObject({
        status: 200,
        id: coder.id,
      });
    }
    const me = await send(workspace.app, "GET", "/api/v1/me", { as: token });
    expect([me.status, (me.body as { id: string }).id]).toEqual([
      200,
      coder.id,
    ]);
    const created = await send(workspace.app, "POST", "/api/v1/tasks", {
      as: token,
      body: { projectId: project.id, title: "Direct" },
    });
    expect(created.status).toBe(201);
  });
});
