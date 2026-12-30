import { createRoute, z } from "@hono/zod-openapi";
import { sessionOnly, unauthenticatedResponse } from "./auth.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  Problem,
  problemMediaType,
  problemResponse,
  validationResponse,
} from "./problem.ts";
import {
  ProjectId,
  ProjectKey,
  ProjectName,
  projectNotFoundResponse,
  projectParams,
  TeamVisibility,
} from "./projects.ts";
import { IdempotencyKey, TaskId, TaskIdentifier } from "./tasks.ts";

const count = z.int().nonnegative();
const ledProject = z.object({
  id: OutcomeId,
  name: z.string(),
  archived: z.boolean(),
});
const linkedTask = z.object({
  id: TaskId,
  identifier: TaskIdentifier,
  title: z.string(),
});
export const TeamDeletionBlocker = z
  .enum(["ledProjects", "taskLinks"])
  .openapi("TeamDeletionBlocker");
export type TeamDeletionBlocker = z.infer<typeof TeamDeletionBlocker>;

export const TeamDeletionPreview = z
  .object({
    team: z.object({
      id: ProjectId,
      key: ProjectKey,
      name: ProjectName,
      visibility: TeamVisibility,
    }),
    counts: z.object({
      openTasks: count,
      closedTasks: count,
      archivedTasks: count,
      comments: count,
      ledProjects: count,
      sharedProjects: count,
      people: count,
      agents: count,
      webhooks: count,
      channels: count,
      sharedViews: count,
      templates: count,
      pullRequestLinks: count,
    }),
    removesPersonalViewsAndFavorites: z.literal(true).openapi({
      description: "Personal views and favorites for the team's work go too.",
    }),
    reasons: z.array(TeamDeletionBlocker).optional(),
    projectsToDelete: z.array(ledProject).optional(),
    blockers: z.object({
      taskLinks: z
        .array(
          z.object({
            kind: z.enum(["parent", "dependency"]),
            from: linkedTask,
            to: linkedTask,
          }),
        )
        .max(50)
        .openapi({
          description:
            "Readable links, directed from child to parent or blocker to blocked task.",
        }),
      readableTaskLinkCount: count,
      requiresWorkspaceOwnerReview: z.boolean().openapi({
        description:
          "Some links are hidden from the caller. A member of both teams can review them.",
      }),
      ledProjects: z.array(
        ledProject.extend({ otherTeamsDeleted: z.boolean().optional() }),
      ),
    }),
    token: z.string().openapi({
      description: "Opaque confirmation token for this person and preview.",
    }),
  })
  .openapi("TeamDeletionPreview");
export type TeamDeletionPreview = z.infer<typeof TeamDeletionPreview>;

export const getTeamDeletionPreviewRoute = createRoute({
  method: "get",
  path: "/api/v1/teams/{key}/deletion-preview",
  operationId: "getTeamDeletionPreview",
  security: sessionOnly,
  request: { params: projectParams },
  responses: {
    200: {
      description:
        "What team deletion would remove and what must be resolved first.",
      content: { "application/json": { schema: TeamDeletionPreview } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "A browser session and permission to manage the team are required.",
    ),
    404: projectNotFoundResponse,
  },
});

export const DeletedTeam = TeamDeletionPreview.shape.team
  .extend({
    deletedAt: z.iso.datetime(),
    deletionDeadline: z.iso.datetime(),
    generation: count,
    ledProjects: count.optional(),
  })
  .openapi("DeletedTeam");
export type DeletedTeam = z.infer<typeof DeletedTeam>;

export const TeamDeletionReceipt = z
  .object({
    teamId: ProjectId,
    generation: count,
    deletionDeadline: z.iso.datetime(),
  })
  .openapi("TeamDeletionReceipt");
export type TeamDeletionReceipt = z.infer<typeof TeamDeletionReceipt>;

const headers = z.object({ "idempotency-key": IdempotencyKey });
const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const errors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: problemResponse(
    "A browser session and permission to manage the team are required.",
  ),
};
const writeResponses = {
  200: {
    description: "Team ID, new generation and deletion deadline.",
    ...json(TeamDeletionReceipt),
  },
  ...errors,
  404: projectNotFoundResponse,
  409: problemResponse(
    "The key is in use, the generation changed, or the deletion needs a new preview. A deletion conflict includes the current preview and the kinds of records blocking deletion.",
  ),
  422: problemResponse("The idempotency key was used for a different request."),
};

const deletionConflict = z
  .looseObject({
    ...Problem.shape,
    preview: TeamDeletionPreview.optional(),
    blockers: z.array(TeamDeletionBlocker).optional(),
  })
  .openapi("TeamDeletionConflict");

export const deleteTeamRoute = createRoute({
  method: "post",
  path: "/api/v1/teams/{key}/delete",
  operationId: "deleteTeam",
  security: sessionOnly,
  request: {
    params: projectParams,
    headers,
    body: {
      required: true,
      ...json(z.object({ key: ProjectKey, token: z.string() })),
    },
  },
  responses: {
    ...writeResponses,
    409: {
      description: writeResponses[409].description,
      content: { [problemMediaType]: { schema: deletionConflict } },
    },
  },
});

export const listDeletedTeamsRoute = createRoute({
  method: "get",
  path: "/api/v1/deleted-teams",
  operationId: "listDeletedTeams",
  security: sessionOnly,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Deleted teams the caller can still restore.",
      ...json(page(DeletedTeam)),
    },
    ...errors,
  },
});

export const restoreTeamRoute = createRoute({
  method: "post",
  path: "/api/v1/deleted-teams/{id}/restore",
  operationId: "restoreTeam",
  security: sessionOnly,
  request: {
    params: z.object({ id: ProjectId }),
    headers,
    body: { required: true, ...json(z.object({ generation: count })) },
  },
  responses: writeResponses,
});
