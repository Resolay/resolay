import { createRoute, z } from "@hono/zod-openapi";
import { Agent, User } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { ProjectId, ProjectKey, ProjectRole } from "./projects.ts";
import { Scope } from "./tokens.ts";

export const JoinedProject = z
  .object({
    id: ProjectId,
    key: ProjectKey,
    name: z.string(),
    role: ProjectRole,
  })
  .openapi("JoinedProject");
export type JoinedProject = z.infer<typeof JoinedProject>;

const callerFields = {
  scopes: z.array(Scope).openapi({
    description: "The scopes this request's credentials hold.",
  }),
  projects: z.array(JoinedProject).openapi({
    description: "The projects the caller has joined.",
  }),
};

export const Me = z
  .discriminatedUnion("kind", [
    User.extend(callerFields),
    Agent.extend(callerFields),
  ])
  .openapi("Me");
export type Me = z.infer<typeof Me>;

export const meRoute = createRoute({
  method: "get",
  path: "/api/v1/me",
  operationId: "getMe",
  security: authenticated,
  responses: {
    200: {
      description: "The calling person or agent.",
      content: { "application/json": { schema: Me } },
    },
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});
