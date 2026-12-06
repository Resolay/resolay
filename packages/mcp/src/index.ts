import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CreateComment,
  CreateTask,
  createCommentRoute,
  createTaskRoute,
  deleteCommentRoute,
  getActorRoute,
  getProjectRoute,
  getTaskRoute,
  listActorsRoute,
  listCommentsRoute,
  listLabelsRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  meRoute,
  UpdateComment,
  UpdateTask,
  updateCommentRoute,
  updateTaskRoute,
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

async function answer(call: () => Promise<Answer>): Promise<CallToolResult> {
  try {
    return resultOf(await call());
  } catch (error) {
    if (!(error instanceof ProblemError)) throw error;
    return { ...resultOf(error.problem), isError: true };
  }
}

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

export function createMcpServer(client: Client): McpServer {
  const server = new McpServer({ name: "resolay", version });

  server.registerTool(
    "get_task",
    {
      description:
        "Get a task by its identifier or ID, with `include` naming any of relay, graph, and comments.",
      inputSchema: z.object({
        id: getTaskRoute.request.params.shape.ref,
        ...getTaskRoute.request.query.shape,
      }),
    },
    ({ id, include }) =>
      answer(() =>
        client.request(getTaskRoute, {
          params: { ref: id },
          query: { include: include.join(",") },
        }),
      ),
  );

  server.registerTool(
    "list_tasks",
    {
      description: "List tasks that match the filters.",
      inputSchema: listTasksRoute.request.query,
    },
    ({ open, blocked, archived, ...query }) =>
      answer(() =>
        client.request(listTasksRoute, {
          query: {
            ...query,
            open: flag(open),
            blocked: flag(blocked),
            archived: flag(archived),
          },
        }),
      ),
  );

  server.registerTool(
    "save_task",
    {
      description: "Create a task, or update the task named by `id`.",
      inputSchema: z
        .strictObject({
          id: updateTaskRoute.request.params.shape.ref,
          ...CreateTask.shape,
          ...UpdateTask.shape,
        })
        .partial(),
    },
    ({ id, ...fields }) => {
      if (id === undefined) {
        const body = CreateTask.safeParse(fields);
        if (!body.success) return invalid(body.error);
        return answer(() =>
          client.request(createTaskRoute, { body: body.data }),
        );
      }
      const body = UpdateTask.safeParse(fields);
      if (!body.success) return invalid(body.error);
      return answer(() =>
        client.request(updateTaskRoute, {
          params: { ref: id },
          body: body.data,
        }),
      );
    },
  );

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
    "delete_comment",
    {
      description: "Delete a comment you wrote.",
      inputSchema: deleteCommentRoute.request.params,
    },
    ({ id }) =>
      answer(() => client.request(deleteCommentRoute, { params: { id } })),
  );

  server.registerTool(
    "list_projects",
    {
      description: "List the projects you can see.",
      inputSchema: listProjectsRoute.request.query,
    },
    (query) => answer(() => client.request(listProjectsRoute, { query })),
  );

  server.registerTool(
    "get_project",
    {
      description: "Get a project by its key.",
      inputSchema: z.object({
        query: getProjectRoute.request.params.shape.key,
      }),
    },
    ({ query }) =>
      answer(() => client.request(getProjectRoute, { params: { key: query } })),
  );

  server.registerTool(
    "list_task_statuses",
    {
      description: "List a project's task statuses in order.",
      inputSchema: z.object({
        project: listStatusesRoute.request.params.shape.key,
      }),
    },
    ({ project }) =>
      answer(() =>
        client.request(listStatusesRoute, { params: { key: project } }),
      ),
  );

  server.registerTool(
    "list_task_labels",
    {
      description:
        "List workspace-wide labels, and a project's labels when `project` is set.",
      inputSchema: listLabelsRoute.request.query,
    },
    (query) => answer(() => client.request(listLabelsRoute, { query })),
  );

  server.registerTool(
    "list_users",
    {
      description: "List active people and agents.",
      inputSchema: listActorsRoute.request.query,
    },
    (query) => answer(() => client.request(listActorsRoute, { query })),
  );

  server.registerTool(
    "get_user",
    {
      description: "Get yourself with `me`, or a person or agent by ID.",
      inputSchema: z.object({
        query: z.union([
          z.literal("me"),
          getActorRoute.request.params.shape.id,
        ]),
      }),
    },
    ({ query }) =>
      answer(() =>
        query === "me"
          ? client.request(meRoute)
          : client.request(getActorRoute, { params: { id: query } }),
      ),
  );

  return server;
}
