import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  humansOnlyResponse,
  sessionOnly,
  sessionOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { NotificationChannel, NotificationId } from "./notifications.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  problemResponse,
  retryAfterProblemResponse,
  validationResponse,
} from "./problem.ts";

export const PushSubscriptionId = z
  .uuid()
  .brand<"PushSubscriptionId">()
  .openapi("PushSubscriptionId");
export type PushSubscriptionId = z.infer<typeof PushSubscriptionId>;

export const PushChannel = NotificationChannel.extract([
  "desktop",
  "mobile",
]).openapi("PushChannel", {
  description:
    "The preference channel this browser's pushes follow: `mobile` for a phone or tablet, `desktop` otherwise.",
});
export type PushChannel = z.infer<typeof PushChannel>;

export const PushSubscription = z
  .object({
    id: PushSubscriptionId,
    channel: PushChannel,
    endpointHint: z.string().openapi({
      description: "The push service's host.",
      example: "fcm.googleapis.com",
    }),
    createdAt: z.iso.datetime(),
    current: z.boolean().openapi({
      description: "True for the subscription of the caller's session.",
    }),
  })
  .openapi("PushSubscription");
export type PushSubscription = z.infer<typeof PushSubscription>;

export const CreatePushSubscription = z
  .object({
    endpoint: z.url({ protocol: /^https?$/ }).max(2048),
    keys: z.object({
      p256dh: z
        .string()
        .regex(/^B[\w-]{86}=?$/)
        .openapi({
          description:
            "The browser's P-256 public key, base64url, an uncompressed point.",
        }),
      auth: z
        .string()
        .regex(/^[\w-]{22}(==)?$/)
        .openapi({ description: "The 16-byte auth secret, base64url." }),
    }),
    expirationTime: z.number().nullable(),
    vapidPublicKey: z.string().openapi({
      description:
        "The `vapidPublicKey` of the instance that the browser subscribed with.",
    }),
    channel: PushChannel,
  })
  .openapi("CreatePushSubscription", {
    description:
      "The browser's `PushSubscription.toJSON()`, plus `vapidPublicKey` and `channel`.",
  });
export type CreatePushSubscription = z.infer<typeof CreatePushSubscription>;

export const PushPayload = z.object({
  notificationId: NotificationId.nullable(),
  title: z.string(),
  body: z.string(),
  url: z.url(),
  tag: z.string(),
});
export type PushPayload = z.infer<typeof PushPayload>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

export const listPushSubscriptionsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/push-subscriptions",
  operationId: "listPushSubscriptions",
  security: authenticated,
  request: { query: PageQuery },
  responses: {
    200: {
      description: "The caller's push subscriptions, newest first.",
      ...json(page(PushSubscription)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const createPushSubscriptionRoute = createRoute({
  method: "post",
  path: "/api/v1/me/push-subscriptions",
  operationId: "createPushSubscription",
  description:
    "Registers the push subscription of the caller's session, replacing the session's earlier one. An endpoint belongs to one person: registering it removes anyone else's subscription with that endpoint.",
  security: sessionOnly,
  request: { body: { required: true, ...json(CreatePushSubscription) } },
  responses: {
    200: {
      description: "The session already has this subscription.",
      ...json(PushSubscription),
    },
    201: {
      description: "The subscription is registered.",
      ...json(PushSubscription),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    409: problemResponse(
      "`vapid-key-changed`: `vapidPublicKey` is not the instance's current key, or push is off. Nothing is stored. Subscribe again with the instance's `vapidPublicKey`.",
    ),
    422: problemResponse(
      "`egress-blocked`: the endpoint is not https or not a public address. `RESOLAY_EGRESS_ALLOW` does not apply to it.",
    ),
  },
});

export const deletePushSubscriptionRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/push-subscriptions/{id}",
  operationId: "deletePushSubscription",
  security: authenticated,
  request: { params: z.object({ id: PushSubscriptionId }) },
  responses: {
    204: { description: "The subscription is removed." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: problemResponse("No such push subscription is the caller's."),
  },
});

export const testPushSubscriptionsRoute = createRoute({
  method: "post",
  path: "/api/v1/me/push-subscriptions/test",
  operationId: "testPushSubscriptions",
  description:
    "Queues a test push to each of the caller's push subscriptions. At most three requests a minute. The answer carries `X-RateLimit-Endpoint-Requests-Limit`, `X-RateLimit-Endpoint-Requests-Remaining`, `X-RateLimit-Endpoint-Requests-Reset` in UTC epoch milliseconds, and `X-RateLimit-Endpoint-Name: pushSubscriptionTest`.",
  security: sessionOnly,
  responses: {
    202: {
      description:
        "The test pushes are queued, one per subscription. Delivery is not confirmed.",
    },
    401: unauthenticatedResponse,
    403: sessionOnlyResponse,
    429: retryAfterProblemResponse(
      "Three test requests in the last minute. Retry after the `Retry-After` header.",
    ),
  },
});
