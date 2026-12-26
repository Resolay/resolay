import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createPushSubscriptionRoute,
  deletePushSubscriptionRoute,
  listPushSubscriptionsRoute,
  type PushSubscriptionId,
  testPushSubscriptionsRoute,
} from "@resolay/schema";
import { and, desc, eq, lt } from "drizzle-orm";
import { sha256 } from "../../auth/secrets.ts";
import { pushSubscription } from "../../db/schema.ts";
import { isUncompressedP256Point } from "../../push/encryption.ts";
import {
  queueTestPushes,
  registerPushSubscription,
  toPushSubscription,
} from "../../push/subscriptions.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, authorizeSession } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { urlAllowed } from "./webhooks.ts";

export function registerPushSubscriptionRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey, pushEgressAllow }: AppDependencies,
): void {
  app.openapi(listPushSubscriptionsRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select()
      .from(pushSubscription)
      .where(
        and(
          eq(pushSubscription.userId, auth.user.id),
          start.after
            ? lt(pushSubscription.id, start.after as PushSubscriptionId)
            : undefined,
        ),
      )
      .orderBy(desc(pushSubscription.id))
      .limit(limit + 1);
    const { credential } = auth.caller;
    const own =
      credential.kind === "session" ? sha256(credential.sessionId) : null;
    return c.json(
      pageOf(rows, limit, (row) => toPushSubscription(row, own)),
      200,
    );
  });

  app.openapi(createPushSubscriptionRoute, async (c) => {
    const auth = authorizeSession(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    if (!(await urlAllowed(pushEgressAllow, request.endpoint))) {
      return problem(c, "egress-blocked");
    }
    if (
      !isUncompressedP256Point(Buffer.from(request.keys.p256dh, "base64url"))
    ) {
      return problem(c, "validation", {
        errors: [
          {
            in: "body" as const,
            pointer: "/keys/p256dh",
            detail: "Not a point on P-256.",
          },
        ],
      });
    }
    const sessionIdHash = sha256(auth.sessionId);
    const registration = await db.transaction((tx) =>
      registerPushSubscription(
        tx,
        secretKey,
        { userId: auth.user.id, sessionIdHash },
        request,
      ),
    );
    switch (registration.kind) {
      case "vapid-key-changed":
        return problem(c, "vapid-key-changed");
      case "session-ended":
        return problem(c, "unauthenticated");
      case "unchanged":
        return c.json(toPushSubscription(registration.row, sessionIdHash), 200);
      case "registered":
        return c.json(toPushSubscription(registration.row, sessionIdHash), 201);
    }
  });

  app.openapi(deletePushSubscriptionRoute, async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const deleted = await db
      .delete(pushSubscription)
      .where(
        and(
          eq(pushSubscription.id, c.req.valid("param").id),
          eq(pushSubscription.userId, auth.user.id),
        ),
      )
      .returning({ id: pushSubscription.id });
    if (deleted.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });

  app.openapi(testPushSubscriptionsRoute, async (c) => {
    const auth = authorizeSession(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const request = await queueTestPushes(db, auth.user.id);
    const { limit, remaining, resetAt } = request.window;
    c.header("x-ratelimit-endpoint-requests-limit", String(limit));
    c.header("x-ratelimit-endpoint-requests-remaining", String(remaining));
    c.header("x-ratelimit-endpoint-requests-reset", String(resetAt));
    c.header("x-ratelimit-endpoint-name", "pushSubscriptionTest");
    if (request.kind === "limited") {
      c.header("retry-after", String(request.retryAfterSeconds));
      return problem(c, "too-many-attempts");
    }
    return c.body(null, 202);
  });
}
