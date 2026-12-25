import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { deprecationPrefix } from "./deprecation.ts";
import {
  DisabledReason,
  EventSeq,
  EventTypePattern,
  WebhookId,
} from "./events.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId } from "./projects.ts";

const eventTypesDescription =
  "Event types or globs to send. Empty sends every type.";
const projectIdsDescription =
  "Projects whose events to send. Empty sends events of every project the owner can see, and events outside projects.";

const webhookFilter = (
  types: z.ZodArray<typeof EventTypePattern>,
  projectIds: z.ZodArray<typeof ProjectId>,
  teams: { description: string; deprecated?: true } = {
    description: projectIdsDescription,
  },
) =>
  z.strictObject({
    types: types.default([]).openapi({ description: eventTypesDescription }),
    projectIds: projectIds.default([]).openapi(teams),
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

export const teamFilterDeprecation = `${deprecationPrefix} use \`resource\` and \`teamId\` instead. A later release refuses a list that is not empty.`;

const CreateWebhookFilter = webhookFilter(
  z.array(WebhookEventTypePattern).max(100),
  z.array(ProjectId).max(100),
  { deprecated: true, description: teamFilterDeprecation },
).openapi("CreateWebhookFilter");

export const SubscriptionFilter = WebhookFilter.extend({
  involvesOwner: z.boolean().openapi({
    description:
      "True on an agent's webhook, set with `PUT /api/v1/agents/{id}/webhook`. It sends only the events that involve the agent.",
  }),
}).openapi("SubscriptionFilter");
export type SubscriptionFilter = z.infer<typeof SubscriptionFilter>;

const reservedHeaderNames = [
  "connection",
  "content-encoding",
  "content-length",
  "content-type",
  "expect",
  "host",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
];
const reservedHeaderPrefixes = ["proxy-", "resolay-", "webhook-"];

const WebhookCustomHeaderName = z
  .string()
  .max(128)
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/, {
    error: "Use only letters, digits, and !#$%&'*+-.^_`|~ in a header name.",
  })
  .refine(
    (name) => {
      const lower = name.toLowerCase();
      return !(
        reservedHeaderNames.includes(lower) ||
        reservedHeaderPrefixes.some((prefix) => lower.startsWith(prefix))
      );
    },
    { error: "This header name is reserved." },
  )
  .openapi({
    description: `The header's name. Reserved, in any case: ${reservedHeaderNames.join(", ")}, and names that start with ${reservedHeaderPrefixes.join(", ")}.`,
    example: "Authorization",
  });

const WebhookCustomHeaderValue = z
  .string()
  .max(4096)
  .regex(/^[!-~]([ -~]*[!-~])?$/, {
    error:
      "Use only printable ASCII characters in a header value, with no space at either end.",
  })
  .openapi({
    description: "The header's value. No response returns it.",
  });

export const WebhookCustomHeadersInput = z
  .array(
    z.strictObject({
      name: WebhookCustomHeaderName,
      value: WebhookCustomHeaderValue,
    }),
  )
  .max(20)
  .superRefine((headers, context) => {
    const seen = new Set<string>();
    for (const [index, { name }] of headers.entries()) {
      const lower = name.toLowerCase();
      if (seen.has(lower)) {
        context.addIssue({
          code: "custom",
          message: "Another header already has this name.",
          path: [index, "name"],
        });
      }
      seen.add(lower);
    }
  })
  .openapi("WebhookCustomHeadersInput", {
    description:
      "Secret headers to send with every delivery. The list replaces every stored header, and an empty list removes them all. Without this field, the stored headers stay, unless the request changes `url`, which removes them.",
  });
export type WebhookCustomHeadersInput = z.infer<
  typeof WebhookCustomHeadersInput
>;

export const WebhookResource = z
  .enum(["team", "workspace", "agent", "legacy"])
  .openapi("WebhookResource", {
    description:
      "`team` sends every event of the Team in `teamId`. `workspace` sends the events of Teams that were public when they happened, and events outside Teams. `agent` is set with `PUT /api/v1/agents/{id}/webhook`. `legacy` was created without `resource` and sends what its owner may read.",
  });
export type WebhookResource = z.infer<typeof WebhookResource>;

export const WebhookSubscription = z
  .object({
    id: WebhookId,
    resource: WebhookResource,
    teamId: z.nullable(ProjectId).openapi({
      description:
        "The Team of a `team` webhook, which `filter.projectIds` repeats. Null on every other kind.",
    }),
    ownerId: ActorId,
    url: z.url(),
    description: z.string(),
    filter: SubscriptionFilter,
    customHeaders: z.array(z.object({ name: z.string() })).openapi({
      description:
        "The names of the secret headers sent with every delivery. No response returns their values.",
    }),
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
    resource: WebhookResource.extract(["team", "workspace"])
      .optional()
      .openapi({
        description:
          "The kind to create. A request without it creates a `legacy` webhook.",
      }),
    teamId: ProjectId.optional().openapi({
      description: "The Team of a `team` webhook. No other kind takes it.",
    }),
    url: WebhookUrl,
    description: z.string().max(500).default(""),
    filter: CreateWebhookFilter.default({ types: [], projectIds: [] }),
    customHeaders: WebhookCustomHeadersInput.optional(),
  })
  .superRefine(({ resource, teamId, filter }, context) => {
    if ((resource === "team") !== (teamId !== undefined)) {
      context.addIssue({
        code: "custom",
        message: 'Send teamId together with resource "team".',
        path: ["teamId"],
      });
    }
    if (resource !== undefined && filter.projectIds.length > 0) {
      context.addIssue({
        code: "custom",
        message: "A team or workspace webhook takes no team filter.",
        path: ["filter", "projectIds"],
      });
    }
  })
  .openapi("CreateWebhook");
export type CreateWebhook = z.infer<typeof CreateWebhook>;

export const UpdateWebhook = z
  .object({
    url: WebhookUrl,
    description: z.string().max(500),
    filter: WebhookFilterInput,
    customHeaders: WebhookCustomHeadersInput,
    disabledReason: z.enum(["paused"]).nullable().openapi({
      description:
        "`paused` stops sending. `null` resumes from where fan-out stopped.",
    }),
  })
  .partial()
  .refine(
    ({ url, customHeaders }) =>
      url !== undefined || customHeaders === undefined,
    { error: "Send the URL together with customHeaders.", path: ["url"] },
  )
  .openapi("UpdateWebhook");
export type UpdateWebhook = z.infer<typeof UpdateWebhook>;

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
  "The URL is not https, it resolves to a private address that `RESOLAY_EGRESS_ALLOW` does not list, or its user name or password is not valid percent-encoding.",
);

const teamOwnerKeys =
  "A Team owner's key with `read` and `webhooks:manage` is not deprecated for webhooks that belong to that Team.";
const deprecatedKeys = `${deprecationPrefix} access with a key that lacks \`read\`, or with a key that lacks \`admin\` to a webhook that belongs to a person or an agent. A later release refuses both. The operation stays. ${teamOwnerKeys}`;

export const listWebhooksRoute = createRoute({
  method: "get",
  path: "/api/v1/webhooks",
  operationId: "listWebhooks",
  description: `${deprecationPrefix} access with a key that lacks \`read\`, which a later release refuses, and listing webhooks that belong to a person or an agent with a key that lacks \`admin\`, which a later release leaves out. The operation stays. ${teamOwnerKeys}`,
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "Webhook subscriptions.",
      ...json(page(WebhookSubscription)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      `${deprecationPrefix} this answer to a member. A later release answers \`200\` with the webhooks of the Teams the member owns, or an empty list. The \`403\` stays for a key that lacks a scope this needs, for an agent, and for an MCP client.`,
    ),
  },
});

export const createWebhookRoute = createRoute({
  method: "post",
  path: "/api/v1/webhooks",
  operationId: "createWebhook",
  description: `${deprecationPrefix} a request without \`resource\`, which a later release refuses. ${deprecatedKeys}`,
  security: authenticated,
  request: { body: { required: true, ...json(CreateWebhook) } },
  responses: {
    201: {
      description: "The subscription. It receives events appended from now on.",
      ...json(WebhookWithSecret),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "The credentials lack `webhooks:manage`, or `read` for a `team` or `workspace` webhook, the caller may not manage the Team or the workspace's webhooks, or the origin does not match.",
    ),
    404: problemResponse("The caller cannot read the Team in `teamId`."),
    422: egressBlockedResponse,
  },
});

export const getWebhookRoute = createRoute({
  method: "get",
  path: "/api/v1/webhooks/{id}",
  operationId: "getWebhook",
  description: deprecatedKeys,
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
  description: deprecatedKeys,
  security: authenticated,
  request: {
    params: webhookParams,
    body: { required: true, ...json(UpdateWebhook) },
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
  description: deprecatedKeys,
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
  description: deprecatedKeys,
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
  description: deprecatedKeys,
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
  description: deprecatedKeys,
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
  description: deprecatedKeys,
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
