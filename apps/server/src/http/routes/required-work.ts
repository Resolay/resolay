import type { OpenAPIHono } from "@hono/zod-openapi";
import { listInitiativeTasksRoute } from "@resolay/schema";
import { listInitiativeTasks } from "../../db/required-work.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { decodeCursor } from "../pagination.ts";
import { admitPlanning } from "../planning.ts";
import { problem } from "../problem.ts";

export function registerRequiredWorkRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const middleware = admitPlanning(planning, "read");

  app.openapi({ ...listInitiativeTasksRoute, middleware }, async (c) => {
    const { id } = c.req.valid("param");
    const { cursor, ...selection } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const page = await listInitiativeTasks(db, c.get("planner"), id, {
      ...selection,
      after: start.after,
    });
    return page ? c.json(page, 200) : problem(c, "not-found");
  });
}
