import { createRoute, z } from "@hono/zod-openapi";
import { authenticated } from "./auth.ts";
import {
  createInitiativeRoute,
  getInitiativeRoute,
  planningNotice,
} from "./initiatives.ts";
import { problemResponse } from "./problem.ts";
import { RequiredWorkTask } from "./required-work.ts";
import { Task, TaskId } from "./tasks.ts";

const { teamId, outcomeId, statusType, origin } = RequiredWorkTask.shape;

export const InitiativeTask = Task.pick({
  id: true,
  identifier: true,
  title: true,
  statusId: true,
})
  .extend({
    teamId,
    outcomeId,
    statusType,
    archived: z.boolean(),
    inScope: z.boolean().openapi({
      description: "Whether the task is in a project linked to the initiative.",
    }),
    origin: z.nullable(origin).openapi({
      description: "`null` when the initiative never required the task.",
    }),
    included: z.boolean().openapi({
      description: "Whether the initiative requires the task now.",
    }),
    etag: z.string().openapi({
      description:
        "Send it unchanged, with its quotes, as `If-Match`. It changes with every field except the title and identifier, with each of your own changes, and when `admin mark-restored` runs after a database restore.",
    }),
  })
  .openapi("InitiativeTask");
export type InitiativeTask = z.infer<typeof InitiativeTask>;

const SaveInitiativeTask = z
  .strictObject({
    included: z.boolean().openapi({
      description:
        "`true` adds the task or restores an excluded one. `false` excludes it.",
    }),
  })
  .openapi("SaveInitiativeTask");

const shared = {
  tags: ["Planning"],
  security: authenticated,
  path: "/api/v1/initiatives/{id}/tasks/{taskId}" as const,
};
const params = getInitiativeRoute.request.params.extend({ taskId: TaskId });
const responses = {
  ...getInitiativeRoute.responses,
  200: {
    ...getInitiativeRoute.responses[200],
    description: "The task and its place in the initiative.",
    content: { "application/json": { schema: InitiativeTask } },
  },
  404: problemResponse(
    "The initiative or task is unknown or hidden, or the task is outside the linked projects. You can still read and exclude a required task outside them when you can open the team and project where it last was in one.",
  ),
};

export const getInitiativeTaskRoute = createRoute({
  ...shared,
  method: "get",
  operationId: "getInitiativeTask",
  description: `${planningNotice} Gets one task and its place in the initiative, also before the initiative requires it.`,
  request: { params },
  responses,
});

const { shape } = createInitiativeRoute.request.headers;

export const saveInitiativeTaskRoute = createRoute({
  ...shared,
  method: "put",
  operationId: "saveInitiativeTask",
  description: `${planningNotice} Adds one task to what the initiative requires, excludes it or restores it. An archived task can only be excluded. A request that changes nothing is not recorded. Needs the \`read\` and \`tasks:write\` scopes.`,
  request: {
    params,
    headers: z.object({
      "idempotency-key": shape["idempotency-key"].openapi({
        description:
          "Repeat the same request within 24 hours to get the task as it is now with `Idempotency-Replayed: true`, or 404 when you can no longer open it.",
      }),
      "if-match": shape["if-match"].openapi({
        description: "The `etag` of this task in this initiative.",
      }),
    }),
    body: {
      required: true,
      content: { "application/json": { schema: SaveInitiativeTask } },
    },
  },
  responses: {
    ...responses,
    409: problemResponse("idempotency-key-in-use"),
    412: problemResponse(
      "precondition-failed, without a version. Get the task again before you decide.",
    ),
    422: problemResponse(
      "initiative-withdrawn, outcome-archived, task-archived or idempotency-key-reused",
    ),
  },
});
