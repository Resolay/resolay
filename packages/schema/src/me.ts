import { createRoute, z } from "@hono/zod-openapi";
import {
  Agent,
  DisplayName,
  User,
  UserSnapshot,
  WorkspaceRoleWithOwner,
} from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  sessionOnly,
  sessionOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { validationResponse } from "./problem.ts";
import {
  ProjectId,
  ProjectKey,
  ProjectRole,
  TeamDescription,
} from "./projects.ts";
import { Scope } from "./tokens.ts";

export const JoinedProject = z
  .object({
    id: ProjectId,
    key: ProjectKey,
    name: z.string(),
    description: TeamDescription,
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
  session: z
    .object({ endsAt: z.iso.datetime() })
    .nullable()
    .default(null)
    .openapi({
      description:
        "The browser session of this request and when it ends, 30 days after the sign-in at the latest. `null` for a token.",
    }),
};

export const Me = z
  .discriminatedUnion("kind", [
    UserSnapshot.extend({
      workspaceRole: WorkspaceRoleWithOwner,
      ...callerFields,
      hasPassword: z.boolean().openapi({
        description:
          "Whether the person has a password. It signs them in only while the workspace allows password sign-in.",
      }),
    }),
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

export const updateMeRoute = createRoute({
  method: "patch",
  path: "/api/v1/me",
  operationId: "updateMe",
  security: sessionOnly,
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              displayName: DisplayName.refine(
                (s) => !/[\p{Cc}\u2028\u2029]/u.test(s),
                "Display name cannot contain control characters or line separators.",
              ),
            })
            .openapi("UpdateMe"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The updated person.",
      content: { "application/json": { schema: User } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
  },
});
