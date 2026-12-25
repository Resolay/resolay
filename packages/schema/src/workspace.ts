import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  missingScopeResponse,
  PasswordSignIn,
  unauthenticatedResponse,
  WorkspaceName,
} from "./auth.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { AgentGuidance } from "./projects.ts";

const workspaceGuidance =
  "Markdown that agents read before working in any project. Hand-off events carry it as `context.guidance.workspace`.";

const retentionRange = { error: "Use a whole number of days from 1 to 3650." };

export const EventRetentionDays = z
  .number(retentionRange)
  .int(retentionRange)
  .min(1, retentionRange)
  .max(3650, retentionRange)
  .openapi({
    description:
      "Days the server keeps events and archived notifications. The next pruning run deletes older ones.",
  });

export const AuditRetentionDays = EventRetentionDays.openapi({
  description:
    "Days the server keeps audit entries and the records of changes made through an app connection. A shorter time hides older ones at once, and the next pruning run deletes them.",
});

export const TeamCreation = z.enum(["everyone", "admins"]).openapi({
  description:
    "Who creates teams. `everyone`: any person with the `tasks:write` scope. `admins`: only workspace admins, whose token also needs the `admin` scope.",
});

export type TeamCreation = z.infer<typeof TeamCreation>;

export const Workspace = z
  .object({
    name: z.string(),
    agentGuidance: z
      .string()
      .nullable()
      .openapi({ description: workspaceGuidance }),
    eventRetentionDays: EventRetentionDays,
    auditRetentionDays: AuditRetentionDays,
    passwordSignIn: PasswordSignIn,
    teamCreation: TeamCreation,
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
    auditRetentionDays: AuditRetentionDays,
    teamCreation: TeamCreation,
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
    403: problemResponse(
      "The caller is not a workspace admin, lacks the `admin` scope, or the origin does not match. `workspace-owner-required`: the request names a field other than `agentGuidance`, and the caller is not a workspace owner.",
    ),
  },
});
