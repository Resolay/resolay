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
import { admitPlanning, answerFound, writePlanned } from "../planning.ts";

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
      return answerFound(
        c,
        await findPlannedTask(db, c.get("planner"), plan, id, taskId),
      );
    });

    app.openapi({ ...save, middleware: writes }, (c) => {
      const caller = c.get("planner");
      const { id, taskId } = c.req.valid("param");
      const sent = {
        headers: c.req.valid("header"),
        body: c.req.valid("json"),
      };
      return writePlanned(
        c,
        db,
        sent,
        200,
        plan.stale,
        (tx, body, tag) =>
          savePlannedTask(tx, caller, plan, id, taskId, body, tag),
        () => findPlannedTask(db, caller, plan, id, taskId),
      );
    });
  }
}
