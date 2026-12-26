import { readFileSync } from "node:fs";
import {
  McpServer,
  type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CreateComment,
  CreateLabel,
  CreateLabelRequest,
  CreateOutcome,
  CreateTask,
  CreateTaskRequest,
  createCommentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createTaskRoute,
  deleteCommentRoute,
  getActorRoute,
  getOutcomeRoute,
  getProjectRoute,
  getTaskRoute,
  getTeamRoute,
  getWorkspaceRoute,
  LabelScopeInput,
  listActorsRoute,
  listCommentsRoute,
  listLabelsRoute,
  listNotificationsRoute,
  listOutcomesRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listTeamsRoute,
  meRoute,
  OutcomeListQuery,
  OutcomeState,
  type Scope,
  StatusId,
  TaskListInput,
  teamAlias,
  UpdateComment,
  UpdateLabel,
  UpdateNotification,
  UpdateOutcome,
  UpdateTask,
  UpdateTaskRequest,
  updateCommentRoute,
  updateLabelRoute,
  updateNotificationRoute,
  updateOutcomeRoute,
  updateTaskRoute,
  withGraphTeamIds,
  withTeamId,
} from "@resolay/schema";
import { type Client, ProblemError } from "@resolay/sdk";
import { z } from "zod";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

type Answer = Record<string, unknown> | undefined;

function resultOf(body: Answer): CallToolResult {
  return body === undefined
    ? { content: [] }
    : {
        content: [{ type: "text", text: JSON.stringify(body) }],
        structuredContent: body,
      };
}

function refused(error: unknown): CallToolResult {
  if (!(error instanceof ProblemError)) throw error;
  return { ...resultOf(error.problem), isError: true };
}

async function answer(call: () => Promise<Answer>): Promise<CallToolResult> {
  try {
    return resultOf(await call());
  } catch (error) {
    return refused(error);
  }
}

const noMatchingStatus: CallToolResult = {
  content: [{ type: "text", text: "No status of the project matches." }],
  isError: true,
};

function invalid(error: z.ZodError): CallToolResult {
  return {
    content: [{ type: "text", text: z.prettifyError(error) }],
    isError: true,
  };
}

function flag(value: boolean | undefined): "true" | "false" | undefined {
  if (value === undefined) return undefined;
  return value ? "true" : "false";
}

const NewComment = CreateComment.extend({
  taskId: createCommentRoute.request.params.shape.ref,
});

const toolScopes = {
  get_task: "read",
  list_tasks: "read",
  save_task: "tasks:write",
  list_comments: "read",
  save_comment: "comments:write",
  delete_comment: "comments:write",
  list_projects: "read",
  get_project: "read",
  list_teams: "read",
  get_team: "read",
  list_outcomes: "read",
  get_outcome: "read",
  save_outcome: "tasks:write",
  list_task_statuses: "read",
  get_task_status: "read",
  list_task_labels: "read",
  save_task_label: "tasks:write",
  list_users: "read",
  get_user: "read",
  whoami: "read",
  get_workspace: "read",
  get_notifications: "read",
  mark_notification: "tasks:write",
} as const satisfies Record<
  string,
  Extract<Scope, "read" | "tasks:write" | "comments:write">
>;

type ToolName = keyof typeof toolScopes;

export const writeToolScopes: ReadonlyMap<string, Scope> = new Map(
  Object.entries(toolScopes).filter(([, scope]) => scope !== "read"),
);

type ToolDefinition<Input extends z.ZodObject | undefined> = {
  description: string;
  inputSchema?: Input;
};

export function createMcpServer(
  client: Client,
  { readOnly = false }: { readOnly?: boolean } = {},
): McpServer {
  const server = new McpServer({ name: "resolay", version });

  function register<Input extends z.ZodObject | undefined = undefined>(
    name: ToolName,
    definition: ToolDefinition<Input>,
    callback: ToolCallback<Input>,
  ): void {
    if (readOnly && writeToolScopes.has(name)) return;
    server.registerTool(name, definition, callback);
  }

  register(
    "get_task",
    {
      description:
        "Get a task by its identifier or ID, with `include` naming any of relay, graph, comments, and pullRequests.",
      inputSchema: z.object({
        id: getTaskRoute.request.params.shape.ref,
        ...getTaskRoute.request.query.shape,
      }),
    },
    ({ id, include }) =>
      answer(async () => {
        const task = await client.request(getTaskRoute, {
          params: { ref: id },
          query: { include: include.join(",") },
        });
        return {
          ...withTeamId(task),
          ...(task.graph ? { graph: withGraphTeamIds(task.graph) } : {}),
        };
      }),
  );

  register(
    "list_tasks",
    {
      description: "List tasks that match the filters.",
      inputSchema: TaskListInput,
    },
    ({ open, blocked, archived, ...query }) =>
      answer(async () => {
        const page = await client.request(listTasksRoute, {
          query: {
            ...query,
            open: flag(open),
            blocked: flag(blocked),
            archived: flag(archived),
          },
        });
        return { ...page, data: page.data.map(withTeamId) };
      }),
  );

  register(
    "save_task",
    {
      description:
        "Create a task, or update the task named by `id`. `pullRequests` adds links and `removePullRequests` removes them, while `labelIds` replaces the task's labels.",
      inputSchema: z
        .strictObject({
          id: updateTaskRoute.request.params.shape.ref,
          ...CreateTask.shape,
          teamId: CreateTask.shape.projectId,
          ...UpdateTask.shape,
        })
        .partial(),
    },
    ({ id, ...fields }) => {
      if (id === undefined) {
        const body = CreateTaskRequest.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(async () => {
          const result = await client.request(createTaskRoute, {
            body: body.data,
          });
          return { ...result, task: withTeamId(result.task) };
        });
      }
      const body = UpdateTaskRequest.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(async () => {
        const result = await client.request(updateTaskRoute, {
          params: { ref: id },
          body: body.data,
        });
        return { ...result, task: withTeamId(result.task) };
      });
    },
  );

  register(
    "list_comments",
    {
      description: "List a task's comments, oldest first.",
      inputSchema: z.object({
        taskId: listCommentsRoute.request.params.shape.ref,
        ...listCommentsRoute.request.query.shape,
      }),
    },
    ({ taskId, ...query }) =>
      answer(() =>
        client.request(listCommentsRoute, { params: { ref: taskId }, query }),
      ),
  );

  register(
    "save_comment",
    {
      description:
        "Post a comment on a task, or edit the comment named by `id`.",
      inputSchema: z
        .strictObject({
          id: updateCommentRoute.request.params.shape.id,
          taskId: NewComment.shape.taskId,
          body: NewComment.shape.body,
          type: NewComment.shape.type.unwrap(),
          parentId: NewComment.shape.parentId.unwrap(),
        })
        .partial(),
    },
    ({ id, ...fields }) => {
      if (id === undefined) {
        const comment = NewComment.safeParse(fields);
        if (!comment.success) return invalid(comment.error);
        const { taskId, ...body } = comment.data;
        return answer(() =>
          client.request(createCommentRoute, { params: { ref: taskId }, body }),
        );
      }
      const body = UpdateComment.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(updateCommentRoute, { params: { id }, body: body.data }),
      );
    },
  );

  register(
    "delete_comment",
    {
      description: "Delete a comment you wrote.",
      inputSchema: deleteCommentRoute.request.params,
    },
    ({ id }) =>
      answer(() => client.request(deleteCommentRoute, { params: { id } })),
  );

  register(
    "list_projects",
    {
      description:
        "Teams (named projects in API version 1). List the teams you can see.",
      inputSchema: listProjectsRoute.request.query,
    },
    (query) => answer(() => client.request(listProjectsRoute, { query })),
  );

  register(
    "get_project",
    {
      description:
        "Teams (named projects in API version 1). Get a team by its key.",
      inputSchema: z.object({
        query: getProjectRoute.request.params.shape.key,
      }),
    },
    ({ query }) =>
      answer(() => client.request(getProjectRoute, { params: { key: query } })),
  );

  register(
    "list_teams",
    {
      description: "List the teams you can see.",
      inputSchema: listTeamsRoute.request.query,
    },
    (query) => answer(() => client.request(listTeamsRoute, { query })),
  );

  register(
    "get_team",
    {
      description: "Get a team by its key.",
      inputSchema: z.object({ query: getTeamRoute.request.params.shape.key }),
    },
    ({ query }) =>
      answer(() => client.request(getTeamRoute, { params: { key: query } })),
  );

  register(
    "list_outcomes",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. List the projects you can see.",
      inputSchema: OutcomeListQuery.extend({
        state: z.union([OutcomeState, z.array(OutcomeState).min(1)]).optional(),
        archived: z.boolean().optional(),
      }).strict(),
    },
    ({ archived, ...query }) =>
      answer(() =>
        client.request(listOutcomesRoute, {
          query: { ...query, archived: flag(archived) },
        }),
      ),
  );

  register(
    "get_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. Get a project by its ID.",
      inputSchema: getOutcomeRoute.request.params.strict(),
    },
    (params) => answer(() => client.request(getOutcomeRoute, { params })),
  );

  register(
    "save_outcome",
    {
      description:
        "Projects (named outcomes in API version 1): an outcome that several teams share. To create, omit `id` and `version` and supply `name` and `leadTeamId`. To edit, supply `id` and its previously read `version` along with the fields to update.",
      inputSchema: z
        .strictObject({
          id: getOutcomeRoute.request.params.shape.id.describe(
            "Required to edit. Omit to create.",
          ),
          version: z
            .int()
            .positive()
            .describe(
              "Required to edit: the version last read. Omit to create.",
            ),
          ...UpdateOutcome.shape,
          name: UpdateOutcome.shape.name.describe("Required to create."),
          leadTeamId: UpdateOutcome.shape.leadTeamId.describe(
            "Required to create.",
          ),
        })
        .partial(),
    },
    ({ id, version, ...fields }) => {
      if (id === undefined) {
        const noVersion = z
          .object({ version: z.never().optional() })
          .safeParse({ version });
        if (!noVersion.success) return invalid(noVersion.error);
        const body = CreateOutcome.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client.request(createOutcomeRoute, { body: body.data }),
        );
      }
      const checked = z
        .object({ version: z.int().positive() })
        .safeParse({ version });
      if (!checked.success) return invalid(checked.error);
      const body = UpdateOutcome.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(updateOutcomeRoute, {
          params: { id },
          headers: { "if-match": `"${checked.data.version}"` },
          body: body.data,
        }),
      );
    },
  );

  const teamKey = listStatusesRoute.request.params.shape.key;
  const StatusScopeInput = z.object({
    project: teamKey.optional(),
    team: teamKey.optional(),
  });
  const StatusScope = teamAlias(
    z.object({ project: teamKey }),
    "project",
    "team",
  );

  register(
    "list_task_statuses",
    {
      description: "List a team's task statuses in order.",
      inputSchema: StatusScopeInput,
    },
    (scope) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      return answer(async () => {
        const page = await client.request(listStatusesRoute, {
          params: { key: key.data.project },
        });
        return { ...page, data: page.data.map(withTeamId) };
      });
    },
  );

  register(
    "get_task_status",
    {
      description: "Get a team's task status by its ID or name.",
      inputSchema: StatusScopeInput.extend({
        id: StatusId.optional(),
        name: z.string().optional(),
      }),
    },
    async ({ id, name, ...scope }) => {
      const key = StatusScope.safeParse(scope);
      if (!key.success) return invalid(key.error);
      try {
        const { data } = await client.request(listStatusesRoute, {
          params: { key: key.data.project },
        });
        const status = data.find(
          (each) => each.id === id || each.name === name,
        );
        return status === undefined
          ? noMatchingStatus
          : resultOf(withTeamId(status));
      } catch (error) {
        return refused(error);
      }
    },
  );

  register(
    "list_task_labels",
    {
      description:
        "List workspace-wide labels, and a team's labels when `team` or `project` is set.",
      inputSchema: LabelScopeInput,
    },
    (query) =>
      answer(async () => {
        const page = await client.request(listLabelsRoute, { query });
        return { ...page, data: page.data.map(withTeamId) };
      }),
  );

  register(
    "save_task_label",
    {
      description: "Create a label, or update the label named by `id`.",
      inputSchema: z
        .strictObject({
          id: updateLabelRoute.request.params.shape.id,
          ...UpdateLabel.omit({ replaceProjectLabels: true }).shape,
          projectId: CreateLabel.shape.projectId.unwrap(),
          teamId: CreateLabel.shape.projectId.unwrap(),
        })
        .partial(),
    },
    ({ id, ...fields }) => {
      if (id === undefined) {
        const body = CreateLabelRequest.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client
            .request(createLabelRoute, { body: body.data })
            .then(withTeamId),
        );
      }
      const body = UpdateLabel.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client
          .request(updateLabelRoute, { params: { id }, body: body.data })
          .then(withTeamId),
      );
    },
  );

  register(
    "list_users",
    {
      description: "List active people and agents.",
      inputSchema: listActorsRoute.request.query,
    },
    (query) => answer(() => client.request(listActorsRoute, { query })),
  );

  register(
    "get_user",
    {
      description: "Get a person or agent by ID.",
      inputSchema: z.object({ query: getActorRoute.request.params.shape.id }),
    },
    ({ query }) =>
      answer(() => client.request(getActorRoute, { params: { id: query } })),
  );

  register("whoami", { description: "Get the calling person or agent." }, () =>
    answer(async () => {
      const caller = await client.request(meRoute);
      return { ...caller, teams: caller.projects };
    }),
  );

  register("get_workspace", { description: "Get the workspace." }, () =>
    answer(() => client.request(getWorkspaceRoute)),
  );

  register(
    "get_notifications",
    {
      description:
        "Get a page of your inbox notifications, one per task, newest first. Snoozed and archived notifications are left out.",
      inputSchema: z.object({
        cursor: listNotificationsRoute.request.query.shape.cursor,
        limit: listNotificationsRoute.request.query.shape.limit,
        unreadOnly: z.boolean().default(false),
      }),
    },
    ({ unreadOnly, ...query }) =>
      answer(async () => {
        const page = await client.request(listNotificationsRoute, {
          query: { ...query, unreadOnly: flag(unreadOnly) },
        });
        return {
          ...page,
          data: page.data.map((notice) => ({
            ...notice,
            task: withTeamId(notice.task),
          })),
        };
      }),
  );

  register(
    "mark_notification",
    {
      description:
        "Mark an inbox notification as read or unread, or snooze or unsnooze it. A `snoozedUntilAt` of null unsnoozes it.",
      inputSchema: z.object({
        ...updateNotificationRoute.request.params.shape,
        ...UpdateNotification.shape,
      }),
    },
    ({ id, ...body }) =>
      answer(async () => {
        const notice = await client.request(updateNotificationRoute, {
          params: { id },
          body,
        });
        return { ...notice, task: withTeamId(notice.task) };
      }),
  );

  return server;
}
