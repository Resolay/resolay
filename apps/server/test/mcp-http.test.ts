import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type CallToolResult,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "@resolay/mcp";
import {
  ListedTask,
  type McpEndpoint,
  page,
  problemType,
  sessionCookieName,
  TaskWriteResult,
  Timeline,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { describe, expect, onTestFinished, test } from "vitest";
import { base62Length, sha256 } from "../src/auth/secrets.ts";
import { listen, publicUrl, send, sendForm, type TestApp } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  basicAuthorization,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { person } from "./task-fixtures.ts";

const readTools = [
  "get_task",
  "list_tasks",
  "list_comments",
  "list_projects",
  "get_project",
  "list_task_statuses",
  "get_task_status",
  "list_task_labels",
  "list_users",
  "get_user",
  "whoami",
  "get_workspace",
  "get_notifications",
];

const mcpChallenge: Record<McpEndpoint, string> = {
  "/mcp":
    'Bearer realm="resolay", resource_metadata="https://resolay.test/.well-known/oauth-protected-resource/mcp", scope="read write"',
  "/mcp/readonly":
    'Bearer realm="resolay", resource_metadata="https://resolay.test/.well-known/oauth-protected-resource/mcp/readonly", scope="read"',
};

const insufficientScopeChallenge =
  'Bearer error="insufficient_scope", scope="read write", resource_metadata="https://resolay.test/.well-known/oauth-protected-resource/mcp"';

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  },
};

const callWhoami = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "whoami", arguments: {} },
};

const cliMain = fileURLToPath(
  new URL("../../../packages/cli/src/main.ts", import.meta.url),
);

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const project = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", mia.id);
  await setMember(workspace, "ENG", coder.id);
  const asMia = await personalToken(workspace, mia.credentials, [
    "read",
    "tasks:write",
    "comments:write",
  ]);
  const asCoder = await agentToken(workspace, coder);
  return { workspace, mia, coder, project, asMia, asCoder };
}

type Team = Awaited<ReturnType<typeof team>>;

async function connected(
  transport:
    | StdioClientTransport
    | StreamableHTTPClientTransport
    | InMemoryTransport,
): Promise<Client> {
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await mcp.connect(transport);
  onTestFinished(() => mcp.close());
  return mcp;
}

function overHttp(url: string, secret: string, path = "/mcp") {
  return connected(
    new StreamableHTTPClientTransport(new URL(path, url), {
      requestInit: { headers: { authorization: `Bearer ${secret}` } },
    }),
  );
}

async function inMemory(url: string, secret: string) {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  await createMcpServer(createClient({ baseUrl: url, token: secret })).connect(
    theirs,
  );
  return connected(mine);
}

async function call(
  mcp: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<CallToolResult> {
  return (await mcp.callTool({ name, arguments: args })) as CallToolResult;
}

function differingFields(mine: unknown, theirs: unknown, path = ""): string[] {
  if (
    mine !== null &&
    theirs !== null &&
    typeof mine === "object" &&
    typeof theirs === "object"
  ) {
    const keys = new Set([...Object.keys(mine), ...Object.keys(theirs)]);
    return [...keys].flatMap((key) =>
      differingFields(
        Reflect.get(mine, key),
        Reflect.get(theirs, key),
        `${path}/${key}`,
      ),
    );
  }
  return Object.is(mine, theirs) ? [] : [path];
}

const fieldsGeneratedPerTask = [
  "/task/id",
  "/task/identifier",
  "/task/number",
  "/task/createdAt",
  "/task/updatedAt",
  "/change/change/id",
  "/change/change/taskId",
  "/change/change/createdAt",
];

const maxBodyBytes = 4 * 1024 * 1024;

async function post(
  app: TestApp,
  path: string,
  headers: Record<string, string>,
  message: object = initialize,
): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(message),
  });
}

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

async function tasksOf({ workspace }: Team): Promise<ListedTask[]> {
  const sent = await send(workspace.app, "GET", "/api/v1/tasks", {
    as: workspace.admin,
  });
  return page(ListedTask).parse(sent.body).data;
}

describe("the MCP tools over Streamable HTTP", { timeout: 20_000 }, () => {
  test("/mcp lists the same tools with the same input schemas as resolay mcp over stdio", async () => {
    const { workspace, asMia } = await team();
    const url = await listen(workspace.app);
    const stdio = await connected(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--conditions=@resolay/source", cliMain, "mcp"],
        env: { RESOLAY_URL: url, RESOLAY_TOKEN: asMia.secret },
        stderr: "pipe",
      }),
    );
    const http = await overHttp(url, asMia.secret);
    const { tools } = await stdio.listTools();
    expect(tools).toHaveLength(18);
    expect((await http.listTools()).tools).toEqual(tools);
  });

  test("/mcp/readonly lists exactly the thirteen read tools, with the schemas /mcp lists for them", async () => {
    const { workspace, asMia } = await team();
    const url = await listen(workspace.app);
    const all = (await (await overHttp(url, asMia.secret)).listTools()).tools;
    const { tools } = await (
      await overHttp(url, asMia.secret, "/mcp/readonly")
    ).listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...readTools].sort(),
    );
    expect(tools).toEqual(all.filter((tool) => readTools.includes(tool.name)));
  });

  test.each([
    { kind: "a personal access token", holder: "asMia" },
    { kind: "an agent access token", holder: "asCoder" },
  ] as const)(
    "whoami and save_task over /mcp with $kind answer what the same calls answer in process",
    async ({ holder }) => {
      const crew = await team();
      const { secret } = crew[holder];
      const url = await listen(crew.workspace.app);
      const http = await overHttp(url, secret);
      const local = await inMemory(url, secret);

      const whoami = await call(http, "whoami");
      expect(whoami.isError).toBeFalsy();
      expect(whoami).toEqual(await call(local, "whoami"));

      const task = { projectId: crew.project.id, title: "Parse the fixtures" };
      const [overMcp, inProcess] = [
        await call(http, "save_task", task),
        await call(local, "save_task", task),
      ];
      expect(overMcp.isError).toBeFalsy();
      expect(inProcess.isError).toBeFalsy();
      const created = TaskWriteResult.parse(overMcp.structuredContent);
      TaskWriteResult.parse(inProcess.structuredContent);
      expect(fieldsGeneratedPerTask).toEqual(
        expect.arrayContaining(
          differingFields(
            overMcp.structuredContent,
            inProcess.structuredContent,
          ),
        ),
      );
      expect(created.task.creatorId).toBe(
        holder === "asMia" ? crew.mia.id : crew.coder.id,
      );
    },
  );

  test.each<McpEndpoint>(["/mcp", "/mcp/readonly"])(
    "a POST to %s without an Authorization header gets 401 with a Bearer challenge that names the endpoint's resource metadata and scopes and no error",
    async (endpoint) => {
      const { workspace } = await team();
      const response = await post(workspace.app, endpoint, {});
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(
        mcpChallenge[endpoint],
      );
      expect(await response.json()).toMatchObject({
        type: problemType("unauthenticated"),
      });
    },
  );

  test.each([
    {
      credential: "an unknown token",
      secret: async () => `rsp_${"0".repeat(base62Length)}`,
    },
    {
      credential: "an expired token",
      secret: async ({ workspace, asMia }: Team) => {
        await workspace.pool.query(
          "UPDATE api_token SET expires_at = now() - interval '1 second' WHERE hash = $1",
          [sha256(asMia.secret)],
        );
        return asMia.secret;
      },
    },
    {
      credential: "a revoked token",
      secret: async ({ workspace, coder, asCoder }: Team) => {
        const revoked = await sendForm(
          workspace.app,
          "/oauth/revoke",
          { token: asCoder.secret },
          { authorization: basicAuthorization(coder) },
        );
        expect(revoked.status).toBe(200);
        return asCoder.secret;
      },
    },
    {
      credential: "an agent's rss_ client secret",
      secret: async ({ coder }: Team) => coder.clientSecret,
    },
  ])(
    '$credential as the bearer gets 401 with error="invalid_token" in the challenge',
    async ({ secret }) => {
      const crew = await team();
      const response = await post(
        crew.workspace.app,
        "/mcp",
        bearer(await secret(crew)),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(
        `${mcpChallenge["/mcp"]}, error="invalid_token"`,
      );
      expect(await response.json()).toMatchObject({
        type: problemType("unauthenticated"),
      });
    },
  );

  test("a valid session cookie alone gets 401, because /mcp never reads the session", async () => {
    const { workspace, mia } = await team();
    if (mia.credentials.kind !== "session") throw new Error("No session");
    const response = await post(workspace.app, "/mcp", {
      cookie: `${sessionCookieName}=${mia.credentials.sessionId}`,
      origin: publicUrl.origin,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(mcpChallenge["/mcp"]);
  });

  test.each(["https://elsewhere.example.test", "https://resolay.test:8443"])(
    "an Origin of %s gets 403 even with a valid token, with no CORS header",
    async (origin) => {
      const { workspace, asMia } = await team();
      const response = await post(workspace.app, "/mcp", {
        ...bearer(asMia.secret),
        origin,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        type: problemType("origin-mismatch"),
      });
      expect(
        [...response.headers.keys()].filter((name) =>
          name.startsWith("access-control-allow-"),
        ),
      ).toEqual([]);
    },
  );

  test.each([
    {
      case: "the public URL's own Origin",
      origin: { origin: publicUrl.origin },
    },
    { case: "no Origin header", origin: {} },
  ])("a POST with $case and a valid token is served", async ({ origin }) => {
    const { workspace, asMia } = await team();
    const response = await post(workspace.app, "/mcp", {
      ...bearer(asMia.secret),
      ...origin,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "resolay" } },
    });
  });

  test.each([
    { method: "GET", endpoint: "/mcp" },
    { method: "DELETE", endpoint: "/mcp" },
    { method: "GET", endpoint: "/mcp/readonly" },
    { method: "DELETE", endpoint: "/mcp/readonly" },
  ])(
    "$method $endpoint gets 405 with Allow: POST and a JSON-RPC error",
    async ({ method, endpoint }) => {
      const { workspace, asMia } = await team();
      const response = await workspace.app.request(endpoint, {
        method,
        headers: { ...bearer(asMia.secret), accept: "text/event-stream" },
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      });
    },
  );

  test("a batch of messages gets 400, so a request cancelled in its own batch cannot leave the answer pending", async () => {
    const { workspace, asMia } = await team();
    const response = await post(workspace.app, "/mcp", bearer(asMia.secret), [
      callWhoami,
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: callWhoami.id },
      },
    ]);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message: "Invalid Request: Send one message per request.",
      },
      id: null,
    });
  });

  test("a body that is not JSON gets 400 with a JSON-RPC parse error", async () => {
    const { workspace, asMia } = await team();
    const response = await workspace.app.request("/mcp", {
      method: "POST",
      headers: {
        ...bearer(asMia.secret),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: "{",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });

  test("a POST that does not accept both application/json and text/event-stream gets 406, even with a body that is not JSON", async () => {
    const { workspace, asMia } = await team();
    const response = await workspace.app.request("/mcp", {
      method: "POST",
      headers: {
        ...bearer(asMia.secret),
        accept: "application/json",
        "content-type": "application/json",
      },
      body: "{",
    });
    expect(response.status).toBe(406);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Not Acceptable: Client must accept both application/json and text/event-stream",
      },
      id: null,
    });
  });

  test("a POST with Content-Type text/plain gets 415, even with a body that is not JSON", async () => {
    const { workspace, asMia } = await team();
    const response = await workspace.app.request("/mcp", {
      method: "POST",
      headers: {
        ...bearer(asMia.secret),
        accept: "application/json, text/event-stream",
        "content-type": "text/plain",
      },
      body: "{",
    });
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Unsupported Media Type: Content-Type must be application/json",
      },
      id: null,
    });
  });

  test.each([
    {
      sent: "with a Content-Length",
      body: (oversized: string) => ({
        headers: { "content-length": String(Buffer.byteLength(oversized)) },
        body: oversized,
      }),
    },
    {
      sent: "as a stream without a Content-Length",
      body: (oversized: string) => ({
        headers: {},
        body: new Blob([oversized]).stream(),
        duplex: "half" as const,
      }),
    },
  ])("a body over 4 MiB sent $sent gets 413", async ({ body }) => {
    const { workspace, asMia } = await team();
    const oversized = JSON.stringify({
      ...callWhoami,
      padding: "x".repeat(maxBodyBytes),
    });
    const { headers, ...sent } = body(oversized);
    const response = await workspace.app.request("/mcp", {
      method: "POST",
      headers: {
        ...bearer(asMia.secret),
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...headers,
      },
      ...sent,
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `Payload Too Large: Request body must not exceed ${maxBodyBytes} bytes`,
      },
      id: null,
    });
  });

  test("a lone notifications/initialized gets 202 with no body", async () => {
    const { workspace, asMia } = await team();
    const response = await post(workspace.app, "/mcp", bearer(asMia.secret), {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  test("a tool call with an MCP-Protocol-Version the server does not support gets 400 that lists the supported revisions", async () => {
    const { workspace, asMia } = await team();
    const response = await post(
      workspace.app,
      "/mcp",
      { ...bearer(asMia.secret), "mcp-protocol-version": "2026-07-28" },
      callWhoami,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `Bad Request: Unsupported protocol version: 2026-07-28 (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      },
      id: null,
    });
  });

  test("no answer carries an Mcp-Session-Id: not the initialize answer, a tool call answer, nor a refusal", async () => {
    const { workspace, asMia } = await team();
    const { app } = workspace;
    const answers = [
      await post(app, "/mcp", bearer(asMia.secret)),
      await post(app, "/mcp", bearer(asMia.secret), callWhoami),
      await post(app, "/mcp", {}),
      await post(app, "/mcp", {
        ...bearer(asMia.secret),
        origin: "https://elsewhere.example.test",
      }),
      await app.request("/mcp", { method: "GET" }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([
      200, 200, 401, 403, 405,
    ]);
    expect(
      answers.map((answer) => answer.headers.get("mcp-session-id")),
    ).toEqual([null, null, null, null, null]);
  });

  test("save_task over /mcp with a read-only personal token gets 403 with an insufficient_scope challenge for read and write before the tool runs, and creates nothing", async () => {
    const crew = await team();
    const readOnly = await personalToken(crew.workspace, crew.mia.credentials, [
      "read",
    ]);
    const response = await post(
      crew.workspace.app,
      "/mcp",
      bearer(readOnly.secret),
      {
        ...callWhoami,
        params: {
          name: "save_task",
          arguments: {
            projectId: crew.project.id,
            title: "Parse the fixtures",
          },
        },
      },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toBe(
      insufficientScopeChallenge,
    );
    expect(await response.json()).toMatchObject({
      type: problemType("forbidden"),
    });
    expect(await tasksOf(crew)).toEqual([]);
  });

  test("save_comment over /mcp with a token that holds tasks:write but not comments:write still answers isError with the API's forbidden problem", async () => {
    const crew = await team();
    const tasksOnly = await personalToken(
      crew.workspace,
      crew.mia.credentials,
      ["read", "tasks:write"],
    );
    const http = await overHttp(
      await listen(crew.workspace.app),
      tasksOnly.secret,
    );
    const created = TaskWriteResult.parse(
      (
        await call(http, "save_task", {
          projectId: crew.project.id,
          title: "Parse the fixtures",
        })
      ).structuredContent,
    );
    const refused = await call(http, "save_comment", {
      taskId: created.task.identifier,
      body: "Done",
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      type: problemType("forbidden"),
      status: 403,
    });
  });

  test("/mcp/readonly does not list save_task, and calling it there answers a tool-not-found error and creates nothing", async () => {
    const crew = await team();
    const http = await overHttp(
      await listen(crew.workspace.app),
      crew.asMia.secret,
      "/mcp/readonly",
    );
    const { tools } = await http.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain("save_task");
    const refused = await call(http, "save_task", {
      projectId: crew.project.id,
      title: "Parse the fixtures",
    });
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("Tool save_task not found"),
      },
    ]);
    expect(await tasksOf(crew)).toEqual([]);
  });

  test("a task created over /mcp is in the task's history as a change by the token's person", async () => {
    const crew = await team();
    const http = await overHttp(
      await listen(crew.workspace.app),
      crew.asMia.secret,
    );
    const created = TaskWriteResult.parse(
      (
        await call(http, "save_task", {
          projectId: crew.project.id,
          title: "Parse the fixtures",
        })
      ).structuredContent,
    );
    const timeline = await send(
      crew.workspace.app,
      "GET",
      `/api/v1/tasks/${created.task.identifier}/timeline`,
      { as: crew.workspace.admin },
    );
    expect(Timeline.parse(timeline.body).data).toMatchObject([
      { kind: "change", change: { actorId: crew.mia.id } },
    ]);
  });
});
