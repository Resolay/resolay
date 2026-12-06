import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, Agent, DisplayName, Handle } from "./actors.ts";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import {
  AgentToken,
  CreateAgentToken,
  CreatedAgentToken,
  TokenId,
} from "./tokens.ts";

const AgentDescription = z.string().max(500);

export const CreateAgent = z
  .object({
    handle: Handle,
    displayName: DisplayName,
    description: AgentDescription.default(""),
  })
  .openapi("CreateAgent");
export type CreateAgent = z.infer<typeof CreateAgent>;

export const UpdateAgent = z
  .object({
    displayName: DisplayName,
    description: AgentDescription,
    deactivated: z.boolean(),
  })
  .partial()
  .openapi("UpdateAgent");
export type UpdateAgent = z.infer<typeof UpdateAgent>;

const agentParams = z.object({ id: ActorId });

const agentBody = { content: { "application/json": { schema: Agent } } };

const notManagedResponse = problemResponse(
  "No such agent, or the caller is neither its owner nor a workspace admin with the `admin` scope.",
);

const humanWriteResponse = problemResponse(
  "The caller is an agent, the credentials lack the `tasks:write` scope, or the origin does not match.",
);

export const listAgentsRoute = createRoute({
  method: "get",
  path: "/api/v1/agents",
  operationId: "listAgents",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description:
        "The caller's agents. A workspace admin with the `admin` scope sees every agent.",
      content: { "application/json": { schema: page(Agent) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const createAgentRoute = createRoute({
  method: "post",
  path: "/api/v1/agents",
  operationId: "createAgent",
  security: authenticated,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: CreateAgent } },
    },
  },
  responses: {
    201: { description: "The agent. The caller is its owner.", ...agentBody },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humanWriteResponse,
    409: problemResponse("A person or an agent already has the handle."),
  },
});

export const getAgentRoute = createRoute({
  method: "get",
  path: "/api/v1/agents/{id}",
  operationId: "getAgent",
  security: authenticated,
  request: { params: agentParams },
  responses: {
    200: { description: "The agent.", ...agentBody },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: notManagedResponse,
  },
});

export const updateAgentRoute = createRoute({
  method: "patch",
  path: "/api/v1/agents/{id}",
  operationId: "updateAgent",
  security: authenticated,
  request: {
    params: agentParams,
    body: {
      required: true,
      content: { "application/json": { schema: UpdateAgent } },
    },
  },
  responses: {
    200: {
      description:
        "The updated agent. Deactivating returns the tasks it holds as delegate to their assignees, and its tokens stop authenticating until it is reactivated.",
      ...agentBody,
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humanWriteResponse,
    404: notManagedResponse,
  },
});

export const listAgentTokensRoute = createRoute({
  method: "get",
  path: "/api/v1/agents/{id}/tokens",
  operationId: "listAgentTokens",
  security: authenticated,
  request: { params: agentParams, query: PageQuery },
  responses: {
    200: {
      description: "The agent's active tokens.",
      content: { "application/json": { schema: page(AgentToken) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: notManagedResponse,
  },
});

export const createAgentTokenRoute = createRoute({
  method: "post",
  path: "/api/v1/agents/{id}/tokens",
  operationId: "createAgentToken",
  security: [{ sessionCookie: [] }],
  request: {
    params: agentParams,
    body: {
      required: true,
      content: { "application/json": { schema: CreateAgentToken } },
    },
  },
  responses: {
    201: {
      description:
        "The agent token. Its secret appears only in this response. To rotate, create a new token, then revoke the old one.",
      content: { "application/json": { schema: CreatedAgentToken } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is an agent or used a token instead of a session, a requested scope is one agents never hold, or the origin does not match.",
    ),
    404: notManagedResponse,
  },
});

export const revokeAgentTokenRoute = createRoute({
  method: "delete",
  path: "/api/v1/agents/{id}/tokens/{tokenId}",
  operationId: "revokeAgentToken",
  security: [{ sessionCookie: [] }],
  request: { params: agentParams.extend({ tokenId: TokenId }) },
  responses: {
    204: { description: "The token is revoked." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The caller is an agent or used a token instead of a session, or the origin does not match.",
    ),
    404: problemResponse(
      "No such agent or active token, or the caller does not manage the agent.",
    ),
  },
});
