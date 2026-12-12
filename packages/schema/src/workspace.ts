import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
  WorkspaceName,
} from "./auth.ts";
import { validationResponse } from "./problem.ts";
import { AgentGuidance } from "./projects.ts";
import { adminOnlyResponse } from "./users.ts";

const workspaceGuidance =
  "Markdown that agents read before working in any project. Hand-off events carry it as `context.guidance.workspace`.";

export const EventRetentionDays = z.number().int().min(1).max(3650).openapi({
  description:
    "Days the server keeps events and archived notifications. The next pruning run deletes older ones.",
});

export const Workspace = z
  .object({
    name: z.string(),
    agentGuidance: z
      .string()
      .nullable()
      .openapi({ description: workspaceGuidance }),
    eventRetentionDays: EventRetentionDays,
  })
  .openapi("Workspace");
export type Workspace = z.infer<typeof Workspace>;

export const UpdateWorkspace = z
  .strictObject({
    name: WorkspaceName,
    agentGuidance: AgentGuidance.nullable().openapi({
      description: workspaceGuidance,
    }),
    eventRetentionDays: EventRetentionDays,
  })
  .partial()
  .openapi("UpdateWorkspace");
export type UpdateWorkspace = z.infer<typeof UpdateWorkspace>;

const workspaceBody = {
  content: { "application/json": { schema: Workspace } },
};

export const getWorkspaceRoute = createRoute({
  method: "get",
  path: "/api/v1/workspace",
  operationId: "getWorkspace",
  security: authenticated,
  responses: {
    200: { description: "The workspace.", ...workspaceBody },
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});

export const updateWorkspaceRoute = createRoute({
  method: "patch",
  path: "/api/v1/workspace",
  operationId: "updateWorkspace",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: UpdateWorkspace } },
    },
  },
  responses: {
    200: { description: "The updated workspace.", ...workspaceBody },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});
