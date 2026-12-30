import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createFavoriteRoute,
  deleteFavoriteRoute,
  listFavoritesRoute,
  moveFavoriteRoute,
} from "@resolay/schema";
import {
  addFavorite,
  listFavorites,
  moveFavorite,
  removeFavorite,
} from "../../db/favorites.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, visiting } from "../caller.ts";
import { transactRefusable } from "../idempotency.ts";
import { problem } from "../problem.ts";

export function registerFavoriteRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listFavoritesRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "read"));
    if ("denied" in auth) return auth.denied;
    const data = await listFavorites(
      db,
      auth.caller,
      c.req.valid("query").workspaceViews === "true",
    );
    return data ? c.json({ data }, 200) : problem(c, "unauthenticated");
  });

  app.openapi(createFavoriteRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const run = await transactRefusable(db, (tx) =>
      addFavorite(tx, auth.caller, c.req.valid("json")),
    );
    if ("refusal" in run) return problem(c, run.refusal.problem);
    return c.json(run.result.body, run.result.added ? 201 : 200);
  });

  app.openapi(moveFavoriteRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const run = await transactRefusable(db, (tx) =>
      moveFavorite(tx, auth.caller, id, c.req.valid("json")),
    );
    if ("refusal" in run) return problem(c, run.refusal.problem);
    return c.json(run.result, 200);
  });

  app.openapi(deleteFavoriteRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const removed = await removeFavorite(
      db,
      auth.caller.actor.id,
      c.req.valid("param").id,
    );
    return removed ? c.body(null, 204) : problem(c, "not-found");
  });
}
