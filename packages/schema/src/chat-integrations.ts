import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  humansOnlyResponse,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { DisabledReason, type EventType } from "./events.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  problemResponse,
  retryAfterProblemResponse,
  validationResponse,
} from "./problem.ts";
import {
  ProjectId,
  projectNotFoundResponse,
  projectParams,
  settingsForbiddenResponse,
} from "./projects.ts";
import { egressBlockedResponse } from "./webhooks.ts";

export const ChatIntegrationId = z
  .uuid()
  .brand<"ChatIntegrationId">()
  .openapi("ChatIntegrationId");
export type ChatIntegrationId = z.infer<typeof ChatIntegrationId>;

export const ChatTarget = z.enum(["discord", "slack"]).openapi("ChatTarget");
export type ChatTarget = z.infer<typeof ChatTarget>;

export const ChatEventType = z
  .enum([
    "task.created",
    "task.assigned",
    "task.delegated",
    "task.unblocked",
    "task.children_resolved",
    "task.updated",
    "comment.created",
  ] as const satisfies readonly EventType[])
  .openapi("ChatEventType", {
    description:
      "An event type a project channel can post. `task.updated` posts only when the task is completed or canceled, and `comment.created` only for an ordinary comment.",
  });
export type ChatEventType = z.infer<typeof ChatEventType>;

export const defaultChatEventTypes = [
  "task.created",
  "task.assigned",
  "task.delegated",
  "task.unblocked",
  "task.children_resolved",
  "task.updated",
] as const satisfies readonly ChatEventType[];

export const ChatEventTypes = z.array(ChatEventType).openapi({
  description: `The event types to post. Empty posts the default set: ${defaultChatEventTypes
    .map((type) => `\`${type}\``)
    .join(", ")}.`,
});

export const ChatMentions = z.boolean().openapi({
  description:
    "True also posts a `comment.created` that mentions the user. The channel always posts a hand-off that makes the user the holder of a task.",
});

export const ChatScope = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("project"),
      projectId: ProjectId,
      types: ChatEventTypes,
    }),
    z.object({
      kind: z.literal("user"),
      userId: ActorId,
      mentions: ChatMentions,
    }),
  ])
  .openapi("ChatScope", {
    description:
      "A `project` channel posts the events of one project. A `user` channel posts the events that tell one person.",
  });
export type ChatScope = z.infer<typeof ChatScope>;

export const ChatIntegration = z
  .object({
    id: ChatIntegrationId,
    target: ChatTarget,
    url: z.string().openapi({
      description:
        "The incoming webhook URL's host, an ellipsis, and its last four characters. The URL itself is write-only.",
      example: "discord.com…bG9n",
    }),
    scope: ChatScope,
    createdById: ActorId,
    disabledReason: z.nullable(DisabledReason).openapi({
      description:
        "Null while the integration posts. `paused` is set by whoever manages it, `gone` and `failing` by the server.",
    }),
  })
  .openapi("ChatIntegration");
export type ChatIntegration = z.infer<typeof ChatIntegration>;

export const ChatUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .openapi({
    description:
      "A Discord channel webhook URL or a Slack incoming webhook URL. It is the credential for the channel, so it is stored encrypted and never returned.",
  });

export const CreateProjectChatIntegration = z
  .object({
    target: ChatTarget,
    url: ChatUrl,
    types: ChatEventTypes.default([]),
  })
  .openapi("CreateProjectChatIntegration");
export type CreateProjectChatIntegration = z.infer<
  typeof CreateProjectChatIntegration
>;

export const CreateMyChatIntegration = z
  .object({ target: ChatTarget, url: ChatUrl, mentions: ChatMentions })
  .openapi("CreateMyChatIntegration");
export type CreateMyChatIntegration = z.infer<typeof CreateMyChatIntegration>;

export const UpdateChatIntegration = z
  .object({
    url: ChatUrl,
    types: ChatEventTypes,
    mentions: ChatMentions,
    disabledReason: z.enum(["paused"]).nullable().openapi({
      description:
        "`paused` stops posting. `null` posts again, from the events appended after it is set, with no catch-up.",
    }),
  })
  .partial()
  .openapi("UpdateChatIntegration", {
    description:
      "`types` belongs to a project channel and `mentions` to a personal one.",
  });
export type UpdateChatIntegration = z.infer<typeof UpdateChatIntegration>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

export const chatChannelsPerPerson = 20;

const chatIntegrationParams = z.object({ id: ChatIntegrationId });

const notFound = problemResponse(
  "No such chat integration is one the caller manages.",
);

export const listProjectChatIntegrationsRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{key}/chat-integrations",
  operationId: "listProjectChatIntegrations",
  security: authenticated,
  request: { params: projectParams, query: PageQuery },
  responses: {
    200: {
      description: "The project's chat integrations.",
      ...json(page(ChatIntegration)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "`forbidden`: the credentials lack the `read` scope or the caller cannot manage the team's settings.",
    ),
    404: projectNotFoundResponse,
  },
});

export const createProjectChatIntegrationRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{key}/chat-integrations",
  operationId: "createProjectChatIntegration",
  security: authenticated,
  request: {
    params: projectParams,
    body: { required: true, ...json(CreateProjectChatIntegration) },
  },
  responses: {
    201: {
      description: "The integration. It posts the events appended from now on.",
      ...json(ChatIntegration),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: projectNotFoundResponse,
    422: egressBlockedResponse,
  },
});

export const listMyChatIntegrationsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/chat-integrations",
  operationId: "listMyChatIntegrations",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "The caller's personal chat integrations.",
      ...json(page(ChatIntegration)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const createMyChatIntegrationRoute = createRoute({
  method: "post",
  path: "/api/v1/me/chat-integrations",
  operationId: "createMyChatIntegration",
  security: authenticated,
  request: { body: { required: true, ...json(CreateMyChatIntegration) } },
  responses: {
    201: {
      description:
        "The integration. It posts the events appended from now on that tell the caller.",
      ...json(ChatIntegration),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    422: problemResponse(
      `\`egress-blocked\`: ${egressBlockedResponse.description} \`too-many-chat-channels\`: the caller has ${chatChannelsPerPerson} personal chat integrations or more.`,
    ),
  },
});

export const updateChatIntegrationRoute = createRoute({
  method: "patch",
  path: "/api/v1/chat-integrations/{id}",
  operationId: "updateChatIntegration",
  security: authenticated,
  request: {
    params: chatIntegrationParams,
    body: { required: true, ...json(UpdateChatIntegration) },
  },
  responses: {
    200: { description: "The updated integration.", ...json(ChatIntegration) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: notFound,
    422: egressBlockedResponse,
  },
});

export const deleteChatIntegrationRoute = createRoute({
  method: "delete",
  path: "/api/v1/chat-integrations/{id}",
  operationId: "deleteChatIntegration",
  security: authenticated,
  request: { params: chatIntegrationParams },
  responses: {
    204: { description: "The integration and its deliveries are gone." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: notFound,
  },
});

export const pingChatIntegrationRoute = createRoute({
  method: "post",
  path: "/api/v1/chat-integrations/{id}/ping",
  operationId: "pingChatIntegration",
  security: authenticated,
  request: { params: chatIntegrationParams },
  responses: {
    202: {
      description:
        "`Resolay is connected to this channel.` is queued for this integration only, with the delivery rules of a notification. While `disabledReason` is set nothing is queued, and setting it back to `null` drops a line queued before.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: notFound,
    429: retryAfterProblemResponse(
      "`rate-limited`: the caller sent 3 test messages in a row. One more is allowed every 20 seconds.",
    ),
  },
});
