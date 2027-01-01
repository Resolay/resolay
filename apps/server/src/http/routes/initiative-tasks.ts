import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getInitiativeTaskRoute,
  getMilestoneTaskRoute,
  saveInitiativeTaskRoute,
  saveMilestoneTaskRoute,
} from "@resolay/schema";
import {
  findPlannedTask,
  plans,
  savePlannedTask,
} from "../../db/initiative-tasks.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { replayHeaders, unanswered } from "../idempotency.ts";
import { admitPlanning, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

const routes = [
  {
    plan: plans.initiative,
    get: getInitiativeTaskRoute,
    save: saveInitiativeTaskRoute,
  },
  {
    plan: plans.milestone,
    get: getMilestoneTaskRoute,
    save: saveMilestoneTaskRoute,
  },
];

export function registerPlannedTaskRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  for (const { plan, get, save } of routes) {
    app.openapi({ ...get, middleware: reads }, async (c) => {
      const { id, taskId } = c.req.valid("param");
      const caller = c.get("planner");
      const found = await findPlannedTask(db, caller, plan, id, taskId);
      if (!found) return problem(c, "not-found");
      return c.json(found, 200, { ETag: found.etag });
    });

    app.openapi({ ...save, middleware: writes }, async (c) => {
      const caller = c.get("planner");
      const { id, taskId } = c.req.valid("param");
      const sent = {
        headers: c.req.valid("header"),
        body: c.req.valid("json"),
      };
      const run = await transactPlanned(
        c,
        db,
        sent,
        plan.stale,
        (tx, body, tag) =>
          savePlannedTask(tx, caller, plan, id, taskId, body, tag),
      );
      if (run.outcome !== "answered") return unanswered(c, run);
      const now = await findPlannedTask(db, caller, plan, id, taskId);
      if (!now) return problem(c, "not-found");
      return c.json(now, 200, {
        ETag: now.etag,
        ...replayHeaders(run.replayed),
      });
    });
  }
}
