import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, Agent, DisplayName, Handle } from "./actors.ts";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { AgentToken, TokenId } from "./tokens.ts";
import {
  egressBlockedResponse,
  WebhookSubscription,
  WebhookUrl,
  WebhookWithSecret,
} from "./webhooks.ts";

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

const ClientSecret = z.string().openapi({
  example: "rss_5bT8kR1yWq3mZ7xC9vN2pL6hJ4dF0sG8aE1uY3iO5tK",
});

export const CreatedAgent = Agent.extend({
  clientSecret: ClientSecret.openapi({
    description:
      "The agent's client secret. It appears only in this response, and the server keeps only its hash.",
  }),
}).openapi("CreatedAgent");
export type CreatedAgent = z.infer<typeof CreatedAgent>;

export const RotateAgentSecret = z
  .object({
    revokeTokens: z.boolean().default(true).openapi({
      description:
        "Revoke every access token the agent holds, in the same transaction.",
    }),
  })
  .openapi("RotateAgentSecret");
export type RotateAgentSecret = z.infer<typeof RotateAgentSecret>;

export const AgentClientSecret = z
  .object({
    clientId: Agent.shape.clientId,
    clientSecret: ClientSecret,
    clientSecretCreatedAt: z.iso.datetime(),
  })
  .openapi("AgentClientSecret");
export type AgentClientSecret = z.infer<typeof AgentClientSecret>;

const agentParams = z.object({ id: ActorId });

const agentBody = { content: { "application/json": { schema: Agent } } };

const sessionOnlyResponse = problemResponse(
  "The caller is an agent or used a token instead of a session, or the origin does not match.",
);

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
    201: {
      description:
        "The agent with its client secret. The caller is its owner. The agent trades its client ID and secret for access tokens at `POST /oauth/token`.",
      content: { "application/json": { schema: CreatedAgent } },
    },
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
      description:
        "The agent's live access tokens, neither revoked nor expired.",
      content: { "application/json": { schema: page(AgentToken) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: notManagedResponse,
  },
});

export const rotateAgentSecretRoute = createRoute({
  method: "post",
  path: "/api/v1/agents/{id}/rotate-secret",
  operationId: "rotateAgentSecret",
  security: [{ sessionCookie: [] }],
  request: {
    params: agentParams,
    body: {
      required: false,
      description: "Without a body, the agent's access tokens are revoked.",
      content: { "application/json": { schema: RotateAgentSecret } },
    },
  },
  responses: {
    200: {
      description:
        "The agent's new client secret, which appears only in this response. The old secret stops working at once.",
      content: { "application/json": { schema: AgentClientSecret } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    404: notManagedResponse,
  },
});

export const SetAgentWebhook = z
  .strictObject({ url: WebhookUrl })
  .openapi("SetAgentWebhook");
export type SetAgentWebhook = z.infer<typeof SetAgentWebhook>;

const noWebhookResponse = problemResponse(
  "No such agent, the caller does not manage it, or it has no webhook.",
);

export const setAgentWebhookRoute = createRoute({
  method: "put",
  path: "/api/v1/agents/{id}/webhook",
  operationId: "setAgentWebhook",
  security: authenticated,
  request: {
    params: agentParams,
    body: {
      required: true,
      content: { "application/json": { schema: SetAgentWebhook } },
    },
  },
  responses: {
    200: {
      description:
        "The agent's webhook with its new URL. A webhook the server disabled as `gone` or `failing` sends again from where it stopped.",
      content: { "application/json": { schema: WebhookSubscription } },
    },
    201: {
      description:
        "The agent's new webhook. It receives the events that involve the agent, appended from now on. The secret appears only in this response.",
      content: { "application/json": { schema: WebhookWithSecret } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humanWriteResponse,
    404: notManagedResponse,
    422: egressBlockedResponse,
  },
});

export const getAgentWebhookRoute = createRoute({
  method: "get",
  path: "/api/v1/agents/{id}/webhook",
  operationId: "getAgentWebhook",
  security: authenticated,
  request: { params: agentParams },
  responses: {
    200: {
      description: "The agent's webhook.",
      content: { "application/json": { schema: WebhookSubscription } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: noWebhookResponse,
  },
});

export const deleteAgentWebhookRoute = createRoute({
  method: "delete",
  path: "/api/v1/agents/{id}/webhook",
  operationId: "deleteAgentWebhook",
  security: authenticated,
  request: { params: agentParams },
  responses: {
    204: { description: "The webhook and its deliveries are gone." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humanWriteResponse,
    404: noWebhookResponse,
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
    403: sessionOnlyResponse,
    404: problemResponse(
      "No such agent or active token, or the caller does not manage the agent.",
    ),
  },
});
