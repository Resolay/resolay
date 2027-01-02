import type { OpenAPIHono } from "@hono/zod-openapi";
import { listInitiativeTasksRoute } from "@resolay/schema";
import { listInitiativeTasks } from "../../db/required-work.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { admitPlanning, answerPage } from "../planning.ts";

export function registerRequiredWorkRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const middleware = admitPlanning(planning, "read");

  app.openapi({ ...listInitiativeTasksRoute, middleware }, (c) => {
    const { id } = c.req.valid("param");
    const { cursor, ...selection } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listInitiativeTasks(db, c.get("planner"), id, { ...selection, after }),
    );
  });
}
