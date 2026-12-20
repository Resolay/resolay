import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createTokenRoute,
  listTokensRoute,
  revokeTokenRoute,
} from "@resolay/schema";
import { grantScopes } from "../../auth/scopes.ts";
import { holdSessionAndAccount } from "../../auth/sessions.ts";
import {
  activeTokensOf,
  createPersonalToken,
  revokeToken,
  toPersonalAccessToken,
} from "../../auth/tokens.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, authorizeSession } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

export function registerTokenRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listTokensRoute, async (c) => {
    const auth = authorizeHuman(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await activeTokensOf(db, auth.user.id, {
      after: start.after,
      limit,
    });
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
    const created = await db.transaction(async (tx) =>
      (await holdSessionAndAccount(tx, auth.user.id, auth.sessionId, "share"))
        ? createPersonalToken(tx, auth.user.id, {
            ...request,
            scopes: grant.scopes,
          })
        : null,
    );
    if (!created) return problem(c, "unauthenticated");
    return c.json(created, 201);
  });

  app.openapi(revokeTokenRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    if (!(await revokeToken(db, auth.user.id, id))) {
      return problem(c, "not-found");
    }
    return c.body(null, 204);
  });
}
