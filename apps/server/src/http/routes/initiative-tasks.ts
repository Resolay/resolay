import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getInitiativeTaskRoute,
  saveInitiativeTaskRoute,
} from "@resolay/schema";
import {
  findInitiativeTask,
  saveInitiativeTask,
  staleTask,
} from "../../db/initiative-tasks.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { replayHeaders, unanswered } from "../idempotency.ts";
import { admitPlanning, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

export function registerInitiativeTaskRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...getInitiativeTaskRoute, middleware: reads }, async (c) => {
    const { id, taskId } = c.req.valid("param");
    const found = await findInitiativeTask(db, c.get("planner"), id, taskId);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, { ETag: found.etag });
  });

  app.openapi({ ...saveInitiativeTaskRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id, taskId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(c, db, sent, staleTask, (tx, body, tag) =>
      saveInitiativeTask(tx, caller, id, taskId, body.included, tag),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const now = await findInitiativeTask(db, caller, id, taskId);
    if (!now) return problem(c, "not-found");
    return c.json(now, 200, {
      ETag: now.etag,
      ...replayHeaders(run.replayed),
    });
  });
}
