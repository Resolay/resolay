import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, Agent, DisplayName, Handle } from "./actors.ts";
import { authenticated, sessionOnly, unauthenticatedResponse } from "./auth.ts";
import { AgentOAuthGrant, OAuthGrantId } from "./oauth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { AgentToken, TokenId } from "./tokens.ts";
import { adminOnlyResponse } from "./users.ts";
import {
  egressBlockedResponse,
  WebhookCustomHeadersInput,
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

const noAgentResponse = problemResponse("No such agent.");

const adminSessionOnlyResponse = problemResponse(
  "The caller is not a workspace admin, used a token instead of a session, or the origin does not match.",
);

const privateTeamOfAgent =
  " If the agent belongs to a private team the caller has not joined, a workspace owner gets `forbidden` and an admin gets `workspace-owner-required`.";

const credentialsResponse = problemResponse(
  `The caller is not a workspace admin, lacks the \`admin\` scope, or the origin does not match.${privateTeamOfAgent}`,
);

export const listAgentsRoute = createRoute({
  method: "get",
  path: "/api/v1/agents",
  operationId: "listAgents",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Every agent in the workspace.",
      content: { "application/json": { schema: page(Agent) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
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
        "The agent with its client secret. Its `ownerId` is the admin who created it. The agent trades its client ID and secret for access tokens at `POST /oauth/token`.",
      content: { "application/json": { schema: CreatedAgent } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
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
    403: adminOnlyResponse,
    404: noAgentResponse,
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
        "The updated agent. Deactivating returns the tasks it holds as delegate to their assignees, ends its OAuth connections for good, and stops its tokens from authenticating until it is reactivated.",
      ...agentBody,
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      `The caller is not a workspace admin, lacks the \`admin\` scope, or the origin does not match. The following restriction applies when restoring a suspended agent.${privateTeamOfAgent}`,
    ),
    404: noAgentResponse,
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
    403: adminOnlyResponse,
    404: noAgentResponse,
  },
});

export const rotateAgentSecretRoute = createRoute({
  method: "post",
  path: "/api/v1/agents/{id}/rotate-secret",
  operationId: "rotateAgentSecret",
  security: sessionOnly,
  request: { params: agentParams },
  responses: {
    200: {
      description:
        "The agent's new client secret, which appears only in this response. The old secret stops working at once, and every access token issued for the client secret is revoked. The OAuth connections that act as the agent keep working.",
      content: { "application/json": { schema: AgentClientSecret } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      `The caller is not a workspace admin, used a token instead of a session, or the origin does not match.${privateTeamOfAgent}`,
    ),
    404: noAgentResponse,
  },
});

export const listAgentOAuthGrantsRoute = createRoute({
  method: "get",
  path: "/api/v1/agents/{id}/oauth-grants",
  operationId: "listAgentOAuthGrants",
  security: sessionOnly,
  request: { params: agentParams, query: PageQuery },
  responses: {
    200: {
      description:
        "The live grants whose tokens act as the agent, newest first, whoever approved them. A person's own grants are not listed.",
      content: { "application/json": { schema: page(AgentOAuthGrant) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminSessionOnlyResponse,
    404: noAgentResponse,
  },
});

export const revokeAgentOAuthGrantRoute = createRoute({
  method: "delete",
  path: "/api/v1/agents/{id}/oauth-grants/{grantId}",
  operationId: "revokeAgentOAuthGrant",
  security: sessionOnly,
  request: { params: agentParams.extend({ grantId: OAuthGrantId }) },
  responses: {
    204: {
      description:
        "The grant is ended with every code and token of it, and `oauthRevoke` is recorded.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminSessionOnlyResponse,
    404: problemResponse("No such live grant acts as the agent."),
  },
});

export const SetAgentWebhook = z
  .strictObject({
    url: WebhookUrl,
    customHeaders: WebhookCustomHeadersInput.optional(),
  })
  .openapi("SetAgentWebhook");
export type SetAgentWebhook = z.infer<typeof SetAgentWebhook>;

const noWebhookResponse = problemResponse(
  "No such agent, or it has no webhook.",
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
    403: credentialsResponse,
    404: noAgentResponse,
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
    403: credentialsResponse,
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
    403: credentialsResponse,
    404: noWebhookResponse,
  },
});

export const revokeAgentTokenRoute = createRoute({
  method: "delete",
  path: "/api/v1/agents/{id}/tokens/{tokenId}",
  operationId: "revokeAgentToken",
  security: sessionOnly,
  request: { params: agentParams.extend({ tokenId: TokenId }) },
  responses: {
    204: { description: "The token is revoked." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminSessionOnlyResponse,
    404: problemResponse("No such agent or active token."),
  },
});
