import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorSummary, Handle } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { BooleanQuery } from "./tasks.ts";

const ActorListQuery = PageQuery.extend({
  includeDeactivated: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` also lists deactivated humans and agents, whose `deactivatedAt` is set.",
  }),
  handle: Handle.optional().openapi({
    description: "Keeps only the person or agent with this exact handle.",
  }),
  q: z.string().trim().min(1).max(100).optional().openapi({
    description:
      "Keeps people and agents whose handle or display name contains this text, without regard to case.",
  }),
});

export const listActorsRoute = createRoute({
  method: "get",
  path: "/api/v1/actors",
  operationId: "listActors",
  security: authenticated,
  request: { query: ActorListQuery },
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

export const getActorRoute = createRoute({
  method: "get",
  path: "/api/v1/actors/{id}",
  operationId: "getActor",
  security: authenticated,
  request: { params: z.object({ id: ActorId }) },
  responses: {
    200: {
      description:
        "The human or agent, deactivated or not. An agent carries its owner.",
      content: { "application/json": { schema: ActorSummary } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: problemResponse(
      "No such human or agent. The system actor answers 404 as well.",
    ),
  },
});
