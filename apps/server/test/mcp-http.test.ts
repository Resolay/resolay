import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  type CallToolResult,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "@resolay/mcp";
import {
  Label,
  ListedTask,
  type McpEndpoint,
  Me,
  OutcomeUpdate,
  page,
  problemType,
  scopesHeldBy,
  sessionCookieName,
  TaskWriteResult,
  Timeline,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { describe, expect, inject, onTestFinished, test, vi } from "vitest";
import { mcpClientOptionsFromEnv } from "../../../packages/cli/src/mcp-client.ts";
import { base62Length, sha256 } from "../src/auth/secrets.ts";
import { listen, publicUrl, send, sendForm, type TestApp } from "./client.ts";
import {
  addAgentCreatedBy,
  addUser,
  adminId,
  agentToken,
  basicAuthorization,
  createProject,
  joinAsOwner,
  personalToken,
  setMember,
  setUpWorkspace,
} from "./fixtures.ts";
import { toolCall } from "./mcp-client.ts";
import { outcomes, result } from "./outcome-fixtures.ts";
import { newTask, person, readTask, statusIdOf } from "./task-fixtures.ts";

const legacyReadTools = [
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

const readTools = [
  ...legacyReadTools,
  "get_task_report",
  "list_events",
  "list_teams",
  "get_team",
  "list_outcomes",
  "get_outcome",
  "list_outcome_updates",
  "list_initiatives",
  "get_initiative",
  "list_initiative_tasks",
  "get_initiative_task",
  "list_initiative_outcomes",
  "get_initiative_outcome",
  "list_milestones",
  "get_milestone",
  "list_milestone_tasks",
  "get_milestone_task",
  "list_commitments",
  "get_commitment",
  "list_templates",
  "list_views",
];

const mcpEndpoints = ["/mcp", "/mcp/readonly"] as const;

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

const cliMain = inject("resolayCli");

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
  "/task/statusSince",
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

async function mcpRequestFixture() {
  const workspace = await setUpWorkspace();
  const token = await personalToken(workspace, workspace.admin, ["read"]);
  return { app: workspace.app, authorization: bearer(token.secret) };
}

const personScopes = ["read", "tasks:write", "comments:write"];

test.each([
  { RESOLAY_TOKEN: "fixture-token" },
  {
    RESOLAY_CLIENT_ID: "fixture-agent",
    RESOLAY_CLIENT_SECRET: "fixture-secret",
  },
])(
  "the stdio client options set the MCP header with credentials %j",
  (credentials) => {
    const options = mcpClientOptionsFromEnv({
      ...credentials,
      RESOLAY_URL: "https://resolay.example.test",
      RESOLAY_HEADERS: "ReSoLaY-ClIeNt=other,X-Fixture=value",
    });
    expect(options.headers).toEqual({
      "resolay-client": "mcp",
      "x-fixture": "value",
    });
  },
);

const missingId = "00000000-0000-7000-8000-000000000000";

type WriteTarget = { projectId: string; taskId: string };

async function taskOf({
  workspace,
  mia,
  project,
}: Pick<Team, "workspace" | "mia" | "project">): Promise<string> {
  const created = await send(workspace.app, "POST", "/api/v1/tasks", {
    as: mia.credentials,
    body: { projectId: project.id, title: "Parse the fixtures" },
  });
  expect(created.status).toBe(201);
  return TaskWriteResult.parse(created.body).task.identifier;
}

async function tasksOf({ workspace }: Team): Promise<ListedTask[]> {
  const sent = await send(workspace.app, "GET", "/api/v1/tasks", {
    as: workspace.admin,
  });
  return page(ListedTask).parse(sent.body).data;
}

describe("the MCP tools over Streamable HTTP", { timeout: 20_000 }, () => {
  test("stdio sends the MCP header and an admin key loses the admin and webhook scopes", async () => {
    const workspace = await setUpWorkspace();
    const { app, admin } = workspace;
    const key = await personalToken(workspace, admin, [
      ...scopesHeldBy("admin"),
    ]);
    const stdio = await connected(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliMain, "mcp"],
        env: { RESOLAY_URL: await listen(app), RESOLAY_TOKEN: key.secret },
        stderr: "pipe",
      }),
    );
    const me = await send(app, "GET", "/api/v1/me", { as: key });
    expect(me.body).toMatchObject({
      role: "admin",
      scopes: [...scopesHeldBy("admin")],
    });
    expect(await call(stdio, "whoami")).toMatchObject({
      structuredContent: { role: "admin", scopes: personScopes },
    });
  });

  test("save_task_label denies the workspace-admin override and allows a project admin", async () => {
    const { workspace, mia } = await team();
    const { app, admin } = workspace;
    const project = await createProject(workspace, mia.credentials, "OPS");
    const key = await personalToken(workspace, admin, [
      ...scopesHeldBy("admin"),
    ]);
    const fields = { name: "Review", color: "#82868e" };
    const created = await send(app, "POST", "/api/v1/labels", {
      as: mia.credentials,
      body: { ...fields, projectId: project.id },
    });
    expect(created.status).toBe(201);
    const { id } = Label.parse(created.body);
    const workspaceLabel = { ...fields, name: "Workspace review" };
    const edit = { name: "Reviewed" };

    for (const [args, status, type] of [
      [workspaceLabel, 403, "forbidden"],
      [{ id, ...edit }, 404, "not-found"],
    ] as const) {
      const response = await post(
        app,
        "/mcp",
        bearer(key.secret),
        toolCall("save_task_label", args),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        result: {
          isError: true,
          structuredContent: { status, type: problemType(type) },
        },
      });
    }
    expect(
      (
        await send(app, "POST", "/api/v1/labels", {
          as: key,
          body: workspaceLabel,
        })
      ).status,
    ).toBe(201);
    await joinAsOwner(workspace, project.key);
    expect(
      (
        await send(app, "PATCH", `/api/v1/labels/${id}`, {
          as: key,
          body: edit,
        })
      ).status,
    ).toBe(200);

    const me = await send(app, "GET", "/api/v1/me", { as: key });
    const actorId = Me.parse(me.body).id;
    await setMember(workspace, project.key, actorId, "admin", mia.credentials);
    const allowed = await post(
      app,
      "/mcp",
      bearer(key.secret),
      toolCall("save_task_label", { id, name: "Accepted" }),
    );
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject({
      result: { structuredContent: { id, name: "Accepted" } },
    });
  });

  test.each(mcpEndpoints)(
    "%s keeps the admin's real identity and reads only the projects and tasks the admin has joined",
    async (endpoint) => {
      const { workspace, mia } = await team();
      const { app, admin } = workspace;
      const project = await createProject(workspace, mia.credentials, "OPS");
      const hidden = await createProject(workspace, mia.credentials, "HID");
      await taskOf({ workspace, mia, project: hidden });
      const taskId = await taskOf({ workspace, mia, project });
      await setMember(
        workspace,
        project.key,
        await adminId(workspace),
        "member",
        mia.credentials,
      );
      const key = await personalToken(workspace, admin, [
        ...scopesHeldBy("admin"),
      ]);
      const whoami = await post(app, endpoint, bearer(key.secret), callWhoami);
      expect(whoami.status).toBe(200);
      const { result } = (await whoami.json()) as { result: CallToolResult };
      const identity = Me.parse(result.structuredContent);
      expect(identity).toMatchObject({ role: "admin", scopes: personScopes });
      expect(identity.projects).toContainEqual(
        expect.objectContaining({ id: project.id }),
      );
      expect(identity.projects).not.toContainEqual(
        expect.objectContaining({ id: hidden.id }),
      );

      const comparisons = [
        [
          "list_projects",
          {},
          "/api/v1/projects",
          { id: project.id, myRole: "member" },
        ],
        ["list_tasks", {}, "/api/v1/tasks", { identifier: taskId }],
        [
          "get_user",
          { query: identity.id },
          `/api/v1/actors/${identity.id}`,
          null,
        ],
      ] as const;
      for (const [tool, args, path, expectedRow] of comparisons) {
        const rest = await send(app, "GET", path, {
          as: key,
          mcpEndpoint: endpoint,
        });
        expect(rest.status).toBe(200);
        expect(rest.text).not.toContain(hidden.id);
        if (expectedRow) {
          expect(rest.body).toMatchObject({
            data: expect.arrayContaining([
              expect.objectContaining(expectedRow),
            ]),
          });
        }
        const mcp = await post(
          app,
          endpoint,
          bearer(key.secret),
          toolCall(tool, args),
        );
        expect(mcp.status).toBe(200);
        expect(await mcp.json()).toMatchObject({
          result: { structuredContent: rest.body },
        });
      }
    },
  );

  test("an admin's MCP client saves tasks and comments in a project only after the admin joins it", async () => {
    const { workspace, mia } = await team();
    const { app, admin } = workspace;
    const project = await createProject(workspace, mia.credentials, "OPS");
    const key = await personalToken(workspace, admin, [
      ...scopesHeldBy("admin"),
    ]);
    const save = () =>
      post(
        app,
        "/mcp",
        bearer(key.secret),
        toolCall("save_task", {
          projectId: project.id,
          title: "Review the plan",
        }),
      );
    expect(await (await save()).json()).toMatchObject({
      result: {
        isError: true,
        structuredContent: { status: 404, type: problemType("not-found") },
      },
    });
    await setMember(
      workspace,
      project.key,
      await adminId(workspace),
      "member",
      mia.credentials,
    );
    const saved = await save();
    expect(saved.status).toBe(200);
    const { result } = (await saved.json()) as { result: CallToolResult };
    const { task } = TaskWriteResult.parse(result.structuredContent);
    expect(task).toMatchObject({
      projectId: project.id,
      title: "Review the plan",
    });

    const comment = await post(
      app,
      "/mcp",
      bearer(key.secret),
      toolCall("save_comment", {
        taskId: task.identifier,
        body: "Reviewed",
      }),
    );
    expect(comment.status).toBe(200);
    expect(await comment.json()).toMatchObject({
      result: { structuredContent: { body: "Reviewed" } },
    });
  });

  test("the report tool sends one scoped read over stdio and HTTP and filters the same rows locally", async () => {
    const workspace = await setUpWorkspace();
    const reader = await addUser(workspace, "reader");
    const project = await createProject(workspace, reader.credentials, "ENG");
    const key = await personalToken(workspace, reader.credentials, ["read"]);
    await joinAsOwner(workspace, project.key);
    const statusId = await statusIdOf(workspace, "ENG", "completed");
    const task = await newTask(workspace, reader.credentials, {
      title: "Published",
      projectId: project.id,
      statusId,
    });
    await newTask(workspace, workspace.admin, {
      title: "Released",
      projectId: project.id,
      statusId,
    });
    const quiet = await newTask(workspace, workspace.admin, {
      title: "Later",
      projectId: project.id,
    });
    await workspace.pool.query(
      "update task set updated_at=now()-interval '1 day',created_at=now()-interval '1 day' where id=$1",
      [quiet.id],
    );
    const saved = await send(workspace.app, "POST", "/api/v1/views", {
      as: reader.credentials,
      body: { teamId: project.id, name: "My report", shared: false },
    });
    expect(saved.status, saved.text).toBe(201);
    const { id: view } = saved.body as { id: string };
    const since = new Date(Date.now() - 60000)
      .toISOString()
      .replace("Z", "+00:00");
    const urlPath = "/api/v1/activity/tasks";
    const observed = vi.spyOn(workspace.app, "fetch");
    const url = await listen(workspace.app);
    const stdio = await connected(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliMain, "mcp"],
        env: { RESOLAY_URL: url, RESOLAY_TOKEN: key.secret },
        stderr: "pipe",
      }),
    );
    const args = {
      since,
      joined: false,
      view,
      outcome: "completed",
      by: reader.id,
    };
    const name = "get_task_report";
    for (const client of [
      stdio,
      await overHttp(url, key.secret),
      await overHttp(url, key.secret, "/mcp/readonly"),
    ]) {
      observed.mockClear();
      const result = await call(client, name, args);
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      const reads = observed.mock.calls
        .map(([req]) => req)
        .filter((r) => r.method === "GET" && r.url.includes("/api/v1/"));
      expect(reads.map((r) => new URL(r.url).pathname)).toEqual([urlPath]);
      expect(
        reads.map((r) => new URL(r.url).searchParams.has("includeQuiet")),
      ).toEqual([false]);
      const body = result.structuredContent;
      expect(body).toMatchObject({
        since,
        joined: false,
        view: { id: view, name: "My report", version: 1 },
        asOf: expect.any(String),
        notice: expect.stringContaining("Approximate"),
        quietOpen: 0,
        counts: { open: 0, completed: 1, canceled: 0 },
      });
      expect(body?.rows).toEqual([
        {
          identifier: task.identifier,
          outcome: "completed",
          closer: { id: reader.id, kind: "human", name: "reader" },
          openMs: 0,
          agentMs: 0,
          waitMs: 0,
        },
      ]);
      expect(result.content).toEqual([
        { type: "text", text: JSON.stringify(body) },
      ]);
      for (const [outcome, includeQuiet] of [
        ["open", false],
        ["open", true],
        ["closed", true],
        ["all", true],
      ] as const) {
        observed.mockClear();
        const match = await call(client, name, {
          since,
          joined: false,
          view,
          outcome,
          includeQuiet,
        });
        expect(
          observed.mock.calls
            .map(([req]) => new URL(req.url))
            .filter((read) => read.pathname === urlPath)
            .map((read) => read.searchParams.get("includeQuiet")),
        ).toEqual([includeQuiet ? "true" : null]);
        const open = outcome === "closed" ? 0 : 1;
        expect(match.structuredContent).toMatchObject({
          quietOpen: includeQuiet ? 0 : open,
          counts: { open, completed: outcome === "open" ? 0 : 2, canceled: 0 },
        });
        const rows = match.structuredContent?.rows as { identifier: string }[];
        expect(rows).toHaveLength(
          (outcome === "open" ? 0 : 2) + (includeQuiet ? open : 0),
        );
        expect(
          rows.filter((r) => r.identifier === quiet.identifier),
        ).toHaveLength(includeQuiet ? open : 0);
      }
      expect((await call(client, name, { ...args, after: 0 })).isError).toBe(
        true,
      );
      expect(
        (await call(client, name, { ...args, outcome: "open" })).isError,
      ).toBe(true);
    }
    const unsupported = {
      type: problemType("validation"),
      title: "Request validation failed",
      status: 400,
      errors: [{ in: "query", pointer: "", detail: "Unrecognized query key." }],
    };
    observed.mockResolvedValueOnce(
      Response.json(unsupported, {
        status: 400,
        headers: { "Content-Type": "application/problem+json" },
      }),
    );
    expect(
      await call(stdio, name, { since, includeQuiet: true }),
    ).toMatchObject({ isError: true, structuredContent: unsupported });
  });

  test("/mcp lists the same tools with the same input schemas as resolay mcp over stdio", async () => {
    const { workspace, asMia } = await team();
    const url = await listen(workspace.app);
    const stdio = await connected(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliMain, "mcp"],
        env: { RESOLAY_URL: url, RESOLAY_TOKEN: asMia.secret },
        stderr: "pipe",
      }),
    );
    const http = await overHttp(url, asMia.secret);
    const { tools } = await stdio.listTools();
    expect(tools).toHaveLength(52);
    expect((await http.listTools()).tools).toEqual(tools);
  });

  test.each(["save_view", "save_workspace_view"])(
    "%s saves the same view over stdio and HTTP, and nothing over /mcp/readonly",
    async (tool) => {
      const { workspace, project, asMia } = await team();
      const url = await listen(workspace.app);
      const stdio = await connected(
        new StdioClientTransport({
          command: process.execPath,
          args: [cliMain, "mcp"],
          env: { RESOLAY_URL: url, RESOLAY_TOKEN: asMia.secret },
          stderr: "pipe",
        }),
      );
      const inTeam = tool === "save_view";
      const input = { name: "Open", ...(inTeam && { teamId: project.id }) };
      const results: unknown[] = [];
      for (const mcp of [stdio, await overHttp(url, asMia.secret)]) {
        const created = await call(mcp, tool, input);
        expect(created.isError, JSON.stringify(created.content)).toBeFalsy();
        const renamed = await call(mcp, tool, {
          id: created.structuredContent?.id,
          version: 1,
          name: "Ready",
        });
        expect(renamed.structuredContent).toMatchObject({
          name: "Ready",
          version: 2,
        });
        results.push(renamed.structuredContent);
      }
      expect(["/id", "/createdAt", "/updatedAt"]).toEqual(
        expect.arrayContaining(differingFields(results[0], results[1])),
      );
      const readOnly = await overHttp(url, asMia.secret, "/mcp/readonly");
      const refused = await call(readOnly, tool, input);
      expect(refused.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(`Tool ${tool} not found`),
        },
      ]);
      const scope = inTeam ? {} : { scope: "workspace" };
      const list = await call(readOnly, "list_views", scope);
      expect(list.structuredContent?.data).toHaveLength(2);
    },
  );

  test("/mcp/readonly keeps legacy read tools and lists Team and Project reads", async () => {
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
    expect(tools.map((tool) => tool.name)).not.toContain("save_outcome");
    expect(tools.map((tool) => tool.name)).not.toContain("save_outcome_update");
  });

  test("Project tools work over HTTP and read-only exposes the caller's Project", async () => {
    const { workspace, asMia, mia, project } = await team();
    const other = await createProject(workspace, workspace.admin, "OPS");
    await setMember(workspace, other.key, mia.id);
    const otherOutcome = result(
      await outcomes(workspace, workspace.admin).create({
        name: "Other",
        leadTeamId: other.id,
      }),
      201,
    );
    const url = await listen(workspace.app);
    const http = await overHttp(url, asMia.secret);
    const readOnly = await overHttp(url, asMia.secret, "/mcp/readonly");
    const created = await call(http, "save_outcome", {
      name: "Delivery",
      leadTeamId: project.id,
    });
    expect(created.isError).toBeFalsy();
    const item = created.structuredContent as { id: string; version: number };
    expect(
      (await call(readOnly, "get_outcome", { id: item.id })).structuredContent,
    ).toEqual(created.structuredContent);
    expect(
      (await call(readOnly, "list_outcomes", { team: project.key }))
        .structuredContent,
    ).toMatchObject({ data: [created.structuredContent] });
    const all = (await call(readOnly, "list_outcomes")).structuredContent as {
      data: { id: string }[];
    };
    expect(all.data.map(({ id }) => id)).toContain(otherOutcome.id);
    expect(
      (
        await call(readOnly, "save_outcome", {
          id: item.id,
          version: item.version,
          name: "Refused",
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await call(http, "save_outcome", {
          id: item.id,
          version: item.version,
          name: "Updated",
        })
      ).structuredContent,
    ).toMatchObject({ name: "Updated" });
    expect(
      (
        await call(http, "save_outcome", {
          id: item.id,
          version: item.version,
          name: "Stale",
        })
      ).structuredContent,
    ).toMatchObject({ status: 412 });
  });

  test("an agent can post, retry, and edit a Project update over MCP, with reads available on a read-only connection", async () => {
    const { workspace, project, mia } = await team();
    const { app, admin } = workspace;
    const { id: outcomeId } = result(
      await outcomes(workspace, admin).create({
        name: "Delivery",
        leadTeamId: project.id,
      }),
      201,
    );
    const agent = await addAgentCreatedBy(workspace, mia, "reporter");
    const reader = await addAgentCreatedBy(workspace, mia, "reader");
    for (const actor of [agent, reader])
      await setMember(workspace, project.key, actor.id);
    const writer = await agentToken(workspace, agent, ["tasks:write"]);
    const read = await agentToken(workspace, reader, ["read"]);
    const url = await listen(app);
    const mcp = await overHttp(url, writer.secret);
    const readOnly = await overHttp(url, read.secret, "/mcp/readonly");
    const readMcp = await overHttp(url, read.secret);
    const args = {
      outcomeId,
      health: "onTrack",
      body: "The draft is ready.",
      idempotencyKey: "draft-ready",
    };
    const save = "save_outcome_update";
    const feed = "list_outcome_updates";
    const denied = await post(
      app,
      "/mcp",
      bearer(read.secret),
      toolCall(save, args),
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toBe(
      insufficientScopeChallenge,
    );
    expect(await call(readOnly, save, args)).toMatchObject({ isError: true });
    const response = await call(mcp, save, args);
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
    const original = OutcomeUpdate.parse(response.structuredContent);
    expect(original).toMatchObject({
      outcomeId,
      authorId: agent.id,
      body: args.body,
      health: args.health,
      version: 1,
    });
    expect
      .soft((await call(mcp, save, args)).structuredContent)
      .toEqual(original);
    expect
      .soft((await call(readMcp, feed, { outcomeId })).structuredContent)
      .toEqual({
        data: [original],
        nextCursor: null,
      });
    const edit = await call(mcp, save, {
      outcomeId,
      updateId: original.id,
      version: original.version,
      health: "atRisk",
    });
    expect(edit.isError, JSON.stringify(edit.content)).toBeFalsy();
    const edited = OutcomeUpdate.parse(edit.structuredContent);
    expect(edited).toMatchObject({
      id: original.id,
      body: original.body,
      health: "atRisk",
      version: 2,
    });
    const newer = OutcomeUpdate.parse(
      (
        await call(mcp, save, {
          outcomeId,
          health: "onTrack",
          body: "Review has started.",
        })
      ).structuredContent,
    );
    const first = page(OutcomeUpdate).parse(
      (await call(readOnly, feed, { outcomeId, limit: 1 })).structuredContent,
    );
    expect(first.data).toEqual([newer]);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(
      (
        await call(readOnly, feed, {
          outcomeId,
          limit: 1,
          cursor: first.nextCursor,
        })
      ).structuredContent,
    ).toEqual({ data: [edited], nextCursor: null });
    const latestUpdate = {
      id: newer.id,
      health: newer.health,
      createdAt: newer.createdAt,
    };
    expect(
      (await call(readOnly, "get_outcome", { id: outcomeId }))
        .structuredContent,
    ).toMatchObject({ latestUpdate });
    expect(
      (await call(readOnly, "list_outcomes", { team: project.key }))
        .structuredContent,
    ).toMatchObject({ data: [{ id: outcomeId, latestUpdate }] });
  });

  test("Project update tools return the REST answers for hidden, archived, stale, and other authors' updates", async () => {
    const { workspace, project, mia } = await team();
    const { app, admin } = workspace;
    const hidden = await createProject(workspace, admin, "OPS");
    const projects = outcomes(workspace, admin);
    const create = async (leadTeamId: string) =>
      result(await projects.create({ name: "Delivery", leadTeamId }), 201).id;
    const outcomeId = await create(project.id);
    const hiddenId = await create(hidden.id);
    const agent = await addAgentCreatedBy(workspace, mia, "reporter");
    await setMember(workspace, project.key, agent.id);
    const as = await agentToken(workspace, agent, ["read", "tasks:write"]);
    const mcp = await overHttp(await listen(app), as.secret);
    const body = { health: "onTrack", body: "Review has started." };
    const path = `/api/v1/outcomes/${outcomeId}/updates`;
    const own = OutcomeUpdate.parse(
      (await send(app, "POST", path, { as, body })).body,
    );
    const other = OutcomeUpdate.parse(
      (await send(app, "POST", path, { as: admin, body })).body,
    );
    const editBody = { health: "atRisk" };
    const edit = async (item: typeof own, version: number, status: number) => {
      const rest = await send(app, "PATCH", `${path}/${item.id}`, {
        as,
        mcpEndpoint: "/mcp",
        body: editBody,
        headers: { "If-Match": `"${version}"` },
      });
      expect(rest.status, rest.text).toBe(status);
      expect(
        await call(mcp, "save_outcome_update", {
          outcomeId,
          updateId: item.id,
          version,
          ...editBody,
        }),
      ).toMatchObject({ isError: true, structuredContent: rest.body });
    };
    const editOwn = await send(app, "PATCH", `${path}/${own.id}`, {
      as,
      body: editBody,
      headers: { "If-Match": `"${own.version}"` },
    });
    expect(editOwn.status).toBe(200);
    await edit(own, own.version, 412);
    await edit(other, other.version, 403);
    result(await projects.archive(outcomeId));
    await edit(own, own.version + 1, 422);
    for (const [id, listStatus, saveStatus] of [
      [hiddenId, 404, 404],
      [outcomeId, 200, 422],
    ] as const) {
      const feedPath = `/api/v1/outcomes/${id}/updates`;
      const rest = await send(app, "GET", feedPath, {
        as,
        mcpEndpoint: "/mcp",
      });
      expect(rest.status).toBe(listStatus);
      const listed = await call(mcp, "list_outcome_updates", { outcomeId: id });
      expect(listed.structuredContent).toEqual(rest.body);
      expect(Boolean(listed.isError)).toBe(listStatus !== 200);
      const denied = await send(app, "POST", feedPath, {
        as,
        body,
        mcpEndpoint: "/mcp",
      });
      expect(denied.status).toBe(saveStatus);
      expect(
        await call(mcp, "save_outcome_update", { outcomeId: id, ...body }),
      ).toMatchObject({ isError: true, structuredContent: denied.body });
    }
  });

  test("workspace admins over MCP see only their teams and cannot change a hidden lead team", async () => {
    const { workspace, project, mia } = await team();
    const hidden = await createProject(workspace, mia.credentials, "OPS");
    await setMember(workspace, project.key, await adminId(workspace));
    const shared = result(
      await outcomes(workspace, mia.credentials).create({
        name: "Shared",
        leadTeamId: hidden.id,
        teamIds: [project.id],
      }),
      201,
    );
    await newTask(workspace, workspace.admin, {
      projectId: project.id,
      outcomeId: shared.id,
      title: "Visible",
      statusId: await statusIdOf(workspace, project.key, "started"),
    });
    await newTask(workspace, mia.credentials, {
      projectId: hidden.id,
      outcomeId: shared.id,
      title: "Hidden",
      statusId: await statusIdOf(
        workspace,
        hidden.key,
        "completed",
        mia.credentials,
      ),
    });
    const token = await personalToken(workspace, workspace.admin, [
      ...scopesHeldBy("admin"),
    ]);
    const url = await listen(workspace.app);
    for (const endpoint of mcpEndpoints) {
      const client = await overHttp(url, token.secret, endpoint);
      for (const [tool, args, path] of [
        ["list_outcomes", {}, "/api/v1/outcomes"],
        ["get_outcome", { id: shared.id }, `/api/v1/outcomes/${shared.id}`],
      ] as const) {
        const rest = await send(workspace.app, "GET", path, {
          as: token,
          mcpEndpoint: endpoint,
        });
        expect(rest.status).toBe(200);
        const response = await call(client, tool, args);
        expect(response.structuredContent).toEqual(rest.body);
        const item = (
          tool === "list_outcomes"
            ? (rest.body as { data: unknown[] }).data[0]
            : rest.body
        ) as {
          teams: { id: string }[];
          leadTeamId: unknown;
          taskCounts: Record<string, number>;
          progress: number;
        };
        expect(item.teams.map(({ id }) => id)).toEqual([project.id]);
        expect(item.leadTeamId).toBeNull();
        expect(Object.values(item.taskCounts).reduce((a, b) => a + b, 0)).toBe(
          1,
        );
        expect(item.progress).toBe(0.25);
      }
      if (endpoint === "/mcp") {
        const rest = await send(
          workspace.app,
          "PATCH",
          `/api/v1/outcomes/${shared.id}`,
          {
            as: token,
            mcpEndpoint: endpoint,
            body: { leadTeamId: project.id },
            headers: { "If-Match": `"${shared.version}"` },
          },
        );
        expect(rest.status).toBe(403);
        const refused = await call(client, "save_outcome", {
          id: shared.id,
          version: shared.version,
          leadTeamId: project.id,
        });
        expect(refused.isError).toBe(true);
        expect(refused.structuredContent).toEqual(rest.body);
      }
    }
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
      for (const result of [overMcp, inProcess]) {
        expect(result.content).toEqual([
          { type: "text", text: JSON.stringify(result.structuredContent) },
        ]);
      }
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

  test("save_task links duplicates and get_task follows both directions", async () => {
    const { workspace, asMia, project } = await team();
    const client = await overHttp(await listen(workspace.app), asMia.secret);
    const create = async (title: string) =>
      TaskWriteResult.parse(
        (await call(client, "save_task", { teamId: project.id, title }))
          .structuredContent,
      ).task;
    const original = await create("Add export");
    const copy = await create("Export files");
    const id = copy.identifier;
    const mark = await call(client, "save_task", {
      id,
      duplicateOf: original.identifier,
      ifMatch: 1,
      idempotencyKey: "export",
    });
    expect(mark.isError).toBeFalsy();
    expect(
      (await call(client, "get_task", { id })).structuredContent,
    ).toMatchObject({ duplicateOf: original.identifier });
    expect(
      (await call(client, "get_task", { id: original.id })).structuredContent,
    ).toMatchObject({ duplicates: [id] });
    for (const compact of [true, false]) {
      const result = await call(client, "list_tasks", { compact });
      const page = result.structuredContent as {
        data: { identifier: string }[];
      };
      const row = page.data.find((t) => t.identifier === id);
      if (compact) expect(row).not.toHaveProperty("duplicateOf");
      else expect(row).toHaveProperty("duplicateOf", original.identifier);
    }
    expect(
      (await call(client, "save_task", { id, duplicateOf: null, ifMatch: 2 }))
        .isError,
    ).toBeFalsy();
    expect(
      (await call(client, "get_task", { id })).structuredContent,
    ).toMatchObject({ duplicateOf: null, statusId: copy.statusId });
  });

  test("save_task edits related tasks and get_task returns visible summaries", async () => {
    const { workspace, asMia, project } = await team();
    const client = await overHttp(await listen(workspace.app), asMia.secret);
    const create = async (title: string) =>
      TaskWriteResult.parse(
        (await call(client, "save_task", { teamId: project.id, title }))
          .structuredContent,
      ).task;
    const first = await create("First");
    const second = await create("Second");
    const added = await call(client, "save_task", {
      id: first.identifier,
      related: [second.identifier],
      ifMatch: 1,
      idempotencyKey: "relate-1",
    });
    expect(added.isError).toBeFalsy();
    expect(
      (await call(client, "get_task", { id: first.identifier }))
        .structuredContent,
    ).toMatchObject({
      related: [
        expect.objectContaining({
          id: second.id,
          identifier: second.identifier,
          teamId: project.id,
        }),
      ],
    });
    expect(
      (await call(client, "get_task", { id: second.id })).structuredContent,
    ).toMatchObject({
      related: [
        expect.objectContaining({
          id: first.id,
          identifier: first.identifier,
          teamId: project.id,
        }),
      ],
    });
    const removed = await call(client, "save_task", {
      id: second.identifier,
      removeRelated: [first.identifier],
      ifMatch: 1,
    });
    expect(removed.isError).toBeFalsy();
    expect(
      (await call(client, "get_task", { id: first.id })).structuredContent,
    ).toMatchObject({ related: [] });
  });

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

  test.each(
    mcpEndpoints.flatMap((endpoint) =>
      [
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
      ].map((credential) => ({ endpoint, ...credential })),
    ),
  )(
    '$credential on $endpoint gets 401 with error="invalid_token" in the challenge',
    async ({ endpoint, secret }) => {
      const crew = await team();
      const response = await post(
        crew.workspace.app,
        endpoint,
        bearer(await secret(crew)),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(
        `${mcpChallenge[endpoint]}, error="invalid_token"`,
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

  test.each(
    mcpEndpoints.flatMap((endpoint) =>
      ["bearer ", "BEARER ", "Bearer   "].map((prefix) => ({
        endpoint,
        prefix,
      })),
    ),
  )(
    "the Authorization prefix $prefix is accepted on $endpoint and /api/v1",
    async ({ endpoint, prefix }) => {
      const { workspace, mia, asMia } = await team();
      const headers = { authorization: `${prefix}${asMia.secret}` };
      const api = await workspace.app.request("/api/v1/me", { headers });
      expect(api.status).toBe(200);
      const identity: unknown = await api.json();
      const mcp = await post(workspace.app, endpoint, headers, callWhoami);
      expect(mcp.status).toBe(200);
      expect(identity).toMatchObject({ id: mia.id });
      expect(await mcp.json()).toMatchObject({
        id: callWhoami.id,
        result: { structuredContent: identity },
      });
    },
  );

  test.each(
    mcpEndpoints.flatMap((endpoint) =>
      [
        { reason: "no token", header: () => "Bearer" },
        {
          reason: "another scheme",
          header: (secret: string) => `Basic ${secret}`,
        },
        {
          reason: "a tab after the scheme",
          header: (secret: string) => `Bearer\t${secret}`,
        },
        {
          reason: "a tab inside the token",
          header: (secret: string) =>
            `Bearer ${secret.slice(0, 8)}\t${secret.slice(8)}`,
        },
      ].map((case_) => ({ endpoint, ...case_ })),
    ),
  )(
    "Authorization with $reason gets 401 on $endpoint and /api/v1",
    async ({ endpoint, header }) => {
      const { workspace, asMia } = await team();
      const headers = { authorization: header(asMia.secret) };
      const api = await workspace.app.request("/api/v1/me", { headers });
      expect(api.status).toBe(401);
      const mcp = await post(workspace.app, endpoint, headers);
      expect(mcp.status).toBe(401);
      expect(mcp.headers.get("www-authenticate")).toBe(
        `${mcpChallenge[endpoint]}, error="invalid_token"`,
      );
    },
  );

  describe.each(mcpEndpoints)("%s Origin checks", (endpoint) => {
    test.each(["https://elsewhere.example.test", `${publicUrl.origin}:8443`])(
      "an Origin of %s gets 403 even with a valid token, with no CORS header",
      async (origin) => {
        const { app, authorization } = await mcpRequestFixture();
        const response = await post(app, endpoint, {
          ...authorization,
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

    test.each(["GET", "DELETE"])(
      "%s with a foreign Origin gets 403 before method or credential checks",
      async (method) => {
        const { app } = await setUpWorkspace();
        const response = await app.request(endpoint, {
          method,
          headers: { origin: "https://elsewhere.example.test" },
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          type: problemType("origin-mismatch"),
        });
      },
    );
  });

  test.each(["/mcp", "/mcp/readonly"])(
    "HEAD %s gets 405 with Allow: POST and no body",
    async (endpoint) => {
      const { workspace } = await team();
      const response = await workspace.app.request(endpoint, {
        method: "HEAD",
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.body).toBeNull();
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

  test.each(mcpEndpoints)(
    "the %s MCP transport is closed even if connecting it fails",
    async (endpoint) => {
      const { workspace, asMia } = await team();
      workspace.app.onError(() => new Response(null, { status: 500 }));
      const transport = WebStandardStreamableHTTPServerTransport.prototype;
      const start = vi
        .spyOn(transport, "start")
        .mockRejectedValue(new Error("Start failed"));
      const close = vi.spyOn(transport, "close");
      onTestFinished(() => {
        start.mockRestore();
        close.mockRestore();
      });
      const response = await post(
        workspace.app,
        endpoint,
        bearer(asMia.secret),
      );
      expect(response.status).toBe(500);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  describe.each(mcpEndpoints)("%s POST request handling", (endpoint) => {
    test("invalid UTF-8 in a JSON string gets 400 with a JSON-RPC parse error", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const message = JSON.stringify(initialize).replace('"test"', '"\u00ff"');
      const response = await app.request(endpoint, {
        method: "POST",
        headers: {
          ...authorization,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: Buffer.from(message, "latin1"),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error: Invalid JSON" },
        id: null,
      });
    });

    test("aborting a partially read body cancels the reader and skips the MCP request", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const abort = new AbortController();
      const cancel = vi.fn();
      let sentMessage = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!sentMessage) {
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify(initialize)),
              );
              sentMessage = true;
              return;
            }
            abort.abort();
            if (cancel.mock.calls.length === 0) controller.close();
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      const response = await app.request(endpoint, {
        method: "POST",
        headers: {
          ...authorization,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body,
        duplex: "half",
        signal: abort.signal,
      });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(abort.signal.reason);
      expect(body.locked).toBe(false);
      expect(response.status).toBe(400);
    });

    test("a POST that does not accept both application/json and text/event-stream gets 406, even with a body that is not JSON", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const response = await app.request(endpoint, {
        method: "POST",
        headers: {
          ...authorization,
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

    test("POST accepts valid weighted ranges alongside a range with an invalid weight", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const response = await post(app, endpoint, {
        ...authorization,
        accept:
          'application/json;q=bogus, Application/JSON \t; \tprofile="v1, v2; note=\\"quoted\\" and \\\\ path" \t; q=1.\t, TEXT/Event-Stream; Q=0.001 \t',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: initialize.id,
        result: { serverInfo: { name: "resolay" } },
      });
    });

    test.each([
      {
        reason: "application/json with zero quality",
        accept: "application/json;q=0, text/event-stream",
      },
      {
        reason: "text/event-stream with zero quality",
        accept: "application/json, text/event-stream; Q=0.000, */*",
      },
      {
        reason: "application/json-seq in place of application/json",
        accept: "application/json-seq, text/event-stream",
      },
      {
        reason: "application/json only inside a quoted parameter",
        accept: 'text/event-stream; profile="v1, application/json, v2"',
      },
      {
        reason: "duplicate q parameters",
        accept: "application/json;q=0;q=1, text/event-stream",
      },
      {
        reason: "a second q parameter with a different case",
        accept: "application/json;q=1;Q=0, text/event-stream",
      },
      {
        reason: "a q parameter with a different case before q",
        accept: "application/json;Q=1;q=0, text/event-stream",
      },
      {
        reason: "a malformed parameter value containing apparent media ranges",
        accept: 'text/event-stream; profile=="v1, application/json, v2"',
      },
      {
        reason:
          "a malformed parameter value with an escaped quote before an apparent media range",
        accept: 'text/event-stream; profile=="v1\\", application/json, v2"',
      },
      {
        reason: "a control character in a quoted parameter",
        accept: 'application/json; profile="v1\u007f", text/event-stream',
      },
      {
        reason: "a type token containing whitespace",
        accept: "application/ json, text/event-stream",
      },
      {
        reason: "a parameter without an equals sign",
        accept: "application/json; profile, text/event-stream",
      },
      {
        reason: "an empty parameter value",
        accept: "application/json; profile=, text/event-stream",
      },
      {
        reason: "an unterminated quoted parameter",
        accept: 'application/json; profile="v1, text/event-stream',
      },
      {
        reason: "wildcards in place of the required media types",
        accept: "application/*, text/*, */*",
      },
    ])("POST gets 406 with $reason in Accept", async ({ accept }) => {
      const { app, authorization } = await mcpRequestFixture();
      const response = await post(app, endpoint, {
        ...authorization,
        accept,
      });
      expect(response.status).toBe(406);
    });

    test.each(["bogus", "", "2", "1.001", "0.1234", ".5", '"0.5"'])(
      "POST gets 406 when a required media range has the invalid quality value %j",
      async (quality) => {
        const { app, authorization } = await mcpRequestFixture();
        const response = await post(app, endpoint, {
          ...authorization,
          accept: `application/json, text/event-stream;Q=${quality}`,
        });
        expect(response.status).toBe(406);
      },
    );

    test("an oversized Content-Length gets 413 before the request body is accessed", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const pull = vi.fn(
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          controller.close();
        },
      );
      const body = new ReadableStream({ pull }, { highWaterMark: 0 });
      const request = new Request(
        new URL(endpoint, "https://resolay.example.test"),
        {
          method: "POST",
          headers: {
            ...authorization,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "content-length": String(maxBodyBytes + 1),
          },
          body,
          duplex: "half",
        },
      );
      const accessBody = vi.spyOn(request, "body", "get");
      const response = await app.request(request);

      expect(response.status).toBe(413);
      expect(accessBody).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();
    });

    test("the rebuilt request normalizes Accept and preserves protocol and session headers", async () => {
      const { app, authorization } = await mcpRequestFixture();
      const abort = new AbortController();
      const request = new Request(
        new URL(`${endpoint}?client=test`, "https://resolay.example.test"),
        {
          method: "POST",
          headers: {
            ...authorization,
            accept: "Application/JSON; q=0.7, TEXT/EVENT-STREAM; Q=0.2",
            "content-type": "application/json",
            "user-agent": "test",
            "MCP-Protocol-Version": LATEST_PROTOCOL_VERSION,
            "Mcp-Session-Id": "session-from-client",
          },
          body: JSON.stringify(initialize),
          signal: abort.signal,
        },
      );
      const handleRequest = vi.spyOn(
        WebStandardStreamableHTTPServerTransport.prototype,
        "handleRequest",
      );
      onTestFinished(() => handleRequest.mockRestore());
      const response = await app.request(request);
      expect(response.status).toBe(200);
      expect(handleRequest).toHaveBeenCalledTimes(1);
      abort.abort();

      const [forwarded] = handleRequest.mock.calls[0] ?? [];
      expect(forwarded).toMatchObject({
        method: request.method,
        url: request.url,
      });
      expect(
        [...(forwarded?.headers ?? [])].filter(([name]) => name !== "accept"),
      ).toEqual([...request.headers].filter(([name]) => name !== "accept"));
      expect(forwarded?.headers.get("accept")).toBe(
        "application/json, text/event-stream",
      );
      expect(forwarded?.headers.get("mcp-protocol-version")).toBe(
        LATEST_PROTOCOL_VERSION,
      );
      expect(forwarded?.headers.get("mcp-session-id")).toBe(
        "session-from-client",
      );
      expect(forwarded?.signal.aborted).toBe(false);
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

  test("save_comment over /mcp with a comments:write-only personal token posts the comment, and save_task with that token gets 403 with an insufficient_scope challenge before the tool runs and creates nothing", async () => {
    const crew = await team();
    const taskId = await taskOf(crew);
    const commentsOnly = await personalToken(
      crew.workspace,
      crew.mia.credentials,
      ["comments:write"],
    );
    const commented = await post(
      crew.workspace.app,
      "/mcp",
      bearer(commentsOnly.secret),
      toolCall("save_comment", { taskId, body: "Done" }),
    );
    expect(commented.status).toBe(200);
    expect(await commented.json()).toMatchObject({
      result: { structuredContent: { body: "Done" } },
    });
    const refused = await post(
      crew.workspace.app,
      "/mcp",
      bearer(commentsOnly.secret),
      toolCall("save_task", {
        projectId: crew.project.id,
        title: "Parse the fixtures again",
      }),
    );
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBe(
      insufficientScopeChallenge,
    );
    expect((await tasksOf(crew)).map((task) => task.identifier)).toEqual([
      taskId,
    ]);
  });

  test("save_comment over /mcp with a token that holds tasks:write but not comments:write gets 403 with an insufficient_scope challenge before the tool runs, and posts nothing", async () => {
    const crew = await team();
    const taskId = await taskOf(crew);
    const tasksOnly = await personalToken(
      crew.workspace,
      crew.mia.credentials,
      ["read", "tasks:write"],
    );
    const refused = await post(
      crew.workspace.app,
      "/mcp",
      bearer(tasksOnly.secret),
      toolCall("save_comment", { taskId, body: "Done" }),
    );
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBe(
      insufficientScopeChallenge,
    );
    const comments = await send(
      crew.workspace.app,
      "GET",
      `/api/v1/tasks/${taskId}/comments`,
      { as: crew.workspace.admin },
    );
    expect(comments.body).toMatchObject({ data: [] });
  });

  test.each([
    {
      tool: "save_task",
      scope: "tasks:write",
      args: ({ projectId }: WriteTarget) => ({
        projectId,
        title: "Parse the fixtures again",
      }),
      result: {
        structuredContent: { task: { title: "Parse the fixtures again" } },
      },
    },
    {
      tool: "save_outcome",
      scope: "tasks:write",
      args: ({ projectId }: WriteTarget) => ({
        leadTeamId: projectId,
        name: "Delivery",
      }),
      result: { structuredContent: { name: "Delivery" } },
    },
    {
      tool: "save_view",
      scope: "tasks:write",
      args: ({ projectId }: WriteTarget) => ({
        teamId: projectId,
        name: "Open",
      }),
      result: { structuredContent: { name: "Open" } },
    },
    {
      tool: "save_workspace_view",
      scope: "tasks:write",
      args: () => ({ name: "Open" }),
      result: { structuredContent: { name: "Open" } },
    },
    {
      tool: "save_task_label",
      scope: "tasks:write",
      args: () => ({ id: missingId, name: "Bug" }),
      result: { isError: true, structuredContent: { status: 404 } },
    },
    {
      tool: "mark_notification",
      scope: "tasks:write",
      args: () => ({ id: missingId, read: true }),
      result: { isError: true, structuredContent: { status: 404 } },
    },
    {
      tool: "save_comment",
      scope: "comments:write",
      args: ({ taskId }: WriteTarget) => ({ taskId, body: "Done" }),
      result: { structuredContent: { body: "Done" } },
    },
    {
      tool: "delete_comment",
      scope: "comments:write",
      args: () => ({ id: missingId }),
      result: { isError: true, structuredContent: { status: 404 } },
    },
  ])(
    "$tool over /mcp needs exactly $scope, the scope its API call checks: a token with only $scope reaches the API's own answer, and a token with every other scope gets 403 insufficient_scope",
    async ({ tool, scope, args, result }) => {
      const crew = await team();
      const target = {
        projectId: crew.project.id,
        taskId: await taskOf(crew),
      };
      const only = await personalToken(crew.workspace, crew.mia.credentials, [
        scope,
      ]);
      const reached = await post(
        crew.workspace.app,
        "/mcp",
        bearer(only.secret),
        toolCall(tool, args(target)),
      );
      expect(reached.status).toBe(200);
      expect(await reached.json()).toMatchObject({ result });
      const others = await personalToken(
        crew.workspace,
        crew.mia.credentials,
        personScopes.filter((held) => held !== scope),
      );
      const refused = await post(
        crew.workspace.app,
        "/mcp",
        bearer(others.secret),
        toolCall(tool, args(target)),
      );
      expect(refused.status).toBe(403);
      expect(refused.headers.get("www-authenticate")).toBe(
        insufficientScopeChallenge,
      );
    },
  );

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

  test("a tool call over /mcp/readonly updates the token's lastUsedAt", async () => {
    const { workspace, asMia } = await team();
    const lastUsedAt = async () => {
      const { rows } = await workspace.pool.query<{
        last_used_at: Date | null;
      }>("SELECT last_used_at FROM api_token WHERE hash = $1", [
        sha256(asMia.secret),
      ]);
      return rows[0]?.last_used_at;
    };
    expect(await lastUsedAt()).toBeNull();
    const response = await post(
      workspace.app,
      "/mcp/readonly",
      bearer(asMia.secret),
      callWhoami,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      result: { structuredContent: { kind: "human" } },
    });
    expect(await lastUsedAt()).toBeInstanceOf(Date);
  });

  test("an agent's tool list omits get_notifications and mark_notification over HTTP and stdio, while a person's keeps them, and calling them as an agent gets a clear refusal", async () => {
    const { workspace, coder, asMia, asCoder } = await team();
    const url = await listen(workspace.app);

    const personHttp = await overHttp(url, asMia.secret);
    const personReadOnly = await overHttp(url, asMia.secret, "/mcp/readonly");
    const agentHttp = await overHttp(url, asCoder.secret);
    const agentReadOnly = await overHttp(url, asCoder.secret, "/mcp/readonly");
    const agentStdio = await connected(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliMain, "mcp"],
        env: {
          RESOLAY_URL: url,
          RESOLAY_CLIENT_ID: coder.clientId,
          RESOLAY_CLIENT_SECRET: coder.clientSecret,
        },
        stderr: "pipe",
      }),
    );

    const namesOf = async (client: Client) =>
      (await client.listTools()).tools.map((tool) => tool.name);

    expect(await namesOf(personHttp)).toEqual(
      expect.arrayContaining([
        "get_notifications",
        "mark_notification",
        "list_events",
      ]),
    );
    expect(await namesOf(personReadOnly)).toContain("get_notifications");
    expect(await namesOf(personReadOnly)).toContain("list_events");

    for (const agentClient of [agentHttp, agentReadOnly, agentStdio]) {
      const names = await namesOf(agentClient);
      expect(names).toContain("list_events");
      expect(names).not.toContain("get_notifications");
      expect(names).not.toContain("mark_notification");
    }

    for (const [name, args] of [
      ["get_notifications", {}],
      ["mark_notification", { id: missingId, read: true }],
    ] as const) {
      const refused = await call(agentHttp, name, args);
      expect(refused.isError, name).toBe(true);
      expect(refused.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(`Tool ${name} not found`),
        },
      ]);
    }

    const limited = await agentToken(workspace, coder, [
      "read",
      "comments:write",
    ]);
    const limitedClient = await overHttp(url, limited.secret);
    const refusedLimited = await call(limitedClient, "mark_notification", {
      id: missingId,
      read: true,
    });
    expect(refusedLimited.isError).toBe(true);
    expect(refusedLimited.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("Tool mark_notification not found"),
      },
    ]);
  });

  test("list_events, get_task, list_tasks, and list_users each send one API request over HTTP", async () => {
    const { workspace, mia, coder, project, asCoder } = await team();
    const task = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Single-call check",
      assigneeId: mia.id,
      delegateId: coder.id,
      handoffNote: "Check this.",
    });
    const observed = vi.spyOn(workspace.app, "fetch");
    const url = await listen(workspace.app);
    const agentHttp = await overHttp(url, asCoder.secret);

    const apiPathsOf = async (name: string, args: Record<string, unknown>) => {
      observed.mockClear();
      const res = await call(agentHttp, name, args);
      expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
      return observed.mock.calls
        .map(([req]) => new URL((req as Request).url).pathname)
        .filter((path) => path.startsWith("/api/v1/"));
    };

    expect(await apiPathsOf("list_events", {})).toEqual(["/api/v1/events"]);
    expect(await apiPathsOf("get_task", { id: task.identifier })).toEqual([
      `/api/v1/tasks/${task.identifier}`,
    ]);
    expect(
      await apiPathsOf("list_tasks", { statusType: ["unstarted", "started"] }),
    ).toEqual(["/api/v1/tasks"]);
    expect(await apiPathsOf("list_users", { handle: "coder" })).toEqual([
      "/api/v1/actors",
    ]);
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

test("an MCP workspace admin reads and moves a task and its Project link only after joining its Teams", async () => {
  const workspace = await setUpWorkspace();
  const { admin } = workspace;
  const source = await createProject(workspace, admin, "SOURCE");
  const target = await createProject(workspace, admin, "TARGET");
  const viewer = await addUser(
    workspace,
    "viewer",
    "admin",
    "viewer@example.test",
  );
  const outcome = result(
    await outcomes(workspace, admin).create({
      name: "Restricted delivery",
      leadTeamId: source.id,
      teamIds: [target.id],
    }),
    201,
  );
  const assignee = await person(workspace, "assignee");
  await setMember(workspace, source.key, assignee.id);
  const task = await newTask(workspace, admin, {
    projectId: source.id,
    title: "Moving task",
    outcomeId: outcome.id,
    assigneeId: assignee.id,
  });
  const token = await personalToken(workspace, viewer.credentials, [
    "read",
    "tasks:write",
  ]);
  const client = await overHttp(await listen(workspace.app), token.secret);
  const filtered = await call(client, "list_tasks", { outcome: outcome.id });
  expect(filtered.isError).toBe(true);
  expect(filtered.structuredContent).toMatchObject({
    status: 404,
    type: problemType("not-found"),
  });
  expect((await call(client, "list_tasks")).structuredContent).toEqual({
    data: [],
    nextCursor: null,
  });
  const show = { id: task.id, include: "relay,graph" };
  const move = { id: task.id, projectId: target.id };
  for (const [tool, args] of [
    ["get_task", show],
    ["save_task", move],
  ] as const) {
    const refused = await call(client, tool, args);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ status: 404 });
    expect(JSON.stringify(refused)).not.toContain(outcome.id);
  }
  await setMember(workspace, source.key, viewer.id);
  expect(
    (await call(client, "get_task", show)).structuredContent,
  ).toMatchObject({ id: task.id, outcomeId: outcome.id });
  expect(
    (await call(client, "save_task", move)).structuredContent,
  ).toMatchObject({ status: 404 });
  await setMember(workspace, target.key, viewer.id);
  expect((await call(client, "save_task", move)).isError).toBeFalsy();
  expect(await readTask(workspace, admin, task.id)).toMatchObject({
    projectId: target.id,
    outcomeId: outcome.id,
  });
});

test("HTTP /mcp and CLI stdio enforce ifMatch contention, idempotencyKey replay, ignored-arg warnings, booleans, and spaced include", {
  timeout: 20_000,
}, async () => {
  const { workspace, project, asMia } = await team();
  const url = await listen(workspace.app);
  const http = await overHttp(url, asMia.secret);
  const stdio = await connected(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliMain, "mcp"],
      env: { RESOLAY_URL: url, RESOLAY_TOKEN: asMia.secret },
      stderr: "pipe",
    }),
  );

  for (const [label, client] of [
    ["http", http],
    ["stdio", stdio],
  ] as const) {
    const createKey = `create-${label}`;
    const first = await call(client, "save_task", {
      teamId: project.id,
      title: `Task via ${label}`,
      idempotencyKey: createKey,
    });
    expect(first.isError).toBeFalsy();
    const firstTask = TaskWriteResult.parse(first.structuredContent).task;

    const replay = await call(client, "save_task", {
      teamId: project.id,
      title: `Task via ${label}`,
      idempotencyKey: createKey,
    });
    expect(replay.isError).toBeFalsy();
    expect(TaskWriteResult.parse(replay.structuredContent).task.id).toBe(
      firstTask.id,
    );

    const conflict = await call(client, "save_task", {
      teamId: project.id,
      title: `Other via ${label}`,
      idempotencyKey: createKey,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({
      status: 422,
      type: problemType("idempotency-key-reused"),
    });

    const commentKey = `comment-${label}`;
    const c1 = await call(client, "save_comment", {
      taskId: firstTask.identifier,
      body: `Note via ${label}`,
      idempotencyKey: commentKey,
    });
    const c2 = await call(client, "save_comment", {
      taskId: firstTask.identifier,
      body: `Note via ${label}`,
      idempotencyKey: commentKey,
    });
    expect(c1.isError).toBeFalsy();
    expect(c2.isError).toBeFalsy();
    expect((c2.structuredContent as { id: string }).id).toBe(
      (c1.structuredContent as { id: string }).id,
    );

    const listed = await call(client, "list_tasks", {
      open: true,
      blocked: false,
      assignedTo: "me",
    });
    expect(listed.isError).toBeFalsy();
    expect(
      (listed.structuredContent as Record<string, unknown>).warning,
    ).toBeUndefined();
    expect(listed.content[1]).toEqual({
      type: "text",
      text: expect.stringContaining("assignedTo"),
    });

    const fetched = await call(client, "get_task", {
      id: firstTask.identifier,
      include: "comments, graph",
    });
    expect(fetched.isError).toBeFalsy();
    expect(fetched.structuredContent).toMatchObject({
      id: firstTask.id,
      comments: expect.any(Array),
      graph: expect.any(Object),
    });
  }

  const shared = TaskWriteResult.parse(
    (
      await call(http, "save_task", {
        teamId: project.id,
        title: "Contended task",
      })
    ).structuredContent,
  ).task;

  const [httpAttempt, stdioAttempt] = await Promise.all([
    call(http, "save_task", {
      id: shared.identifier,
      ifMatch: shared.version,
      title: "Updated over HTTP",
    }),
    call(stdio, "save_task", {
      id: shared.identifier,
      ifMatch: shared.version,
      title: "Updated over stdio",
    }),
  ]);
  const winners = [httpAttempt, stdioAttempt].filter((r) => !r.isError);
  const losers = [httpAttempt, stdioAttempt].filter((r) => r.isError);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  const winningVersion = TaskWriteResult.parse(winners[0]?.structuredContent)
    .task.version;
  expect(losers[0]?.structuredContent).toMatchObject({
    status: 412,
    type: problemType("precondition-failed"),
    version: winningVersion,
  });
});

test("only team managers can change the merge rule and both MCP transports read it", {
  timeout: 30000,
}, async () => {
  const { workspace, project, mia, asMia } = await team();
  const { admin, app } = workspace;
  const update = (as: typeof admin, route = "teams") =>
    send(app, "PATCH", `/api/v1/${route}/${project.key}`, {
      as,
      body: { mergedDefaultOnly: true },
    });
  const outside = await addUser(
    workspace,
    "outside",
    "admin",
    "outside@example.test",
    false,
  );
  expect((await update(outside.credentials)).status).toBe(404);
  expect((await update(mia.credentials)).status).toBe(403);
  expect(project.mergedDefaultOnly).toBe(false);
  await setMember(workspace, project.key, mia.id, "admin");
  const changed = await update(mia.credentials, "projects");
  expect(changed.status, changed.text).toBe(200);
  expect(changed.body).toMatchObject({ mergedDefaultOnly: true });
  const events = await send(
    app,
    "GET",
    "/api/v1/events?types=project.updated",
    { as: admin },
  );
  expect(events.body).toMatchObject({
    data: [
      {
        data: {
          object: { mergedDefaultOnly: true },
          previous: { mergedDefaultOnly: false },
        },
      },
    ],
  });
  const oldPage = await send(app, "PATCH", `/api/v1/teams/${project.key}`, {
    as: admin,
    body: { pullRequestStatuses: { draft: null } },
  });
  expect(oldPage.body).toMatchObject({ mergedDefaultOnly: true });
  const url = await listen(app);
  const http = await overHttp(url, asMia.secret, "/mcp/readonly");
  const stdio = await connected(
    new StdioClientTransport({
      command: process.execPath,
      args: [cliMain, "mcp"],
      env: { RESOLAY_URL: url, RESOLAY_TOKEN: asMia.secret },
      stderr: "pipe",
    }),
  );
  for (const client of [http, stdio]) {
    expect(
      (await call(client, "get_team", { query: project.key }))
        .structuredContent,
    ).toMatchObject({ mergedDefaultOnly: true });
    expect((await call(client, "list_teams")).structuredContent).toMatchObject({
      data: [{ mergedDefaultOnly: true }],
    });
  }
});
