import type { OpenAPIHono } from "@hono/zod-openapi";
import { listActivityRoute, listActivityTasksRoute } from "@resolay/schema";
import { listActivity } from "../../db/activity.ts";
import { listActivityTasks } from "../../db/task-spans.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeVisit } from "../caller.ts";
import { problem } from "../problem.ts";

export function registerActivityRoute(
  app: OpenAPIHono<AppEnv>,
  { db, now }: AppDependencies,
): void {
  app.openapi(listActivityRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const result = await listActivity(db, auth.caller, c.req.valid("query"));
    if ("errors" in result) return problem(c, "validation", result);
    return c.json(result, 200);
  });
  app.openapi(listActivityTasksRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const query = c.req.valid("query");
    const result = await listActivityTasks(db, auth.caller, query, now);
    if (!("problem" in result))
      return c.json(result, 200, { "Cache-Control": "no-store" });
    return result.problem === "validation"
      ? problem(c, "validation", { errors: result.errors })
      : problem(c, result.problem);
  });
}
