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
import { isOfCurrentGeneration } from "../../db/planning-tag.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "../idempotency.ts";
import { admitPlanning } from "../planning.ts";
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
    const { "idempotency-key": key, "if-match": tag } = c.req.valid("header");
    const request = c.req.valid("json");
    if (!(await isOfCurrentGeneration(db, tag)))
      return problem(c, staleTask.problem, { title: staleTask.title });
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, caller.actor.id, key, request, tag),
      (tx) => saveInitiativeTask(tx, caller, id, taskId, request.included, tag),
      (saved) => ({ status: 200, body: saved }),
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
