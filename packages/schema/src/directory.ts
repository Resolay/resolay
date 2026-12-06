import { createRoute } from "@hono/zod-openapi";
import { ActorSummary } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { validationResponse } from "./problem.ts";

export const listActorsRoute = createRoute({
  method: "get",
  path: "/api/v1/actors",
  operationId: "listActors",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description:
        "Active humans and agents, for pickers and mentions. The system actor is never listed.",
      content: { "application/json": { schema: page(ActorSummary) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});
