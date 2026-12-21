import type { OpenAPIHono } from "@hono/zod-openapi";
import { listActivityRoute } from "@resolay/schema";
import { listActivity } from "../../db/activity.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize } from "../caller.ts";
import { problem } from "../problem.ts";

export function registerActivityRoute(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listActivityRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const result = await listActivity(
      db,
      auth.caller.actor,
      c.req.valid("query"),
    );
    if ("errors" in result) return problem(c, "validation", result);
    return c.json(result, 200);
  });
}
