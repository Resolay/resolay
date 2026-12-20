import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import {
  DisabledReason,
  EventSeq,
  EventTypePattern,
  WebhookId,
} from "./events.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId } from "./projects.ts";
import { teamInput } from "./team-input.ts";

const eventTypesDescription =
  "Event types or globs to send. Empty sends every type.";
const projectIdsDescription =
  "Projects whose events to send. Empty sends events of every project the owner can see, and events outside projects.";

const webhookFilter = (
  types: z.ZodArray<typeof EventTypePattern>,
  projectIds: z.ZodArray<typeof ProjectId>,
) =>
  z.strictObject({
    types: types.default([]).openapi({ description: eventTypesDescription }),
    projectIds: projectIds.default([]).openapi({
      description: projectIdsDescription,
    }),
  });

export const WebhookFilter = webhookFilter(
  z.array(EventTypePattern),
  z.array(ProjectId),
).openapi("WebhookFilter");
export type WebhookFilter = z.infer<typeof WebhookFilter>;

const webhookEventPatternMaxLength = 128;
const WebhookEventTypePattern = EventTypePattern.max(
  webhookEventPatternMaxLength,
).openapi("WebhookEventTypePattern", {
  maxLength: webhookEventPatternMaxLength,
});

export const WebhookFilterInput = webhookFilter(
  z.array(WebhookEventTypePattern).max(100),
  z.array(ProjectId).max(100),
).openapi("WebhookFilterInput");

export const SubscriptionFilter = z
  .strictObject({
    ...WebhookFilter.shape,
    teamIds: z.array(ProjectId).optional(),
    involvesOwner: z.boolean().openapi({
      description:
        "True on an agent's webhook, set with `PUT /api/v1/agents/{id}/webhook`. It sends only the events that involve the agent.",
    }),
  })
  .openapi("SubscriptionFilter");
export type SubscriptionFilter = z.infer<typeof SubscriptionFilter>;

export const WebhookSubscription = z
  .object({
    id: WebhookId,
    ownerId: ActorId,
    url: z.url(),
    description: z.string(),
    filter: SubscriptionFilter,
    disabledReason: z.nullable(DisabledReason).openapi({
      description:
        "Null while the subscription sends. `paused` is set by the owner, `gone` and `failing` by the server.",
    }),
    createdAt: z.iso.datetime(),
  })
  .openapi("WebhookSubscription");
export type WebhookSubscription = z.infer<typeof WebhookSubscription>;

export const WebhookUrl = z.url({ protocol: /^https?$/ }).max(2048);

export const CreateWebhook = z
  .object({
    url: WebhookUrl,
    description: z.string().max(500).default(""),
    filter: WebhookFilterInput.default({ types: [], projectIds: [] }),
  })
  .openapi("CreateWebhook");
export type CreateWebhook = z.infer<typeof CreateWebhook>;

export const UpdateWebhook = z
  .object({
    url: WebhookUrl,
    description: z.string().max(500),
    filter: WebhookFilterInput,
    disabledReason: z.enum(["paused"]).nullable().openapi({
      description:
        "`paused` stops sending. `null` resumes from where fan-out stopped.",
    }),
  })
  .partial()
  .openapi("UpdateWebhook");
export type UpdateWebhook = z.infer<typeof UpdateWebhook>;

export const WebhookFilterRequest = teamInput(
  z
    .strictObject({
      ...WebhookFilterInput.shape,
      teamIds: z.array(ProjectId).max(100).optional(),
    })
    .transform(({ projectIds, teamIds, ...filter }) => ({
      ...filter,
      projectIds: teamIds ?? projectIds,
    }))
    .openapi("WebhookFilterInput"),
  "projectIds",
  "teamIds",
);

const CreateWebhookRequest = z
  .object({
    ...CreateWebhook.shape,
    filter: WebhookFilterRequest.default({ types: [], projectIds: [] }),
  })
  .openapi("CreateWebhook");

const UpdateWebhookRequest = z
  .object({
    ...UpdateWebhook.shape,
    filter: WebhookFilterRequest.optional(),
  })
  .openapi("UpdateWebhook");

export const WebhookSecret = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
  .openapi("WebhookSecret", {
    description:
      "The Standard Webhooks signing secret. It appears only in this response.",
  });

export const WebhookWithSecret = WebhookSubscription.extend({
  secret: WebhookSecret,
}).openapi("WebhookWithSecret");
export type WebhookWithSecret = z.infer<typeof WebhookWithSecret>;

export const DeliveryState = z
  .enum(["pending", "succeeded", "dead"])
  .openapi("DeliveryState");
export type DeliveryState = z.infer<typeof DeliveryState>;

export const WebhookDelivery = z
  .object({
    eventSeq: EventSeq,
    state: DeliveryState,
    attempt: z.number().int().min(0),
    nextAttemptAt: z.iso.datetime(),
    lastStatus: z.number().int().nullable(),
    lastError: z.string().nullable(),
  })
  .openapi("WebhookDelivery");
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

export const ReplayRequest = z
  .object({ fromSeq: EventSeq, toSeq: EventSeq.optional() })
  .refine(
    (range) => range.toSeq === undefined || range.toSeq >= range.fromSeq,
    {
      error: "toSeq must not be below fromSeq.",
      path: ["toSeq"],
    },
  )
  .openapi("ReplayRequest");
export type ReplayRequest = z.infer<typeof ReplayRequest>;

export const ReplayResult = z
  .object({ queued: z.number().int().min(0) })
  .openapi("ReplayResult");

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const webhookParams = z.object({ id: WebhookId });
const notFound = problemResponse("No such webhook belongs to the caller.");
const forbidden = problemResponse(
  "The credentials lack the `webhooks:manage` scope, or the origin does not match.",
);
export const egressBlockedResponse = problemResponse(
  "The URL is not https, or it resolves to a private address that `RESOLAY_EGRESS_ALLOW` does not list.",
);

export const listWebhooksRoute = createRoute({
  method: "get",
  path: "/api/v1/webhooks",
  operationId: "listWebhooks",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Webhook subscriptions.",
      ...json(page(WebhookSubscription)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});

export const createWebhookRoute = createRoute({
  method: "post",
  path: "/api/v1/webhooks",
  operationId: "createWebhook",
  security: authenticated,
  request: { body: { required: true, ...json(CreateWebhookRequest) } },
  responses: {
    201: {
      description: "The subscription. It receives events appended from now on.",
      ...json(WebhookWithSecret),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    422: egressBlockedResponse,
  },
});

export const getWebhookRoute = createRoute({
  method: "get",
  path: "/api/v1/webhooks/{id}",
  operationId: "getWebhook",
  security: authenticated,
  request: { params: webhookParams },
  responses: {
    200: { description: "The subscription.", ...json(WebhookSubscription) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: notFound,
  },
});

export const updateWebhookRoute = createRoute({
  method: "patch",
  path: "/api/v1/webhooks/{id}",
  operationId: "updateWebhook",
  security: authenticated,
  request: {
    params: webhookParams,
    body: { required: true, ...json(UpdateWebhookRequest) },
  },
  responses: {
    200: {
      description: "The updated subscription.",
      ...json(WebhookSubscription),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    404: notFound,
    422: egressBlockedResponse,
  },
});

export const deleteWebhookRoute = createRoute({
  method: "delete",
  path: "/api/v1/webhooks/{id}",
  operationId: "deleteWebhook",
  security: authenticated,
  request: { params: webhookParams },
  responses: {
    204: { description: "The subscription and its deliveries are gone." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    404: notFound,
  },
});

export const rotateWebhookSecretRoute = createRoute({
  method: "post",
  path: "/api/v1/webhooks/{id}/rotate-secret",
  operationId: "rotateWebhookSecret",
  security: authenticated,
  request: { params: webhookParams },
  responses: {
    200: {
      description:
        "The new secret. For 24 hours the previous secret also signs deliveries when the server can open it.",
      ...json(WebhookWithSecret),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    404: notFound,
  },
});

export const listDeliveriesRoute = createRoute({
  method: "get",
  path: "/api/v1/webhooks/{id}/deliveries",
  operationId: "listWebhookDeliveries",
  security: authenticated,
  request: {
    params: webhookParams,
    query: z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      beforeSeq: z.coerce.number().int().min(1).optional(),
    }),
  },
  responses: {
    200: {
      description: "Deliveries, newest event first.",
      ...json(z.object({ data: z.array(WebhookDelivery) })),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: notFound,
  },
});

export const replayWebhookRoute = createRoute({
  method: "post",
  path: "/api/v1/webhooks/{id}/replay",
  operationId: "replayWebhook",
  security: authenticated,
  request: {
    params: webhookParams,
    body: { required: true, ...json(ReplayRequest) },
  },
  responses: {
    202: {
      description:
        "Matching events in the range are queued again with their original `webhook-id`.",
      ...json(ReplayResult),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    404: notFound,
    410: problemResponse(
      "Retention already pruned `fromSeq`. The problem's `oldestSeq` is the oldest event kept.",
    ),
  },
});

export const pingWebhookRoute = createRoute({
  method: "post",
  path: "/api/v1/webhooks/{id}/ping",
  operationId: "pingWebhook",
  security: authenticated,
  request: { params: webhookParams },
  responses: {
    202: {
      description:
        "A `webhook.ping` event is queued for this subscription only.",
      ...json(z.object({ seq: EventSeq })),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: forbidden,
    404: notFound,
  },
});
