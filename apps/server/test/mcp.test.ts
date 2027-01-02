import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "@resolay/mcp";
import {
  ActorSummary,
  Comment,
  CreateComment,
  CreateInitiative,
  CreateLabel,
  CreateMilestone,
  CreateOutcomeUpdate,
  CreateTask,
  CreateView,
  deleteCommentRoute,
  getInitiativeRoute,
  getMilestoneRoute,
  getTaskRoute,
  Label,
  LabelScopeInput,
  listActorsRoute,
  listCommentsRoute,
  listCommitmentsRoute,
  listInitiativeOutcomesRoute,
  listInitiativesRoute,
  listInitiativeTasksRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  listNotificationsRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  listProjectsRoute,
  listTeamsRoute,
  listTemplatesRoute,
  listViewsRoute,
  Me,
  Notification,
  page,
  problemType,
  type SavedView,
  Status,
  TaskDetail,
  TaskListInput,
  TaskWriteResult,
  UpdateComment,
  UpdateLabel,
  UpdateNotification,
  UpdateOutcome,
  UpdateTask,
  UpdateView,
} from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { database } from "../src/db/client.ts";
import { fanOut } from "../src/events/dispatcher.ts";
import { type Credentials, listen, send } from "./client.ts";
import {
  addAgentCreatedBy,
  agentToken,
  type ClientCredentials,
  createProject,
  personalToken,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  dependencyNeighbors,
  newTask,
  person,
  postTask,
  readTask,
  statusIdOf,
} from "./task-fixtures.ts";

const fieldsOf = (schema: z.ZodObject) => Object.keys(schema.shape);

const toolFields = {
  get_task_report: ["since", "joined", "view", "includeQuiet", "outcome", "by"],
  get_task: ["id", ...fieldsOf(getTaskRoute.request.query)],
  list_tasks: [...fieldsOf(TaskListInput), "compact"],
  reorder_task: ["team", "taskId", "before", "after"],
  save_task: [
    "id",
    "ifMatch",
    "idempotencyKey",
    ...fieldsOf(CreateTask),
    ...fieldsOf(UpdateTask),
    "teamId",
  ],
  update_tasks: ["idempotencyKey", "items"],
  list_comments: ["taskId", ...fieldsOf(listCommentsRoute.request.query)],
  save_comment: [
    "id",
    "ifMatch",
    "taskId",
    "resolved",
    "addReaction",
    "removeReaction",
    "idempotencyKey",
    ...fieldsOf(CreateComment),
    ...fieldsOf(UpdateComment),
  ],
  delete_comment: fieldsOf(deleteCommentRoute.request.params),
  list_events: ["after", "since", "limit"],
  list_projects: fieldsOf(listProjectsRoute.request.query),
  get_project: ["query"],
  list_teams: fieldsOf(listTeamsRoute.request.query),
  get_team: ["query"],
  list_outcomes: fieldsOf(listOutcomesRoute.request.query),
  get_outcome: ["id", "timeZone"],
  save_outcome: ["id", "version", ...fieldsOf(UpdateOutcome)],
  list_outcome_updates: [
    "outcomeId",
    ...fieldsOf(listOutcomeUpdatesRoute.request.query),
  ],
  save_outcome_update: [
    "outcomeId",
    "updateId",
    "version",
    "addReaction",
    "removeReaction",
    "idempotencyKey",
    ...fieldsOf(CreateOutcomeUpdate),
  ],
  list_initiatives: [
    "outcomeId",
    ...fieldsOf(listInitiativesRoute.request.query),
  ],
  get_initiative: fieldsOf(getInitiativeRoute.request.params),
  list_initiative_tasks: [
    "initiativeId",
    ...fieldsOf(listInitiativeTasksRoute.request.query),
  ],
  get_initiative_task: ["initiativeId", "taskId"],
  save_initiative_task: [
    ...["initiativeId", "taskId", "included", "idempotencyKey", "ifMatch"],
  ],
  save_initiative: [
    "id",
    "outcomeId",
    "idempotencyKey",
    "ifMatch",
    ...fieldsOf(CreateInitiative),
    "withdrawn",
  ],
  list_initiative_outcomes: [
    "initiativeId",
    ...fieldsOf(listInitiativeOutcomesRoute.request.query),
  ],
  get_initiative_outcome: ["initiativeId", "outcomeId"],
  save_initiative_outcome: [
    ...["initiativeId", "outcomeId", "linked", "idempotencyKey", "ifMatch"],
  ],
  list_milestones: [
    "outcomeId",
    ...fieldsOf(listMilestonesRoute.request.query),
  ],
  get_milestone: fieldsOf(getMilestoneRoute.request.params),
  save_milestone: [
    "id",
    "outcomeId",
    "idempotencyKey",
    "ifMatch",
    ...fieldsOf(CreateMilestone),
  ],
  list_milestone_tasks: [
    "milestoneId",
    ...fieldsOf(listMilestoneTasksRoute.request.query),
  ],
  get_milestone_task: ["milestoneId", "taskId"],
  save_milestone_task: [
    ...["milestoneId", "taskId", "included", "from"],
    ...["idempotencyKey", "ifMatch"],
  ],
  list_commitments: [
    "outcomeId",
    ...fieldsOf(listCommitmentsRoute.request.query),
  ],
  get_commitment: ["outcomeId", "commitmentId"],
  create_commitment: ["outcomeId", "text", "idempotencyKey", "ifMatch"],
  settle_commitment: [
    ...["outcomeId", "commitmentId", "settlement"],
    ...["idempotencyKey", "ifMatch"],
  ],
  list_templates: fieldsOf(listTemplatesRoute.request.query),
  list_views: [...fieldsOf(listViewsRoute.request.query), "scope"],
  save_view: [
    "id",
    "version",
    "idempotencyKey",
    ...fieldsOf(CreateView),
    ...fieldsOf(UpdateView),
  ],
  save_workspace_view: [
    "id",
    "version",
    "idempotencyKey",
    "viewType",
    "timeZone",
    "removeFields",
    ...fieldsOf(UpdateView),
  ],
  list_task_statuses: ["project", "team"],
  get_task_status: ["project", "team", "id", "name"],
  list_task_labels: fieldsOf(LabelScopeInput),
  save_task_label: [
    "id",
    "projectId",
    "teamId",
    ...fieldsOf(UpdateLabel.omit({ replaceProjectLabels: true })),
  ],
  list_users: fieldsOf(
    listActorsRoute.request.query.omit({ includeDeactivated: true }),
  ),
  get_user: ["query"],
  whoami: [],
  get_workspace: [],
  get_notifications: fieldsOf(
    listNotificationsRoute.request.query.omit({
      includeSnoozed: true,
      holderMentionOnly: true,
    }),
  ),
  mark_notification: ["id", ...fieldsOf(UpdateNotification)],
};

async function connect(
  url: string,
  credentials: ClientCredentials | { token: string },
): Promise<Client> {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  await createMcpServer(createClient({ baseUrl: url, ...credentials })).connect(
    theirs,
  );
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await mcp.connect(mine);
  return mcp;
}

async function call(
  mcp: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await mcp.callTool({ name, arguments: args })) as CallToolResult;
}

function jsonOf(result: CallToolResult): unknown {
  const [content] = result.content;
  if (content?.type !== "text") throw new Error("No text content");
  const json: unknown = JSON.parse(content.text);
  expect(result.structuredContent).toEqual(json);
  return json;
}

function answered(result: CallToolResult): unknown {
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return jsonOf(result);
}

async function team() {
  const workspace = await setUpWorkspace();
  const mia = await person(workspace, "mia");
  const coder = await addAgentCreatedBy(workspace, mia, "coder");
  const project = await createProject(workspace, workspace.admin, "ENG");
  await setMember(workspace, "ENG", mia.id);
  await setMember(workspace, "ENG", coder.id);
  const asCoder = await agentToken(workspace, coder);
  const url = await listen(workspace.app);
  const mcp = await connect(url, coder);
  return { workspace, mia, coder, project, asCoder, url, mcp };
}

async function commentsOf(
  { app }: Workspace,
  as: Credentials,
  ref: string,
): Promise<Comment[]> {
  const sent = await send(app, "GET", `/api/v1/tasks/${ref}/comments`, { as });
  expect(sent.status).toBe(200);
  return page(Comment).parse(sent.body).data;
}

describe("the MCP server", () => {
  test("lists exactly the supported tools", async () => {
    const { mcp } = await team();
    const { tools } = await mcp.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        "get_task",
        "get_task_report",
        "list_tasks",
        "reorder_task",
        "save_task",
        "update_tasks",
        "list_comments",
        "save_comment",
        "delete_comment",
        "list_events",
        "list_projects",
        "get_project",
        "list_teams",
        "get_team",
        "list_outcomes",
        "get_outcome",
        "save_outcome",
        "list_outcome_updates",
        "save_outcome_update",
        "list_initiatives",
        "get_initiative",
        "save_initiative",
        "list_initiative_tasks",
        "get_initiative_task",
        "save_initiative_task",
        "list_initiative_outcomes",
        "get_initiative_outcome",
        "save_initiative_outcome",
        "list_milestones",
        "get_milestone",
        "save_milestone",
        "list_milestone_tasks",
        "get_milestone_task",
        "save_milestone_task",
        "list_commitments",
        "get_commitment",
        "create_commitment",
        "settle_commitment",
        "list_templates",
        "list_views",
        "save_view",
        "save_workspace_view",
        "list_task_statuses",
        "get_task_status",
        "list_task_labels",
        "save_task_label",
        "list_users",
        "get_user",
        "whoami",
        "get_workspace",
        "get_notifications",
        "mark_notification",
      ].sort(),
    );
  });

  test("save_outcome says which fields creating and editing need", async () => {
    const { mcp } = await team();
    const { tools } = await mcp.listTools();
    const fields = tools.find(({ name }) => name === "save_outcome")
      ?.inputSchema.properties;
    expect(fields).toMatchObject({
      id: { description: "Required to edit. Omit to create." },
      version: {
        description: "Required to edit: the version last read. Omit to create.",
      },
      name: { description: "Required to create." },
      leadTeamId: {
        description: "Required to create. A team ID from list_teams.",
      },
    });
  });

  test("outcome tools return the caller's REST view and reject stale versions", {
    timeout: 20_000,
  }, async () => {
    const { mcp, workspace, project, asCoder } = await team();
    const hidden = await createProject(workspace, workspace.admin, "OPS");
    const created = await send(workspace.app, "POST", "/api/v1/outcomes", {
      as: workspace.admin,
      body: { name: "Shared", leadTeamId: hidden.id, teamIds: [project.id] },
    });
    expect(created.status).toBe(201);
    const shared = created.body as { id: string };
    const inaccessible = await send(workspace.app, "POST", "/api/v1/outcomes", {
      as: workspace.admin,
      body: { name: "Hidden", leadTeamId: hidden.id },
    });
    const hiddenId = (inaccessible.body as { id: string }).id;
    await newTask(workspace, workspace.admin, {
      projectId: hidden.id,
      outcomeId: shared.id,
      title: "Hidden task",
    });
    await newTask(workspace, workspace.admin, {
      projectId: project.id,
      outcomeId: shared.id,
      title: "Visible task",
    });
    for (const [tool, args, path] of [
      ["list_outcomes", {}, "/api/v1/outcomes"],
      ["get_outcome", { id: shared.id }, `/api/v1/outcomes/${shared.id}`],
    ] as const) {
      const rest = await send(workspace.app, "GET", path, { as: asCoder });
      expect(answered(await call(mcp, tool, args))).toEqual(rest.body);
    }
    const visible = answered(
      await call(mcp, "get_outcome", { id: shared.id }),
    ) as {
      teams: unknown[];
      leadTeamId: unknown;
      version: number;
      taskCounts: Record<string, number>;
    };
    expect(visible.teams).toHaveLength(1);
    expect(visible.leadTeamId).toBeNull();
    expect(Object.values(visible.taskCounts).reduce((a, b) => a + b, 0)).toBe(
      1,
    );
    const missing = await call(mcp, "get_outcome", { id: hiddenId });
    expect(missing.isError).toBe(true);
    expect(jsonOf(missing)).toMatchObject({
      status: 404,
      type: problemType("not-found"),
    });
    const own = answered(
      await call(mcp, "save_outcome", {
        name: "Agent project",
        leadTeamId: project.id,
      }),
    ) as { id: string; version: number };
    const edited = answered(
      await call(mcp, "save_outcome", {
        id: own.id,
        version: own.version,
        name: "Edited",
      }),
    ) as { version: number };
    expect(edited.version).toBe(own.version + 1);
    const stale = await call(mcp, "save_outcome", {
      id: own.id,
      version: own.version,
      name: "Stale",
    });
    expect(stale.isError).toBe(true);
    expect(jsonOf(stale)).toMatchObject({
      status: 412,
      type: problemType("precondition-failed"),
    });
    expect(
      (await call(mcp, "save_outcome", { id: own.id, name: "Missing version" }))
        .isError,
    ).toBe(true);
  });

  test("an agent reads the team's template text", async () => {
    const { mcp, workspace, project } = await team();
    const saved = await send(workspace.app, "POST", "/api/v1/templates", {
      as: workspace.admin,
      body: {
        teamId: project.id,
        name: "Inspect",
        title: "Review",
        description: "Check the sample",
      },
    });
    expect(saved.status).toBe(201);
    expect(
      answered(await call(mcp, "list_templates", { team: project.key })),
    ).toEqual({ data: [saved.body], nextCursor: null });
  });

  test("an agent finds a view with list_views and gets its tasks with list_tasks", async () => {
    const { mcp, workspace, project, coder, asCoder } = await team();
    for (const assigneeId of [coder.id, null])
      await newTask(workspace, workspace.admin, {
        projectId: project.id,
        title: assigneeId ? "Mine" : "Free",
        assigneeId,
      });
    const saved = await send(workspace.app, "POST", "/api/v1/views", {
      as: workspace.admin,
      body: {
        teamId: project.id,
        name: "My bugs",
        shared: true,
        filter: [{ field: "assignee", operator: "is", values: ["me"] }],
      },
    });
    expect(saved.status, saved.text).toBe(201);
    const { id } = saved.body as { id: string };
    expect(answered(await call(mcp, "list_views", { team: "ENG" }))).toEqual({
      data: [saved.body],
      nextCursor: null,
    });
    const rest = await send(workspace.app, "GET", `/api/v1/tasks?view=${id}`, {
      as: asCoder,
    });
    const tasks = answered(await call(mcp, "list_tasks", { view: id }));
    expect(tasks).toEqual(rest.body);
    expect(tasks).toMatchObject({
      data: [{ title: "Mine" }],
      view: { id, version: 1 },
    });
    const other = await createProject(workspace, workspace.admin, "HID");
    const workspaceView = await send(
      workspace.app,
      "POST",
      "/api/v1/workspace-views",
      {
        as: workspace.admin,
        body: {
          name: "Across teams",
          shared: true,
          filter: [
            { field: "team", operator: "is", values: [project.id, other.id] },
          ],
        },
      },
    );
    expect(workspaceView.status, workspaceView.text).toBe(201);
    const workspaceId = (workspaceView.body as { id: string }).id;
    expect(answered(await call(mcp, "list_views", { limit: 1 }))).toEqual({
      data: [saved.body],
      nextCursor: null,
    });
    expect(
      answered(await call(mcp, "list_views", { scope: "workspace" })),
    ).toEqual({
      data: [
        {
          ...(workspaceView.body as object),
          filter: [{ field: "team", operator: "is", values: [project.id] }],
        },
      ],
      nextCursor: null,
    });
    expect(
      answered(await call(mcp, "list_tasks", { view: workspaceId })),
    ).toMatchObject({
      view: { id: workspaceId, version: 1 },
      data: [{ title: "Free" }, { title: "Mine" }],
    });
    const hidden = await call(mcp, "list_tasks", { view: randomUUID() });
    expect(hidden.isError).toBe(true);
    expect(jsonOf(hidden)).toMatchObject({ type: problemType("not-found") });
  });

  test("outcome tools make one settled request for valid input and none for invalid input", async () => {
    const { workspace, project, asCoder, url } = await team();
    const requests: { method: string; path: string; query: string }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const target = new URL(String(input));
      const response = await fetch(input, init);
      requests.push({
        method: init?.method ?? "GET",
        path: target.pathname,
        query: target.search,
      });
      return response;
    };
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await createMcpServer(
      createClient({ baseUrl: url, token: asCoder.secret, fetch: fetcher }),
    ).connect(theirs);
    const mcp = new Client({ name: "request-test", version: "0" });
    await mcp.connect(mine);
    const { tools } = await mcp.listTools();
    expect(
      tools.find(({ name }) => name === "list_outcomes")?.inputSchema,
    ).toMatchObject({
      additionalProperties: false,
      properties: { state: { anyOf: [{}, { minItems: 1 }] } },
    });
    expect(
      tools.find(({ name }) => name === "get_outcome")?.inputSchema,
    ).toMatchObject({ additionalProperties: false });
    const check = async (
      name: string,
      args: Record<string, unknown>,
      expected: (typeof requests)[number] | null,
    ) => {
      requests.length = 0;
      const response = await call(mcp, name, args);
      expect(response.isError).toBe(expected === null ? true : undefined);
      expect(requests).toEqual(expected === null ? [] : [expected]);
      return response;
    };
    const created = await check(
      "save_outcome",
      { name: "Delivery", leadTeamId: project.id },
      { method: "POST", path: "/api/v1/outcomes", query: "" },
    );
    const item = created.structuredContent as { id: string; version: number };
    await check(
      "list_outcomes",
      {
        team: project.key,
        state: ["planned", "started"],
        archived: false,
        limit: 5,
      },
      {
        method: "GET",
        path: "/api/v1/outcomes",
        query: "?limit=5&team=ENG&state=planned&state=started&archived=false",
      },
    );
    await check(
      "get_outcome",
      { id: item.id },
      { method: "GET", path: `/api/v1/outcomes/${item.id}`, query: "" },
    );
    await check(
      "save_outcome",
      { id: item.id, version: item.version, name: "Updated" },
      { method: "PATCH", path: `/api/v1/outcomes/${item.id}`, query: "" },
    );
    const other = await createProject(workspace, workspace.admin, "OPS");
    const shared = await send(workspace.app, "POST", "/api/v1/outcomes", {
      as: workspace.admin,
      body: { name: "Shared", leadTeamId: other.id, teamIds: [project.id] },
    });
    const sharedItem = shared.body as { id: string; version: number };
    const removed = await check(
      "save_outcome",
      { id: sharedItem.id, version: sharedItem.version, teamIds: [] },
      { method: "PATCH", path: `/api/v1/outcomes/${sharedItem.id}`, query: "" },
    );
    expect(removed.content).toEqual([]);
    expect(removed.structuredContent).toBeUndefined();
    for (const [name, args] of [
      ["list_outcomes", { state: [] }],
      ["list_outcomes", { project: "ENG" }],
      ["get_outcome", { id: item.id, project: "ENG" }],
      ["save_outcome", {}],
      ["save_outcome", { name: "Missing team" }],
      [
        "save_outcome",
        { name: "Unexpected version", leadTeamId: project.id, version: 1 },
      ],
      ["save_outcome", { id: item.id, name: "Missing version" }],
      ["save_outcome", { id: item.id, version: 1, project: "ENG" }],
    ] as const)
      await check(name, args, null);
    await mcp.close();
  });

  test("Team tools and Team arguments return the same data as the legacy names", async () => {
    const { mcp, project, workspace, coder } = await team();
    const other = await createProject(workspace, workspace.admin, "OPS");
    await setMember(workspace, other.key, coder.id);
    const elsewhere = await newTask(workspace, workspace.admin, {
      projectId: other.id,
      title: "Outside the filter",
    });
    for (const [legacy, twin, args] of [
      ["list_projects", "list_teams", {}],
      ["get_project", "get_team", { query: project.key }],
    ] as const) {
      const old = await call(mcp, legacy, args);
      const current = await call(mcp, twin, args);
      expect(answered(current)).toEqual(answered(old));
      expect(current.structuredContent).toEqual(old.structuredContent);
    }
    const { tools } = await mcp.listTools();
    for (const name of ["list_projects", "get_project"]) {
      expect(tools.find((tool) => tool.name === name)?.description).toMatch(
        /^Teams \(named projects in API version 1\)/,
      );
    }

    const projects = answered(await call(mcp, "list_teams", {})) as {
      data: { id: string }[];
    };
    expect(projects.data.map(({ id }) => id).sort()).toEqual(
      [project.id, other.id].sort(),
    );
    const result = answered(
      await call(mcp, "save_task", { teamId: project.id, title: "By team" }),
    );
    const { task } = TaskWriteResult.parse(result);
    expect(result).toMatchObject({ task: { teamId: project.id } });
    const all = answered(await call(mcp, "list_tasks", {})) as {
      data: { id: string }[];
    };
    expect(all.data.map(({ id }) => id).sort()).toEqual(
      [task.id, elsewhere.id].sort(),
    );
    expect(
      answered(await call(mcp, "list_tasks", { team: project.key })),
    ).toMatchObject({
      data: [{ id: task.id }],
    });
    for (const [name, fields] of [
      ["list_tasks", {}],
      ["list_task_labels", {}],
      ["list_task_statuses", {}],
      ["get_task_status", { name: "Backlog" }],
    ] as const) {
      expect(
        answered(await call(mcp, name, { ...fields, team: project.key })),
      ).toEqual(
        answered(await call(mcp, name, { ...fields, project: project.key })),
      );
      expect(
        (
          await call(mcp, name, {
            ...fields,
            project: project.key,
            team: project.key,
          })
        ).isError,
      ).toBe(true);
    }
    await setMember(workspace, project.key, coder.id, "admin");
    const label = answered(
      await call(mcp, "save_task_label", {
        teamId: project.id,
        name: "By team",
        color: "#6688cc",
      }),
    );
    expect(label).toMatchObject({ teamId: project.id });
  }, 30_000);

  test("each tool's input schema holds the fields of the route it wraps", async () => {
    const { mcp } = await team();
    const { tools } = await mcp.listTools();
    for (const tool of tools) {
      expect(
        new Set(Object.keys(tool.inputSchema.properties ?? {})),
        tool.name,
      ).toEqual(new Set(toolFields[tool.name as keyof typeof toolFields]));
    }
  });

  test("save_task creates a task, then hands it to a delegate with a note", async () => {
    const { workspace, mia, coder, project, mcp } = await team();
    const created = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          projectId: project.id,
          title: "Parse the fixtures",
          assigneeId: mia.id,
        }),
      ),
    );
    expect(created.task).toMatchObject({
      identifier: "ENG-1",
      title: "Parse the fixtures",
      assigneeId: mia.id,
      delegateId: null,
      creatorId: coder.id,
    });

    const handed = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: "ENG-1",
          delegateId: coder.id,
          handoffNote: "Taking the parser.",
        }),
      ),
    );
    expect(handed.task).toMatchObject({
      delegateId: coder.id,
      holderId: coder.id,
    });

    const read = await send(
      workspace.app,
      "GET",
      "/api/v1/tasks/ENG-1?include=relay",
      { as: mia.credentials },
    );
    const relay = TaskDetail.parse(read.body).relay ?? [];
    expect(relay.at(-1)?.handoff).toMatchObject({
      authorId: coder.id,
      body: "Taking the parser.",
    });
  });

  test("save_task links and unlinks pull requests, and get_task answers them with include", async () => {
    const { coder, project, mcp } = await team();
    const url = "https://github.com/acme/web/pull/128";
    const created = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          teamId: project.id,
          title: "Export",
          pullRequests: [{ url: `${url}/files`, title: "Exporter" }],
        }),
      ),
    );
    expect(created.task.pullRequestCount).toBe(1);
    const read = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", {
          id: created.task.identifier,
          include: "pullRequests",
        }),
      ),
    );
    expect(read.pullRequests).toEqual([
      {
        url,
        repository: "acme/web",
        number: 128,
        title: "Exporter",
        addedById: coder.id,
        addedAt: created.task.updatedAt,
        details: null,
        automatic: false,
        kind: "closes",
      },
    ]);
    const refusedAddress = await call(mcp, "save_task", {
      id: created.task.identifier,
      pullRequests: [{ url: "https://example.org/acme/web/pull/128" }],
    });
    expect(refusedAddress.isError).toBe(true);
    const unlinked = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: created.task.identifier,
          removePullRequests: [url],
        }),
      ),
    );
    expect(unlinked.task.pullRequestCount).toBe(0);
  });

  test("save_task and save_comment check the fields with the route's own schema and refuse before any call", async () => {
    const { workspace, mia, asCoder, project, mcp } = await team();
    const withoutProject = await call(mcp, "save_task", { title: "Orphan" });
    expect(withoutProject.isError).toBe(true);
    const removalOnCreate = await call(mcp, "save_task", {
      projectId: project.id,
      title: "Orphan",
      removeBlocks: ["ENG-9"],
    });
    expect(removalOnCreate.isError).toBe(true);
    const listed = await send(workspace.app, "GET", "/api/v1/tasks", {
      as: mia.credentials,
    });
    expect(page(TaskDetail).parse(listed.body).data).toEqual([]);

    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Parse the fixtures",
    });
    const posted = Comment.parse(
      answered(
        await call(mcp, "save_comment", { taskId: "ENG-1", body: "First." }),
      ),
    );
    const retyped = await call(mcp, "save_comment", {
      id: posted.id,
      body: "Second.",
      type: "agent_progress",
    });
    expect(retyped.isError).toBe(true);
    expect(await commentsOf(workspace, asCoder, "ENG-1")).toMatchObject([
      { id: posted.id, body: "First.", type: "comment", editedAt: null },
    ]);
  });

  test("save_comment posts agent_progress as an agent and edits it, and delete_comment deletes it", async () => {
    const { workspace, coder, mia, project, mcp } = await team();
    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Parse the fixtures",
    });
    const posted = Comment.parse(
      answered(
        await call(mcp, "save_comment", {
          taskId: "ENG-1",
          body: "Parsing the fixtures.",
          type: "agent_progress",
        }),
      ),
    );
    expect(posted).toMatchObject({
      type: "agent_progress",
      authorId: coder.id,
      body: "Parsing the fixtures.",
    });

    const edited = Comment.parse(
      answered(
        await call(mcp, "save_comment", {
          id: posted.id,
          body: "Parsed the fixtures.",
        }),
      ),
    );
    expect(edited).toMatchObject({
      id: posted.id,
      type: "agent_progress",
      body: "Parsed the fixtures.",
    });
    expect(edited.editedAt).not.toBeNull();

    const deleted = await call(mcp, "delete_comment", { id: posted.id });
    expect(deleted).toMatchObject({ content: [] });
    expect(deleted.isError).toBeFalsy();
    const [comment] = await commentsOf(workspace, mia.credentials, "ENG-1");
    expect(comment).toMatchObject({ id: posted.id, body: "" });
    expect(comment?.deletedAt).not.toBeNull();
  });

  test("a refused write answers isError with the API's problem", async () => {
    const { workspace, mia, project, mcp } = await team();
    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Parse the fixtures",
      assigneeId: mia.id,
    });
    const refused = await call(mcp, "save_task", {
      id: "ENG-1",
      title: "Parse every fixture",
      handoffNote: "Renamed it.",
    });
    expect(refused.isError).toBe(true);
    expect(jsonOf(refused)).toMatchObject({
      type: problemType("handoff-without-change"),
      status: 422,
      assigneeId: mia.id,
      delegateId: null,
    });
  });

  test("save_task adds blockedBy and blocks on create and on update, and removes them with removeBlockedBy and removeBlocks, one call each", async () => {
    const { workspace, mia, project, mcp } = await team();
    const neighbors = (ref: string) =>
      dependencyNeighbors(workspace, mia.credentials, ref);
    for (const title of ["Export API", "Release", "Export button", "Docs"]) {
      await postTask(workspace, mia.credentials, {
        projectId: project.id,
        title,
      });
    }

    const created = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          projectId: project.id,
          title: "Integration test",
          blockedBy: ["ENG-1"],
          blocks: ["ENG-2"],
        }),
      ),
    );
    expect(created.task).toMatchObject({
      identifier: "ENG-5",
      isBlocked: true,
    });
    expect(await neighbors("ENG-5")).toEqual({
      blockers: ["ENG-1"],
      blocking: ["ENG-2"],
    });

    const button = await readTask(workspace, mia.credentials, "ENG-3");
    const added = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: "ENG-5",
          blockedBy: [button.id],
          blocks: ["ENG-4"],
        }),
      ),
    );
    expect(added.change).toBeNull();
    expect(added.task.version).toBe(created.task.version + 2);
    expect(await neighbors("ENG-5")).toEqual({
      blockers: ["ENG-1", "ENG-3"],
      blocking: ["ENG-2", "ENG-4"],
    });

    const removed = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: created.task.id,
          removeBlockedBy: ["ENG-1", "ENG-3"],
          removeBlocks: ["ENG-2", "ENG-4"],
        }),
      ),
    );
    expect(removed.task.isBlocked).toBe(false);
    expect(await neighbors("ENG-5")).toEqual({ blockers: [], blocking: [] });
  });

  test("save_task answers a dependency that closes a cycle as isError with the API's dependency-cycle problem", async () => {
    const { workspace, mia, project, mcp } = await team();
    for (const title of ["Export API", "Integration test"]) {
      await postTask(workspace, mia.credentials, {
        projectId: project.id,
        title,
      });
    }
    answered(
      await call(mcp, "save_task", { id: "ENG-2", blockedBy: ["ENG-1"] }),
    );
    const refused = await call(mcp, "save_task", {
      id: "ENG-1",
      title: "Export the API",
      blockedBy: ["ENG-2"],
    });
    expect(refused.isError).toBe(true);
    expect(jsonOf(refused)).toMatchObject({
      type: problemType("dependency-cycle"),
      status: 409,
      cycle: ["ENG-2", "ENG-1", "ENG-2"],
    });
    expect((await readTask(workspace, mia.credentials, "ENG-1")).title).toBe(
      "Export API",
    );
  });

  test("whoami answers the calling agent, and get_user answers the actor with that ID", async () => {
    const { mia, coder, mcp } = await team();
    const me = Me.parse(answered(await call(mcp, "whoami", {})));
    expect(me).toMatchObject({
      id: coder.id,
      kind: "agent",
      handle: "coder",
      ownerId: mia.id,
    });
    expect(
      ActorSummary.parse(
        answered(await call(mcp, "get_user", { query: mia.id })),
      ),
    ).toMatchObject({ id: mia.id, kind: "human", handle: "mia" });
    expect((await call(mcp, "get_user", { query: "me" })).isError).toBe(true);
  });

  test("get_task_status finds a project's status by ID or by name, and answers isError when none matches", async () => {
    const { workspace, asCoder, mcp } = await team();
    const listed = await send(
      workspace.app,
      "GET",
      "/api/v1/projects/ENG/statuses",
      { as: asCoder },
    );
    const [firstWire, secondWire] = (listed.body as { data: unknown[] }).data;
    const first = firstWire === undefined ? undefined : Status.parse(firstWire);
    const second =
      secondWire === undefined ? undefined : Status.parse(secondWire);
    if (first === undefined || second === undefined) {
      throw new Error("The project has fewer than two statuses");
    }
    expect(
      answered(
        await call(mcp, "get_task_status", { project: "ENG", id: first.id }),
      ),
    ).toEqual(firstWire);
    expect(
      answered(
        await call(mcp, "get_task_status", {
          project: "ENG",
          name: second.name,
        }),
      ),
    ).toEqual(secondWire);
    const unmatched = await call(mcp, "get_task_status", {
      project: "ENG",
      name: "No such status",
    });
    expect(unmatched.isError).toBe(true);
    const missingProject = await call(mcp, "get_task_status", {
      project: "NOPE",
      name: first.name,
    });
    expect(missingProject.isError).toBe(true);
    expect(jsonOf(missingProject)).toMatchObject({ status: 404 });
  });

  test("save_task_label creates a project label as a project admin, then renames it", async () => {
    const { workspace, coder, project, mcp } = await team();
    await setMember(workspace, "ENG", coder.id, "admin");
    const created = Label.parse(
      answered(
        await call(mcp, "save_task_label", {
          name: "Parser",
          color: "#00aa55",
          projectId: project.id,
        }),
      ),
    );
    expect(created).toMatchObject({
      name: "Parser",
      projectId: project.id,
      groupId: null,
    });
    const renamed = Label.parse(
      answered(
        await call(mcp, "save_task_label", { id: created.id, name: "Lexer" }),
      ),
    );
    expect(renamed).toEqual({ ...created, name: "Lexer" });
  });

  test("save_task_label has no replaceProjectLabels", async () => {
    const { mcp } = await team();
    const { tools } = await mcp.listTools();
    const fields = Object.keys(
      tools.find((tool) => tool.name === "save_task_label")?.inputSchema
        .properties ?? {},
    );
    expect(fields).toContain("projectId");
    expect(fields).not.toContain("replaceProjectLabels");
    expect(Object.keys(CreateLabel.shape)).toContain("replaceProjectLabels");
    expect(Object.keys(UpdateLabel.shape)).toContain("replaceProjectLabels");
  });

  const viewTools = [
    { tool: "save_view", path: "/api/v1/views" },
    { tool: "save_workspace_view", path: "/api/v1/workspace-views" },
  ] as const;
  const is = (field: string, ...values: string[]) => ({
    field,
    operator: "is",
    values,
  });

  test.each(viewTools)(
    "$tool creates a personal view, and an update changes only the fields it names",
    async ({ tool, path }) => {
      const { workspace, coder, project, asCoder, mcp } = await team();
      const input = {
        ...(tool === "save_view"
          ? { teamId: project.id, viewType: "backlog" }
          : {}),
        name: "Urgent",
        filter: [is("priority", "1")],
        display: { taskGrouping: "priority", fieldLabels: false },
        timeZone: "Asia/Tokyo",
      };
      const create = { ...input, idempotencyKey: "urgent" };
      const created = answered(await call(mcp, tool, create)) as SavedView;
      expect(created).toMatchObject({
        ...input,
        shared: false,
        ownerId: coder.id,
        version: 1,
      });
      expect(answered(await call(mcp, tool, create))).toEqual(created);
      const { id } = created;
      const renamed = answered(
        await call(mcp, tool, { id, version: 1, name: "Now" }),
      );
      expect(renamed).toEqual({
        ...created,
        name: "Now",
        version: 2,
        updatedAt: expect.any(String),
      });
      expect(answered(await call(mcp, tool, { id, version: 2 }))).toEqual(
        renamed,
      );
      const stale = await call(mcp, tool, { id, version: 1, filter: [] });
      expect(stale.isError).toBe(true);
      expect(jsonOf(stale)).toMatchObject({
        type: problemType("precondition-failed"),
        version: 2,
      });
      for (const args of [
        { id, filter: [] },
        { ...input, version: 1 },
        { id, version: 2, idempotencyKey: "again" },
        { id, version: 2, timeZone: "UTC" },
        { ...input, name: undefined },
      ]) {
        const refused = await call(mcp, tool, args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
        expect(refused.structuredContent).toBeUndefined();
      }
      const rest = await send(workspace.app, "GET", path, { as: asCoder });
      expect(rest.body).toEqual({ data: [renamed], nextCursor: null });
    },
  );

  test("save_view replaces the whole filter, and save_workspace_view changes the conditions it names", async () => {
    const { coder, project, mcp } = await team();
    const filter = [is("priority", "1"), is("assignee", coder.id)];
    const save = async (tool: string, args: Record<string, unknown>) =>
      answered(await call(mcp, tool, args)) as SavedView;
    const own = await save("save_view", {
      teamId: project.id,
      name: "Team",
      filter,
    });
    const display = { taskGrouping: "none", groupByProject: true };
    const workspaceView = { name: "All", filter, display };
    const wide = await save("save_workspace_view", workspaceView);
    expect(wide).toMatchObject(workspaceView);
    for (const groupByProject of [true, false])
      for (const part of ["display", "personalDisplay"]) {
        const refused = await call(mcp, "save_workspace_view", {
          id: wide.id,
          version: 1,
          [part]: { groupByProject },
        });
        expect(refused.isError, part).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("groupByProject");
      }
    const change = { version: 1, filter: [is("priority", "2")] };
    expect((await save("save_view", { id: own.id, ...change })).filter).toEqual(
      change.filter,
    );
    expect(
      (await save("save_workspace_view", { id: wide.id, ...change })).filter,
    ).toEqual([is("priority", "2"), is("assignee", coder.id)]);
    expect(
      (
        await save("save_workspace_view", {
          id: wide.id,
          version: 2,
          removeFields: ["assignee"],
        })
      ).filter,
    ).toEqual(change.filter);
  });

  test.each(viewTools)(
    "$tool keeps the API's rules for sharing, hidden teams and personal choices",
    async ({ tool, path }) => {
      const { workspace, mia, project, url, mcp } = await team();
      const hidden = await createProject(workspace, workspace.admin, "OPS");
      const inTeam = tool === "save_view";
      const saved = await send(workspace.app, "POST", path, {
        as: mia.credentials,
        body: {
          ...(inTeam ? { teamId: project.id } : {}),
          name: "Shared",
          shared: true,
        },
      });
      expect(saved.status, saved.text).toBe(201);
      const { id } = saved.body as SavedView;
      const personal = { id, version: 1, personalDisplay: { layout: "board" } };
      for (const [args, problem] of [
        [{ id, version: 1, shared: false }, "forbidden"],
        [personal, "forbidden"],
        [
          inTeam
            ? { teamId: hidden.id, name: "Hidden" }
            : { name: "For everyone", shared: true },
          inTeam ? "not-found" : "forbidden",
        ],
      ] as const) {
        const refused = await call(mcp, tool, args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
        expect(jsonOf(refused)).toMatchObject({ type: problemType(problem) });
      }
      const token = await personalToken(workspace, mia.credentials, [
        "read",
        "tasks:write",
      ]);
      const person = await connect(url, { token: token.secret });
      expect(answered(await call(person, tool, personal))).toMatchObject({
        name: "Shared",
        shared: true,
        version: 1,
      });
      const create = { name: "Own", ...(inTeam && { teamId: project.id }) };
      const both = { name: "Both", personalDisplay: { layout: "list" } };
      const save = async (client: typeof mcp, more: object) => {
        const own = answered(await call(client, tool, create)) as SavedView;
        const display = { ...own.display, layout: "board" };
        const change = { id: own.id, version: 1, display, ...both, ...more };
        return call(client, tool, change);
      };
      const together = { saveTogether: true };
      expect(answered(await save(person, together))).toMatchObject({
        ...both,
        version: 2,
      });
      for (const refused of [save(mcp, together), save(person, {})])
        expect(jsonOf(await refused)).toMatchObject({
          type: problemType("forbidden"),
        });
    },
  );

  test("the read tools answer what the API answers for the same request", async () => {
    const { workspace, mia, coder, project, asCoder, mcp } = await team();
    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Parse the fixtures",
      assigneeId: mia.id,
      delegateId: coder.id,
      handoffNote: "Yours.",
    });
    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Ship the parser",
    });
    for (const type of ["comment", "agent_progress"]) {
      const sent = await send(
        workspace.app,
        "POST",
        "/api/v1/tasks/ENG-1/comments",
        { as: asCoder, body: { body: `A ${type}.`, type } },
      );
      expect(sent.status).toBe(201);
    }
    const label = await send(workspace.app, "POST", "/api/v1/labels", {
      as: workspace.admin,
      body: { name: "Parser", color: "#00aa55", projectId: project.id },
    });
    expect(label.status).toBe(201);

    const reads: [string, Record<string, unknown>, string][] = [
      [
        "get_task",
        { id: "ENG-1", include: "relay,comments" },
        "/api/v1/tasks/ENG-1?include=relay,comments",
      ],
      [
        "list_tasks",
        { holder: "me", open: "true" },
        "/api/v1/tasks?holder=me&open=true",
      ],
      [
        "list_comments",
        { taskId: "ENG-1", type: "agent_progress" },
        "/api/v1/tasks/ENG-1/comments?type=agent_progress",
      ],
      ["list_projects", {}, "/api/v1/projects"],
      ["get_project", { query: "ENG" }, "/api/v1/projects/ENG"],
      [
        "list_task_statuses",
        { project: "ENG" },
        "/api/v1/projects/ENG/statuses",
      ],
      ["list_task_labels", { project: "ENG" }, "/api/v1/labels?project=ENG"],
      ["list_users", { limit: 1 }, "/api/v1/actors?limit=1"],
      ["get_user", { query: mia.id }, `/api/v1/actors/${mia.id}`],
      ["whoami", {}, "/api/v1/me"],
      ["get_workspace", {}, "/api/v1/workspace"],
    ];
    for (const [name, args, path] of reads) {
      const sent = await send(workspace.app, "GET", path, { as: asCoder });
      expect(sent.status, path).toBe(200);
      expect(answered(await call(mcp, name, args)), name).toEqual(sent.body);
    }
  });
});

describe("list_tasks updatedAfter", () => {
  test("list_tasks takes an updatedAfter with a UTC offset as a date-time and filters at the same instant as Z", async () => {
    const { workspace, project, asCoder, mcp } = await team();
    const { tools } = await mcp.listTools();
    const updatedAfter = z
      .object({
        properties: z.object({
          updatedAfter: z.object({
            type: z.literal("string"),
            format: z.literal("date-time"),
            pattern: z.string(),
          }),
        }),
      })
      .parse(tools.find((tool) => tool.name === "list_tasks")?.inputSchema)
      .properties.updatedAfter;
    const pattern = new RegExp(updatedAfter.pattern);
    expect(pattern.test("2026-12-09T09:00:00+09:00")).toBe(true);
    expect(pattern.test("2026-12-09T00:00:00.000Z")).toBe(true);
    expect(pattern.test("2026-12-09T09:00:00")).toBe(false);
    for (const title of ["Earlier", "Later"]) {
      await postTask(workspace, asCoder, { projectId: project.id, title });
    }
    await workspace.pool.query(
      "UPDATE task SET updated_at = CASE title WHEN 'Later' THEN $2::timestamptz ELSE $1::timestamptz END",
      ["2026-12-01T00:00:00Z", "2026-12-01T00:30:00Z"],
    );
    const titlesAfter = async (mark: string) =>
      z
        .object({ data: z.array(z.object({ title: z.string() })) })
        .parse(answered(await call(mcp, "list_tasks", { updatedAfter: mark })))
        .data.map((task) => task.title);
    expect(await titlesAfter("2026-12-01T09:15:00+09:00")).toEqual(["Later"]);
    expect(await titlesAfter("2026-12-01T00:15:00Z")).toEqual(["Later"]);
  });
});

describe("list_tasks creator and activity", () => {
  test("list_tasks takes creator and activity with the myActivityAt sort and answers what GET /api/v1/tasks answers", async () => {
    const { workspace, mia, project, asCoder, mcp } = await team();
    await postTask(workspace, asCoder, {
      projectId: project.id,
      title: "Coder's",
    });
    await postTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Mia's",
    });
    const cases: [Record<string, unknown>, string, string[]][] = [
      [{ creator: "me" }, "creator=me", ["Coder's"]],
      [{ creator: mia.id }, `creator=${mia.id}`, ["Mia's"]],
      [
        { activity: "me", sort: "-myActivityAt" },
        "activity=me&sort=-myActivityAt",
        ["Coder's"],
      ],
    ];
    for (const [args, query, titles] of cases) {
      const sent = await send(workspace.app, "GET", `/api/v1/tasks?${query}`, {
        as: asCoder,
      });
      expect(sent.status, query).toBe(200);
      const result = answered(await call(mcp, "list_tasks", args));
      expect(result, query).toEqual(sent.body);
      expect(
        z
          .object({ data: z.array(z.object({ title: z.string() })) })
          .parse(result)
          .data.map((task) => task.title),
        query,
      ).toEqual(titles);
    }
  });
});

describe("list_tasks waiting", () => {
  test("list_tasks finds what waits longest for a person, and compact keeps since when and whether it waits", async () => {
    const { workspace, mia, project, asCoder, mcp } = await team();
    const statusId = await statusIdOf(workspace, project.key, "unstarted");
    const waits = await newTask(workspace, asCoder, {
      projectId: project.id,
      title: "For Mia",
      statusId,
      assigneeId: mia.id,
    });
    await newTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Mia's own",
      statusId,
      assigneeId: mia.id,
    });
    const args = { holder: mia.id, waiting: true, sort: "holderSince" };
    const sent = await send(
      workspace.app,
      "GET",
      `/api/v1/tasks?holder=${mia.id}&waiting=true&sort=holderSince`,
      { as: asCoder },
    );
    expect(answered(await call(mcp, "list_tasks", args))).toEqual(sent.body);
    expect(
      answered(await call(mcp, "list_tasks", { ...args, compact: true })),
    ).toMatchObject({
      data: [
        {
          identifier: waits.identifier,
          holderSince: waits.createdAt,
          isWaiting: true,
        },
      ],
    });
  });
});

describe("an agent without a webhook", () => {
  test("finds the reply to its question after 21 progress updates, and the note on a task given back to it", {
    timeout: 20_000,
  }, async () => {
    const { workspace, mia, coder, project, mcp } = await team();
    const { identifier } = await newTask(workspace, mia.credentials, {
      projectId: project.id,
      title: "Export the tasks",
      statusId: await statusIdOf(workspace, project.key, "started"),
      assigneeId: mia.id,
      delegateId: coder.id,
    });
    const held = async () => {
      const args = { holder: "me", open: true, compact: true };
      const { data } = answered(await call(mcp, "list_tasks", args)) as {
        data: { identifier: string; holderSince: string }[];
      };
      return data;
    };
    const commentsFrom = async (start?: string) => {
      const found: Comment[] = [];
      let cursor = start;
      for (;;) {
        const { data, nextCursor } = page(Comment).parse(
          answered(
            await call(mcp, "list_comments", {
              taskId: identifier,
              type: "comment",
              limit: 1,
              cursor,
            }),
          ),
        );
        found.push(...data);
        if (nextCursor === null) return { found, cursor };
        cursor = nextCursor;
      }
    };
    const personSays = async (body: string, parentId: string | null) => {
      const path = `/api/v1/tasks/${identifier}/comments`;
      const sent = await send(workspace.app, "POST", path, {
        as: mia.credentials,
        body: { body, parentId },
      });
      return Comment.parse(sent.body);
    };

    const ask = {
      taskId: identifier,
      body: "@mia Should the export include archived tasks?",
      idempotencyKey: randomUUID(),
    };
    const question = Comment.parse(
      answered(await call(mcp, "save_comment", ask)),
    );
    expect(answered(await call(mcp, "save_comment", ask))).toEqual(question);
    for (let i = 1; i <= 21; i += 1)
      answered(
        await call(mcp, "save_comment", {
          taskId: identifier,
          type: "agent_progress",
          body: `Step ${i}`,
        }),
      );
    expect((await commentsFrom()).found).toEqual([question]);

    const reply = await personSays("Yes, include them.", question.id);
    const look = await commentsFrom();
    expect(
      look.found.filter(({ parentId }) => parentId === question.id),
    ).toEqual([reply]);
    const later = await personSays("Only those of this year.", null);
    expect((await commentsFrom(look.cursor)).found).toEqual([reply, later]);

    const [before] = await held();
    expect(before?.identifier).toBe(identifier);
    answered(
      await call(mcp, "save_task", {
        id: identifier,
        delegateId: null,
        handoffNote: "Question: which year starts the export? Name one.",
      }),
    );
    expect(await held()).toEqual([]);
    expect(
      answered(
        await call(mcp, "list_tasks", { holder: mia.id, waiting: true }),
      ),
    ).toMatchObject({ data: [{ identifier }] });

    const givenBack = await send(
      workspace.app,
      "PATCH",
      `/api/v1/tasks/${identifier}`,
      {
        as: mia.credentials,
        body: { delegateId: coder.id, handoffNote: "Start with 2026." },
      },
    );
    expect(givenBack.status, givenBack.text).toBe(200);
    const [after] = await held();
    expect(after?.identifier).toBe(identifier);
    expect(after?.holderSince).not.toBe(before?.holderSince);
    const { relay } = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", { id: identifier, include: "relay" }),
      ),
    );
    expect(
      relay?.findLast(
        ({ change }) => change.changes.delegateId?.to === coder.id,
      )?.handoff,
    ).toMatchObject({ authorId: mia.id, body: "Start with 2026." });
  });
});

describe("list_tasks pullRequest", () => {
  test("list_tasks finds the linked task by the address in pullRequest and in q", async () => {
    const { project, mcp } = await team();
    const url = "https://github.com/acme/web/pull/128";
    for (const [title, linked] of [
      ["Linked", url],
      ["Linked elsewhere", "https://github.com/acme/web/pull/129"],
    ]) {
      answered(
        await call(mcp, "save_task", {
          teamId: project.id,
          title,
          pullRequests: [{ url: linked }],
        }),
      );
    }
    for (const args of [{ pullRequest: url }, { q: url }]) {
      expect(answered(await call(mcp, "list_tasks", args))).toMatchObject({
        data: [{ title: "Linked" }],
        nextCursor: null,
      });
    }
  });
});

async function notifiedPerson() {
  const members = await team();
  const { workspace, mia, project, asCoder, url } = members;
  for (const title of ["Parse the fixtures", "Ship the parser"]) {
    await postTask(workspace, asCoder, {
      projectId: project.id,
      title,
      assigneeId: mia.id,
    });
  }
  await fanOut(database(workspace.pool));
  const asMia = await personalToken(workspace, mia.credentials, [
    "read",
    "tasks:write",
  ]);
  const miaMcp = await connect(url, { token: asMia.secret });
  return { ...members, asMia, miaMcp };
}

async function notifications(
  mcp: Client,
  args: Record<string, unknown> = {},
): Promise<Notification[]> {
  return page(Notification).parse(
    answered(await call(mcp, "get_notifications", args)),
  ).data;
}

describe("the notification tools", () => {
  test("get_notifications takes cursor, limit of 50 by default, and unreadOnly false by default, and mark_notification requires only id", async () => {
    const mcp = await connect("https://resolay.example.test", {
      token: "unused",
    });
    const { tools } = await mcp.listTools();
    const schemaOf = (name: string) =>
      tools.find((tool) => tool.name === name)?.inputSchema;
    expect(schemaOf("get_notifications")).toMatchObject({
      properties: {
        cursor: { type: "string" },
        limit: { type: "integer", default: 50 },
        unreadOnly: { type: "boolean", default: false },
      },
    });
    expect(schemaOf("get_notifications")?.required ?? []).toEqual([]);
    expect(schemaOf("mark_notification")?.required).toEqual(["id"]);
  });

  test("a person's get_notifications answers what GET /notifications answers, and unreadOnly keeps unread notifications only", async () => {
    const { workspace, asMia, asCoder, miaMcp } = await notifiedPerson();
    const [assigned] = await notifications(miaMcp);
    const mentioned = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${assigned?.task.id}/comments`,
      { as: asCoder, body: { body: "@mia which release?" } },
    );
    expect(mentioned.status).toBe(201);
    const { id: commentId } = Comment.parse(mentioned.body);
    await fanOut(database(workspace.pool));
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/notifications?limit=1",
      { as: asMia },
    );
    expect(sent.status).toBe(200);
    expect(
      answered(await call(miaMcp, "get_notifications", { limit: 1 })),
    ).toEqual(sent.body);

    const [newest, older] = await notifications(miaMcp);
    expect(newest?.mentionPreview).toMatchObject({ commentId });
    expect([newest?.task.title, older?.task.title]).toEqual([
      "Ship the parser",
      "Parse the fixtures",
    ]);
    answered(
      await call(miaMcp, "mark_notification", { id: newest?.id, read: true }),
    );
    expect(
      (await notifications(miaMcp, { unreadOnly: true })).map(
        (each) => each.id,
      ),
    ).toEqual([older?.id]);
  });

  test("mark_notification marks a notification read and unread, snoozes it until a time, and a null snoozedUntilAt unsnoozes it", async () => {
    const { miaMcp } = await notifiedPerson();
    const [newest] = await notifications(miaMcp);
    const mark = async (args: Record<string, unknown>) =>
      Notification.parse(
        answered(
          await call(miaMcp, "mark_notification", { id: newest?.id, ...args }),
        ),
      );

    expect((await mark({ read: true })).readAt).not.toBeNull();
    expect((await mark({ read: false })).readAt).toBeNull();

    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const snoozed = await mark({ snoozedUntilAt: until });
    expect(Date.parse(snoozed.snoozedUntilAt ?? "")).toBe(Date.parse(until));
    expect((await notifications(miaMcp)).map((each) => each.id)).not.toContain(
      newest?.id,
    );

    expect((await mark({ snoozedUntilAt: null })).snoozedUntilAt).toBeNull();
    expect((await notifications(miaMcp)).map((each) => each.id)).toContain(
      newest?.id,
    );
  });

  test("mark_notification takes a snoozedUntilAt with a UTC offset as a date-time and answers the same instant in UTC ending in Z", async () => {
    const { miaMcp } = await notifiedPerson();
    const { tools } = await miaMcp.listTools();
    const snoozeTime = z
      .object({
        properties: z.object({
          snoozedUntilAt: z.object({
            anyOf: z.tuple([
              z.object({
                type: z.literal("string"),
                format: z.literal("date-time"),
                pattern: z.string(),
              }),
              z.object({ type: z.literal("null") }),
            ]),
          }),
        }),
      })
      .parse(
        tools.find((tool) => tool.name === "mark_notification")?.inputSchema,
      ).properties.snoozedUntilAt.anyOf[0];
    const pattern = new RegExp(snoozeTime.pattern);
    expect(pattern.test("2026-12-09T09:00:00+09:00")).toBe(true);
    expect(pattern.test("2026-12-09T00:00:00.000Z")).toBe(true);
    expect(pattern.test("2026-12-09T09:00:00")).toBe(false);
    const [newest] = await notifications(miaMcp);
    const instant = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3_600_000);
    const inTokyo = new Date(instant.getTime() + 9 * 3_600_000)
      .toISOString()
      .replace("Z", "+09:00");
    const snoozed = Notification.parse(
      answered(
        await call(miaMcp, "mark_notification", {
          id: newest?.id,
          snoozedUntilAt: inTokyo,
        }),
      ),
    );
    expect(snoozed.snoozedUntilAt).toBe(instant.toISOString());
  });

  test("an agent gets the API's humans-only problem from get_notifications and mark_notification", async () => {
    const { mcp } = await team();
    for (const [name, args] of [
      ["get_notifications", {}],
      ["mark_notification", { id: randomUUID(), read: true }],
    ] as const) {
      const refused = await call(mcp, name, args);
      expect(refused.isError, name).toBe(true);
      expect(jsonOf(refused), name).toMatchObject({
        type: problemType("humans-only"),
        status: 403,
      });
    }
  });

  test("save_task enforces ifMatch on updates and rejects ifMatch without id", async () => {
    const { mcp, project } = await team();
    const rejected = await call(mcp, "save_task", {
      teamId: project.id,
      title: "New",
      ifMatch: 1,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0]).toEqual({
      type: "text",
      text: "ifMatch is only valid when updating a task with id.",
    });

    const created = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          teamId: project.id,
          title: "Versioned",
        }),
      ),
    );
    const updated = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: created.task.identifier,
          ifMatch: created.task.version,
          title: "Versioned 2",
        }),
      ),
    );
    expect(updated.task.version).toBe(created.task.version + 1);

    const stale = await call(mcp, "save_task", {
      id: created.task.identifier,
      ifMatch: created.task.version,
      title: "Stale write",
    });
    expect(stale.isError).toBe(true);
    expect(jsonOf(stale)).toMatchObject({
      status: 412,
      type: problemType("precondition-failed"),
      version: updated.task.version,
    });
  });

  test("save_comment enforces ifMatch on edits, answers a refused edit with the current comment, and rejects ifMatch without id", async () => {
    const { mcp, project } = await team();
    const { task } = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", { teamId: project.id, title: "Noted" }),
      ),
    );
    const save = (args: Record<string, unknown>) =>
      call(mcp, "save_comment", args);
    const at = "2026-01-01T00:00:00.000Z";
    const rejected = await save({ taskId: task.id, body: "New", ifMatch: at });
    expect(rejected.isError).toBe(true);
    expect(rejected.content[0]).toEqual({
      type: "text",
      text: "ifMatch is only valid when editing a comment with id.",
    });

    const { id, createdAt } = Comment.parse(
      answered(await save({ taskId: task.id, body: "First." })),
    );
    const second = Comment.parse(
      answered(await save({ id, body: "Second.", ifMatch: createdAt })),
    );
    const stale = await save({ id, body: "Stale.", ifMatch: createdAt });
    expect(stale.isError).toBe(true);
    expect(jsonOf(stale)).toMatchObject({
      status: 412,
      type: problemType("precondition-failed"),
      comment: second,
    });
    const ifMatch = second.editedAt;
    const third = answered(await save({ id, body: "Third.", ifMatch }));
    expect(third).toMatchObject({ body: "Third." });
    expect((await save({ id, body: "Bad.", ifMatch: "1" })).isError).toBe(true);
  });

  test("save_task and save_comment replay identical idempotencyKey calls, refuse a different body or ifMatch, and reject key on comment edit", async () => {
    const { mcp, project } = await team();
    const taskKey = `task-${randomUUID()}`;
    const first = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          teamId: project.id,
          title: "Idempotent task",
          idempotencyKey: taskKey,
        }),
      ),
    );
    const second = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          teamId: project.id,
          title: "Idempotent task",
          idempotencyKey: taskKey,
        }),
      ),
    );
    expect(second.task.id).toBe(first.task.id);
    const listed = answered(
      await call(mcp, "list_tasks", { q: "Idempotent task" }),
    ) as { data: unknown[] };
    expect(listed.data).toHaveLength(1);

    const reusedTask = await call(mcp, "save_task", {
      teamId: project.id,
      title: "Different task",
      idempotencyKey: taskKey,
    });
    expect(reusedTask.isError).toBe(true);
    expect(jsonOf(reusedTask)).toMatchObject({
      status: 422,
      type: problemType("idempotency-key-reused"),
    });

    const editKey = `edit-${randomUUID()}`;
    const edited = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: first.task.identifier,
          title: "Edited once",
          ifMatch: first.task.version,
          idempotencyKey: editKey,
        }),
      ),
    );
    const replayedEdit = TaskWriteResult.parse(
      answered(
        await call(mcp, "save_task", {
          id: first.task.identifier,
          title: "Edited once",
          ifMatch: first.task.version,
          idempotencyKey: editKey,
        }),
      ),
    );
    expect(replayedEdit.task.version).toBe(edited.task.version);
    const changedIfMatch = await call(mcp, "save_task", {
      id: first.task.identifier,
      title: "Edited once",
      ifMatch: edited.task.version,
      idempotencyKey: editKey,
    });
    expect(changedIfMatch.isError).toBe(true);
    expect(jsonOf(changedIfMatch)).toMatchObject({
      status: 422,
      type: problemType("idempotency-key-reused"),
    });

    const commentKey = `comment-${randomUUID()}`;
    const firstComment = Comment.parse(
      answered(
        await call(mcp, "save_comment", {
          taskId: first.task.identifier,
          body: "Idempotent note",
          idempotencyKey: commentKey,
        }),
      ),
    );
    const secondComment = Comment.parse(
      answered(
        await call(mcp, "save_comment", {
          taskId: first.task.identifier,
          body: "Idempotent note",
          idempotencyKey: commentKey,
        }),
      ),
    );
    expect(secondComment.id).toBe(firstComment.id);

    const reusedComment = await call(mcp, "save_comment", {
      taskId: first.task.identifier,
      body: "Different note",
      idempotencyKey: commentKey,
    });
    expect(reusedComment.isError).toBe(true);
    expect(jsonOf(reusedComment)).toMatchObject({
      status: 422,
      type: problemType("idempotency-key-reused"),
    });

    const keyedEdit = await call(mcp, "save_comment", {
      id: firstComment.id,
      body: "Edited note",
      idempotencyKey: "edit-comment-key",
    });
    expect(keyedEdit.isError).toBe(true);
    expect(keyedEdit.content[0]).toEqual({
      type: "text",
      text: "idempotencyKey can only be used when creating a comment without id.",
    });
  });

  test("read tools warn on ignored unknown arguments in a separate content block, cap names, and omit warning when all arguments are known", async () => {
    const { mcp } = await team();
    const clean = await call(mcp, "list_tasks", { limit: 3 });
    expect(clean.content).toHaveLength(1);
    expect(
      (clean.structuredContent as Record<string, unknown>).warning,
    ).toBeUndefined();

    const warned = await call(mcp, "list_tasks", {
      assignedTo: "me",
      limit: 3,
    });
    expect(warned.isError).toBeFalsy();
    expect(
      (warned.structuredContent as Record<string, unknown>).warning,
    ).toBeUndefined();
    expect(warned.content[1]).toEqual({
      type: "text",
      text: expect.stringContaining("assignedTo"),
    });
    expect(warned.content[1]).toEqual({
      type: "text",
      text: expect.stringContaining("holder"),
    });

    const longName = "a".repeat(80);
    const many = await call(mcp, "whoami", {
      [longName]: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
      f: 6,
      g: 7,
    });
    expect(many.isError).toBeFalsy();
    const warningText = (many.content[1] as { type: "text"; text: string })
      .text;
    expect(warningText).toContain(`${"a".repeat(50)}…`);
    expect(warningText).not.toContain("a".repeat(51));
    expect(warningText).toContain("(+2 more)");
    expect(warningText).toContain("Takes no arguments.");
    expect((await call(mcp, "whoami", {})).content).toHaveLength(1);
  });

  test("tool list describes ID fields, save_task requires teamId or projectId on create, and 404 stays identical for missing and hidden tasks", async () => {
    const { mcp, workspace } = await team();
    const { tools } = await mcp.listTools();
    const propsOf = (toolName: string) =>
      (tools.find(({ name }) => name === toolName)?.inputSchema
        .properties as Record<string, { description?: string }>) ?? {};

    const saveTaskProps = propsOf("save_task");
    expect(saveTaskProps.statusId?.description).toContain(
      "A status ID from list_task_statuses.",
    );
    expect(saveTaskProps.assigneeId?.description).toContain(
      "A person or agent ID from list_users.",
    );
    expect(saveTaskProps.labelIds?.description).toContain(
      "Label IDs from list_task_labels.",
    );
    expect(saveTaskProps.blocks?.description).toContain(
      "Task IDs, or identifiers such as ENG-42.",
    );
    expect(saveTaskProps.id?.description).toContain("ENG-42");

    const saveOutcomeProps = propsOf("save_outcome");
    expect(saveOutcomeProps.leadTeamId?.description).toContain(
      "A team ID from list_teams.",
    );
    expect(saveOutcomeProps.teamIds?.description).toContain(
      "Team IDs from list_teams.",
    );

    const saveCommentProps = propsOf("save_comment");
    expect(saveCommentProps.parentId?.description).toContain(
      "A comment ID from list_comments.",
    );

    const missingTeam = await call(mcp, "save_task", { title: "Missing team" });
    expect(missingTeam.isError).toBe(true);
    expect(missingTeam.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("teamId or projectId"),
    });

    const sdkError = await call(mcp, "list_tasks", { limit: 0 });
    expect(sdkError.isError).toBe(true);
    expect(sdkError.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("MCP error -32602: Input validation error"),
    });

    const hiddenTeam = await createProject(workspace, workspace.admin, "OPS");
    const hiddenTask = await newTask(workspace, workspace.admin, {
      projectId: hiddenTeam.id,
      title: "Hidden",
    });
    const missing = await call(mcp, "get_task", { id: "ENG-99999" });
    const hidden = await call(mcp, "get_task", { id: hiddenTask.id });
    expect(missing.isError).toBe(true);
    expect(hidden.isError).toBe(true);
    expect(hidden).toEqual(missing);
  });

  test("list_tasks accepts JSON booleans and get_task trims spaces around include parts", async () => {
    const { mcp, workspace, project } = await team();
    const task = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Boolean and include check",
    });
    const listed = answered(
      await call(mcp, "list_tasks", {
        open: true,
        blocked: false,
        archived: false,
      }),
    ) as { data: Array<{ id: string }> };
    expect(listed.data.map((t) => t.id)).toContain(task.id);

    const detail = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", {
          id: task.identifier,
          include: "comments, graph",
        }),
      ),
    );
    expect(detail.comments).toEqual([]);
    expect(detail.hasOlderComments).toBe(false);
    expect(detail.graph).toBeDefined();
  });

  test("list_tasks with compact returns a compact projection under a quarter of the full nine-row size, and leaves the default unchanged", async () => {
    const { mcp, workspace, project, coder } = await team();
    const description = "Detailed specification. ".repeat(10);
    for (let i = 0; i < 9; i += 1) {
      await newTask(workspace, workspace.admin, {
        projectId: project.id,
        title: `Task ${i + 1}`,
        description,
        priority: (i % 4) + 1,
        assigneeId: coder.id,
        dueOn: i % 2 === 0 ? `2026-12-0${(i % 8) + 1}` : null,
      });
    }
    const full = await call(mcp, "list_tasks", {
      holder: "me",
      open: true,
      sort: "priorityDueOn",
      limit: 9,
    });
    const compact = await call(mcp, "list_tasks", {
      holder: "me",
      open: true,
      sort: "priorityDueOn",
      limit: 9,
      compact: true,
    });
    const fullBody = answered(full) as { data: Record<string, unknown>[] };
    const compactBody = answered(compact) as {
      data: Record<string, unknown>[];
    };
    expect(fullBody.data).toHaveLength(9);
    expect(compactBody.data).toHaveLength(9);
    expect(fullBody.data[0]?.description).toBe(description);
    expect(Object.keys(compactBody.data[0] ?? {}).sort()).toEqual([
      "dueOn",
      "holderSince",
      "identifier",
      "isBlocked",
      "isWaiting",
      "priority",
      "statusId",
      "title",
    ]);
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(full)) / 4,
    );
  });

  test("get_task with include=comments sets hasOlderComments only when more than 20 discussion comments exist", async () => {
    const { mcp, workspace, project, asCoder } = await team();
    const task = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Many comments",
    });
    const plain = TaskDetail.parse(
      answered(await call(mcp, "get_task", { id: task.identifier })),
    );
    expect(plain.hasOlderComments).toBeUndefined();
    for (let i = 0; i < 20; i += 1) {
      await send(workspace.app, "POST", `/api/v1/tasks/${task.id}/comments`, {
        as: asCoder,
        body: { body: `Note ${i}` },
      });
    }
    const atCap = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", {
          id: task.identifier,
          include: "comments",
        }),
      ),
    );
    expect(atCap.comments).toHaveLength(20);
    expect(atCap.hasOlderComments).toBe(false);

    await send(workspace.app, "POST", `/api/v1/tasks/${task.id}/comments`, {
      as: asCoder,
      body: { body: "Note 20" },
    });
    const overCap = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", {
          id: task.identifier,
          include: "comments",
        }),
      ),
    );
    expect(overCap.comments).toHaveLength(20);
    expect(overCap.hasOlderComments).toBe(true);
  });

  test("list_events returns plain comments on held tasks, mentions, and hand-offs in one call, advances the cursor, bounds text, hides left teams, and surfaces pruned cursors", {
    timeout: 20_000,
  }, async () => {
    const { workspace, mia, coder, project, asCoder, url } = await team();
    const ops = await createProject(workspace, workspace.admin, "OPS");
    await setMember(workspace, ops.key, mia.id);
    await setMember(workspace, ops.key, coder.id);
    const other = await addAgentCreatedBy(workspace, mia, "other");
    await setMember(workspace, project.key, other.id);

    const requests: { method: string; path: string }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const target = new URL(String(input));
      requests.push({ method: init?.method ?? "GET", path: target.pathname });
      return fetch(input, init);
    };
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await createMcpServer(
      createClient({ baseUrl: url, token: asCoder.secret, fetch: fetcher }),
      { actor: { id: coder.id, kind: "agent" } },
    ).connect(theirs);
    const mcp = new Client({ name: "agent", version: "0.0.0" });
    await mcp.connect(mine);

    const held = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Question task",
      assigneeId: mia.id,
      delegateId: coder.id,
      handoffNote: "Start here.",
    });
    const unheld = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Other task",
      assigneeId: mia.id,
    });
    const opsTask = await newTask(workspace, workspace.admin, {
      projectId: ops.id,
      title: "Ops task",
      assigneeId: mia.id,
      delegateId: coder.id,
    });
    const handedAway = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Reassigned away",
      assigneeId: mia.id,
      delegateId: coder.id,
    });
    await send(workspace.app, "PATCH", `/api/v1/tasks/${handedAway.id}`, {
      as: mia.credentials,
      body: { delegateId: other.id, handoffNote: "Moving to other" },
    });

    await send(workspace.app, "POST", `/api/v1/tasks/${held.id}/comments`, {
      as: asCoder,
      body: { body: "Should I include archived items?" },
    });
    const answerComment = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${held.id}/comments`,
      {
        as: mia.credentials,
        body: { body: "Yes, include archived items." },
      },
    );
    expect(answerComment.status).toBe(201);
    const answerId = (answerComment.body as { id: string }).id;

    const longBody = `@coder ${"x".repeat(600)}`;
    const mentionComment = await send(
      workspace.app,
      "POST",
      `/api/v1/tasks/${unheld.id}/comments`,
      {
        as: mia.credentials,
        body: { body: longBody },
      },
    );
    expect(mentionComment.status).toBe(201);
    const mentionId = (mentionComment.body as { id: string }).id;

    await send(workspace.app, "POST", `/api/v1/tasks/${unheld.id}/comments`, {
      as: mia.credentials,
      body: { body: "Unrelated comment on unheld task." },
    });
    await send(workspace.app, "POST", `/api/v1/tasks/${opsTask.id}/comments`, {
      as: mia.credentials,
      body: { body: "Secret ops answer" },
    });

    await send(
      workspace.app,
      "DELETE",
      `/api/v1/teams/${ops.key}/members/${coder.id}`,
      { as: workspace.admin },
    );

    requests.length = 0;
    const first = answered(await call(mcp, "list_events", {})) as {
      since: string;
      nextAfter: number;
      hasMore: boolean;
      items: {
        seq: number;
        at: string;
        kind: string;
        task: string;
        actor: { id: string; kind: string };
        commentId: string | null;
        text: string | null;
        truncated?: boolean;
      }[];
    };
    expect(requests).toEqual([{ method: "GET", path: "/api/v1/events" }]);
    expect(Date.parse(first.since)).toBeGreaterThan(Date.now() - 86_460_000);
    expect(Date.parse(first.since)).toBeLessThanOrEqual(
      Date.now() - 86_340_000,
    );
    expect(first.hasMore).toBe(false);
    expect(first.items.map((item) => [item.kind, item.task])).toEqual([
      ["handoff", held.identifier],
      ["handoff", handedAway.identifier],
      ["comment", held.id],
      ["mention", unheld.identifier],
    ]);
    expect(first.items[0]).toMatchObject({
      kind: "handoff",
      task: held.identifier,
      text: "Start here.",
    });
    expect(first.items[2]).toMatchObject({
      kind: "comment",
      task: held.id,
      actor: { id: mia.id, kind: "human" },
      commentId: answerId,
      text: "Yes, include archived items.",
    });
    expect(
      TaskDetail.parse(
        answered(await call(mcp, "get_task", { id: first.items[2]?.task })),
      ).identifier,
    ).toBe(held.identifier);
    expect(first.items[3]).toMatchObject({
      kind: "mention",
      task: unheld.identifier,
      actor: { id: mia.id, kind: "human" },
      commentId: mentionId,
      truncated: true,
    });
    expect([...(first.items[3]?.text ?? "")].length).toBe(500);
    expect(first.items[3]?.text?.endsWith("…")).toBe(true);
    expect(JSON.stringify(first)).not.toContain("Secret ops answer");
    expect(JSON.stringify(first)).not.toContain("Moving to other");
    expect(JSON.stringify(first)).not.toContain(
      "Should I include archived items?",
    );

    requests.length = 0;
    const both = await call(mcp, "list_events", {
      after: first.nextAfter,
      since: first.since,
    });
    expect(both.isError).toBe(true);
    expect(requests).toEqual([]);

    requests.length = 0;
    const second = answered(
      await call(mcp, "list_events", { after: first.nextAfter }),
    ) as { items: unknown[]; nextAfter: number; since?: string };
    expect(requests).toEqual([{ method: "GET", path: "/api/v1/events" }]);
    expect(second.items).toEqual([]);
    expect(second.nextAfter).toBe(first.nextAfter);
    expect(second.since).toBeUndefined();

    const oldSeq = first.items[2]?.seq;
    const recentSeq = first.items[3]?.seq;
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '25 hours' WHERE seq <= $1",
      [oldSeq],
    );
    await workspace.pool.query(
      "UPDATE event SET occurred_at = now() - interval '1 hour' WHERE seq = $1",
      [recentSeq],
    );
    const defaultWindow = answered(await call(mcp, "list_events", {})) as {
      since: string;
      items: { seq: number; commentId: string | null }[];
    };
    expect(defaultWindow.items.map((item) => item.commentId)).toEqual([
      mentionId,
    ]);

    const earlier = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const wider = answered(
      await call(mcp, "list_events", { since: earlier }),
    ) as {
      since: string;
      items: { commentId: string | null }[];
    };
    expect(wider.since).toBe(earlier);
    expect(wider.items.map((item) => item.commentId)).toEqual(
      expect.arrayContaining([answerId, mentionId]),
    );

    await workspace.pool.query("DELETE FROM event WHERE seq <= $1", [
      first.nextAfter - 1,
    ]);
    const tooOld = await call(mcp, "list_events", { after: 0 });
    expect(tooOld.isError).toBe(true);
    expect(jsonOf(tooOld)).toMatchObject({
      status: 410,
      type: problemType("events-pruned"),
      oldestSeq: first.nextAfter,
    });

    const restSince = await send(
      workspace.app,
      "GET",
      `/api/v1/events?since=${encodeURIComponent(earlier)}`,
      { as: asCoder },
    );
    expect(restSince.status).toBe(200);

    const afterPrune = answered(await call(mcp, "list_events", {})) as {
      since: string;
      nextAfter: number;
      items: unknown[];
    };
    expect(afterPrune.since).toBeTruthy();
    expect(afterPrune.nextAfter).toBe(first.nextAfter);
    await mcp.close();
  });

  test("bare get_task includes only the current hand-over note and stays smaller than include=relay", async () => {
    const { mcp, workspace, mia, coder, project } = await team();
    const task = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Multi-round task",
      assigneeId: mia.id,
      delegateId: coder.id,
      handoffNote: "Round 1 note.",
    });
    await send(workspace.app, "PATCH", `/api/v1/tasks/${task.id}`, {
      as: mia.credentials,
      body: { delegateId: null, handoffNote: "Round 2 back to mia." },
    });
    await send(workspace.app, "PATCH", `/api/v1/tasks/${task.id}`, {
      as: mia.credentials,
      body: { delegateId: coder.id, handoffNote: "Round 3 final instruction." },
    });

    const bare = TaskDetail.parse(
      answered(await call(mcp, "get_task", { id: task.identifier })),
    );
    expect(bare.currentHandoff).toMatchObject({
      actorId: mia.id,
      body: "Round 3 final instruction.",
    });
    expect(bare.relay).toBeUndefined();
    expect(JSON.stringify(bare)).not.toContain("Round 1 note.");

    const withRelay = TaskDetail.parse(
      answered(
        await call(mcp, "get_task", { id: task.identifier, include: "relay" }),
      ),
    );
    expect(Buffer.byteLength(JSON.stringify(bare))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(withRelay)),
    );
  });

  test("list_tasks accepts several status types, list_users filters by handle or name, save_task example uses a default status, and get_task_status error names team", async () => {
    const { mcp, workspace, mia, coder, project } = await team();
    const backlog = await statusIdOf(workspace, project.key, "backlog");
    const unstarted = await statusIdOf(workspace, project.key, "unstarted");
    const started = await statusIdOf(workspace, project.key, "started");
    const tBacklog = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Backlog item",
      statusId: backlog,
    });
    const tTodo = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Todo item",
      statusId: unstarted,
    });
    const tActive = await newTask(workspace, workspace.admin, {
      projectId: project.id,
      title: "Active item",
      statusId: started,
    });

    const multi = answered(
      await call(mcp, "list_tasks", {
        team: project.key,
        statusType: ["unstarted", "started"],
      }),
    ) as { data: { id: string }[] };
    expect(multi.data.map((row) => row.id).sort()).toEqual(
      [tTodo.id, tActive.id].sort(),
    );
    expect(multi.data.map((row) => row.id)).not.toContain(tBacklog.id);

    const single = answered(
      await call(mcp, "list_tasks", {
        team: project.key,
        statusType: "started",
      }),
    ) as { data: { id: string }[] };
    expect(single.data.map((row) => row.id)).toEqual([tActive.id]);

    const byHandle = answered(
      await call(mcp, "list_users", { handle: "coder" }),
    ) as { data: { id: string }[] };
    expect(byHandle.data.map((u) => u.id)).toEqual([coder.id]);

    const byQuery = answered(await call(mcp, "list_users", { q: "@mia" })) as {
      data: { id: string }[];
    };
    expect(byQuery.data.map((u) => u.id)).toEqual([mia.id]);

    const systemQuery = answered(
      await call(mcp, "list_users", { q: "system" }),
    ) as { data: { kind: string }[] };
    expect(systemQuery.data.every((u) => u.kind !== "system")).toBe(true);

    const unmatched = await call(mcp, "get_task_status", {
      team: project.key,
      name: "Nonexistent",
    });
    expect(unmatched.isError).toBe(true);
    expect(unmatched.content).toEqual([
      { type: "text", text: "No status of the team matches." },
    ]);

    const { tools } = await mcp.listTools();
    const saveTask = tools.find((tool) => tool.name === "save_task");
    expect(saveTask?.description).toContain("In Progress");
    expect(saveTask?.description).not.toContain("In Review");
  });
});
