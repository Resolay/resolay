import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createTokenRoute,
  listTokensRoute,
  revokeTokenRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { grantScopes } from "../../auth/scopes.ts";
import { sha256 } from "../../auth/secrets.ts";
import {
  activeToken,
  displayPrefix,
  newPersonalTokenSecret,
  toPersonalAccessToken,
} from "../../auth/tokens.ts";
import { one } from "../../db/client.ts";
import { apiToken } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, authorizeSession } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerTokenRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listTokensRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select()
      .from(apiToken)
      .where(
        and(
          eq(apiToken.actorId, auth.caller.user.id),
          isNull(apiToken.revokedAt),
          activeToken,
          start.after ? gt(apiToken.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(apiToken.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toPersonalAccessToken), 200);
  });

  app.openapi(createTokenRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const grant = grantScopes(auth.caller.scopes, request.scopes);
    if (!grant.granted) {
      return problem(c, "scope-exceeds-caller", { missing: grant.missing });
    }
    const secret = newPersonalTokenSecret();
    const row = one(
      await db
        .insert(apiToken)
        .values({
          actorId: auth.caller.user.id,
          name: request.name,
          prefix: displayPrefix(secret),
          hash: sha256(secret),
          scopes: grant.scopes,
          expiresAt:
            request.expiresInDays === null
              ? null
              : sql`now() + make_interval(days => ${request.expiresInDays})`,
        })
        .returning(),
    );
    return c.json({ ...toPersonalAccessToken(row), secret }, 201);
  });

  app.openapi(revokeTokenRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const revoked = await db
      .update(apiToken)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(apiToken.id, id),
          eq(apiToken.actorId, auth.caller.user.id),
          isNull(apiToken.revokedAt),
        ),
      )
      .returning({ id: apiToken.id });
    if (revoked.length === 0) return problem(c, "not-found");
    return c.body(null, 204);
  });
}
