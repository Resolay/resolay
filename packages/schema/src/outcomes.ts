import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { fromYearOne, TimeZone } from "./dates.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey } from "./projects.ts";
import { ReactionSummary, SetReaction } from "./reactions.ts";
import { StatusType } from "./statuses.ts";
import { BooleanQuery, IdempotencyKey } from "./tasks.ts";

export { OutcomeId } from "./outcome-id.ts";

export const OutcomeState = z
  .enum(["backlog", "planned", "started", "paused", "completed", "canceled"])
  .openapi("OutcomeState");
export type OutcomeState = z.infer<typeof OutcomeState>;

export const TaskCounts = z
  .record(StatusType, z.int().nonnegative())
  .openapi("TaskCounts", { required: [...StatusType.options] });
export type TaskCounts = z.infer<typeof TaskCounts>;

const totals = {
  taskCounts: TaskCounts,
  progress: z.number().min(0).max(1).nullable().openapi({
    description:
      "Completed tasks plus one quarter of started tasks, divided by all counted tasks. Archived, triage and canceled tasks do not count. Null when no tasks count.",
  }),
};

export const OutcomeTeam = z
  .object({
    id: ProjectId,
    key: ProjectKey,
    name: z.string(),
    ...totals,
  })
  .openapi("OutcomeTeam");
export type OutcomeTeam = z.infer<typeof OutcomeTeam>;

const date = fromYearOne(z.iso.date().regex(/^(?!0000)/))
  .nullable()
  .openapi({ format: "date" });
const fields = {
  name: z.string().trim().min(1).max(255),
  description: z.string().openapi({ description: "Markdown." }),
  state: OutcomeState,
  leadId: z.union([ActorId, z.null()]),
  startOn: date,
  targetOn: date,
};

export const OutcomeHealth = z
  .enum(["onTrack", "atRisk", "offTrack"])
  .openapi("OutcomeHealth");
export type OutcomeHealth = z.infer<typeof OutcomeHealth>;
export const OutcomeUpdateId = z
  .uuid()
  .toLowerCase()
  .brand<"OutcomeUpdateId">()
  .openapi("OutcomeUpdateId");
export type OutcomeUpdateId = z.infer<typeof OutcomeUpdateId>;

export const CreateOutcomeUpdate = z.strictObject({
  health: OutcomeHealth,
  body: fields.description.regex(/\S/),
});
export type CreateOutcomeUpdate = z.infer<typeof CreateOutcomeUpdate>;
export const EditOutcomeUpdate = CreateOutcomeUpdate.partial()
  .refine((value) => Object.keys(value).length > 0)
  .openapi({ minProperties: 1 });
export type EditOutcomeUpdate = z.infer<typeof EditOutcomeUpdate>;

export const OutcomeUpdate = z
  .object({
    id: OutcomeUpdateId,
    outcomeId: OutcomeId,
    authorId: ActorId,
    ...CreateOutcomeUpdate.shape,
    createdAt: z.iso.datetime(),
    version: z.int().positive(),
    editedAt: z.iso.datetime().nullable(),
    reactions: z.array(ReactionSummary).optional(),
  })
  .openapi("OutcomeUpdate");
export type OutcomeUpdate = z.infer<typeof OutcomeUpdate>;
const latestUpdate = OutcomeUpdate.pick({
  id: true,
  health: true,
  createdAt: true,
});

export const Outcome = z
  .object({
    id: OutcomeId,
    ...fields,
    leadTeamId: z.union([ProjectId, z.null()]).openapi({
      description: "Null when the lead team is hidden from the caller.",
    }),
    teams: z.array(OutcomeTeam).openapi({
      description: "Only teams visible to the caller contribute to the totals.",
    }),
    ...totals,
    overdueCount: z.int().nonnegative().optional().openapi({
      description:
        "Open visible tasks past their due date in the requested time zone.",
    }),
    blockedCount: z.int().nonnegative().optional().openapi({
      description: "Open visible tasks waiting on an unfinished blocker.",
    }),
    completedLast7Days: z.int().nonnegative().optional().openapi({
      description: "Visible tasks completed in the last seven days.",
    }),
    latestUpdate: latestUpdate.nullable().optional(),
    archivedAt: z.iso.datetime().nullable(),
    version: z.int().positive(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi("Outcome");
export type Outcome = z.infer<typeof Outcome>;

const writable = z.strictObject({
  ...fields,
  leadId: z.union([ActorId.toLowerCase(), z.null()]),
  leadTeamId: ProjectId.toLowerCase(),
  teamIds: z.array(ProjectId.toLowerCase()),
});
export const CreateOutcome = writable
  .partial()
  .required({ name: true, leadTeamId: true })
  .openapi("CreateOutcome", {
    description:
      "The lead team always takes part. State defaults to backlog. Entering started without a start date sets it to today in UTC.",
  });
export type CreateOutcome = z.infer<typeof CreateOutcome>;

export const UpdateOutcome = writable.partial().openapi("UpdateOutcome", {
  description:
    "teamIds replaces the participating teams visible to the caller and preserves hidden teams. The lead team must remain a participant.",
});
export type UpdateOutcome = z.infer<typeof UpdateOutcome>;

export const OutcomeListQuery = PageQuery.extend({
  team: ProjectKey.optional(),
  state: z
    .union([OutcomeState, z.array(OutcomeState)])
    .transform((value) => (Array.isArray(value) ? value : [value]))
    .optional()
    .openapi({
      type: "array",
      items: { type: "string", enum: OutcomeState.options },
      description: "Repeat to include projects in any of the named states.",
    }),
  archived: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description: "Set to true for archived projects only.",
  }),
  timeZone: TimeZone.optional().openapi({
    description: "IANA time zone used to count overdue tasks. Defaults to UTC.",
  }),
});
export type OutcomeListQuery = z.infer<typeof OutcomeListQuery>;

const params = z.object({ id: OutcomeId });
const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const answer = {
  description: "The project with totals for the caller's teams.",
  headers: {
    ETag: {
      description: "The version of the project's own fields and teams.",
      schema: { type: "string" as const },
    },
  },
  ...json(Outcome),
};
const readErrors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: missingScopeResponse,
  404: problemResponse("No such project or team is visible to the caller."),
};
const writeErrors = {
  ...readErrors,
  403: problemResponse(
    "The caller lacks tasks:write or the required team membership, or the origin does not match.",
  ),
};

export const listOutcomesRoute = createRoute({
  method: "get",
  path: "/api/v1/outcomes",
  operationId: "listOutcomes",
  security: authenticated,
  request: { query: OutcomeListQuery },
  responses: {
    200: {
      description: "Visible projects, newest first.",
      ...json(page(Outcome)),
    },
    ...readErrors,
  },
});

export const createOutcomeRoute = createRoute({
  method: "post",
  path: "/api/v1/outcomes",
  operationId: "createOutcome",
  security: authenticated,
  request: {
    headers: z.object({ "idempotency-key": IdempotencyKey.optional() }),
    body: { required: true, ...json(CreateOutcome) },
  },
  responses: {
    201: answer,
    ...writeErrors,
    409: problemResponse("idempotency-key-in-use"),
    422: problemResponse("actor-not-member or idempotency-key-reused"),
  },
});

export const OutcomeReadQuery = z.object({
  timeZone: TimeZone.optional().openapi({
    description: "IANA time zone used to count overdue tasks. Defaults to UTC.",
  }),
});
export type OutcomeReadQuery = z.infer<typeof OutcomeReadQuery>;

export const getOutcomeRoute = createRoute({
  method: "get",
  path: "/api/v1/outcomes/{id}",
  operationId: "getOutcome",
  security: authenticated,
  request: { params, query: OutcomeReadQuery },
  responses: { 200: answer, ...readErrors },
});

export const updateOutcomeRoute = createRoute({
  method: "patch",
  path: "/api/v1/outcomes/{id}",
  operationId: "updateOutcome",
  security: authenticated,
  request: {
    params,
    headers: z.object({
      "if-match": z
        .string()
        .regex(/^(\*|"[0-9]+")$/)
        .optional()
        .openapi({ description: "The project's ETag or *." }),
    }),
    body: { required: true, ...json(UpdateOutcome) },
  },
  responses: {
    200: answer,
    204: {
      description: "The update removed the last team visible to the caller.",
    },
    ...writeErrors,
    409: problemResponse(
      "outcome-team-has-tasks carries the teamId and count of linked tasks, including archived tasks.",
    ),
    412: problemResponse("precondition-failed carries the current version."),
    422: problemResponse(
      "actor-not-member, lead-team-required or outcome-archived",
    ),
  },
});

function archiveRoute(action: "archive" | "restore") {
  return createRoute({
    method: "post",
    path: `/api/v1/outcomes/{id}/${action}`,
    operationId: `${action}Outcome`,
    security: authenticated,
    request: { params },
    responses: { 200: answer, ...writeErrors },
  });
}

export const archiveOutcomeRoute = archiveRoute("archive");
export const restoreOutcomeRoute = archiveRoute("restore");

const updates = "/api/v1/outcomes/{id}/updates";
const updatePath = `${updates}/{updateId}`;
const updateAnswer = {
  description: "The project update.",
  headers: {
    ETag: {
      description: "The update version.",
      schema: { type: "string" as const },
    },
  },
  ...json(OutcomeUpdate),
};
const updateRequest = {
  params: params.extend({ updateId: OutcomeUpdateId }),
  headers: z.object({
    "if-match": z
      .string()
      .regex(/^"[0-9]+"$/)
      .openapi({ description: "The project update's ETag." }),
  }),
};
const updateErrors = {
  ...writeErrors,
  412: problemResponse("precondition-failed carries the current version."),
  422: problemResponse("outcome-archived"),
};

export const listOutcomeUpdatesRoute = createRoute({
  method: "get",
  path: updates,
  operationId: "listOutcomeUpdates",
  security: authenticated,
  request: { params, query: PageQuery },
  responses: {
    200: {
      description: "Project updates, newest first.",
      ...json(page(OutcomeUpdate)),
    },
    ...readErrors,
  },
});

export const createOutcomeUpdateRoute = createRoute({
  method: "post",
  path: updates,
  operationId: "createOutcomeUpdate",
  security: authenticated,
  request: {
    params,
    headers: z.object({
      "idempotency-key": IdempotencyKey.openapi({
        description:
          "Retry the same request within 24 hours to get the current update and ETag with `Idempotency-Replayed: true`.",
      }).optional(),
    }),
    body: { required: true, ...json(CreateOutcomeUpdate) },
  },
  responses: {
    201: updateAnswer,
    ...writeErrors,
    409: problemResponse("idempotency-key-in-use"),
    422: problemResponse("outcome-archived or idempotency-key-reused"),
  },
});

export const editOutcomeUpdateRoute = createRoute({
  method: "patch",
  path: updatePath,
  operationId: "editOutcomeUpdate",
  security: authenticated,
  request: {
    ...updateRequest,
    body: {
      required: true,
      ...json(EditOutcomeUpdate),
    },
  },
  responses: { 200: updateAnswer, ...updateErrors },
});

export const deleteOutcomeUpdateRoute = createRoute({
  method: "delete",
  path: updatePath,
  operationId: "deleteOutcomeUpdate",
  security: authenticated,
  request: updateRequest,
  responses: {
    204: { description: "The project update was deleted." },
    ...updateErrors,
  },
});

export const setOutcomeUpdateReactionRoute = createRoute({
  method: "put",
  path: `${updatePath}/reactions`,
  operationId: "setOutcomeUpdateReaction",
  security: authenticated,
  request: {
    params: params.extend({ updateId: OutcomeUpdateId }),
    body: { required: true, ...json(SetReaction) },
  },
  responses: {
    200: updateAnswer,
    ...writeErrors,
    422: problemResponse("outcome-archived"),
  },
});
