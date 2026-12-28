import { createRoute, z } from "@hono/zod-openapi";
import { sessionOnly, unauthenticatedResponse } from "./auth.ts";
import { OutcomeId } from "./outcome-id.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import {
  ProjectId,
  ProjectKey,
  ProjectName,
  projectNotFoundResponse,
  projectParams,
  TeamVisibility,
} from "./projects.ts";
import { TaskId, TaskIdentifier } from "./tasks.ts";

const count = z.int().nonnegative();
const linkedTask = z.object({
  id: TaskId,
  identifier: TaskIdentifier,
  title: z.string(),
});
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
          "A workspace owner must review links hidden from the caller.",
      }),
      ledProjects: z.array(
        z.object({ id: OutcomeId, name: z.string(), archived: z.boolean() }),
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
