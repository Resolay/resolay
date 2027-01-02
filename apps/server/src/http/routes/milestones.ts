import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createMilestoneRoute,
  getMilestoneRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  Milestone,
  updateMilestoneRoute,
} from "@resolay/schema";
import {
  createMilestone,
  findMilestone,
  listMilestones,
  staleMilestone,
  staleMilestones,
  updateMilestone,
} from "../../db/milestones.ts";
import { listMilestoneTasks } from "../../db/required-work.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import {
  admitPlanning,
  answerFound,
  answerPage,
  writePlanned,
} from "../planning.ts";

const receipt = Milestone.pick({ id: true });

export function registerMilestoneRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listMilestonesRoute, middleware: reads }, (c) => {
    const { id } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listMilestones(db, c.get("planner"), id, after, limit),
    );
  });

  app.openapi({ ...createMilestoneRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id: outcomeId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      201,
      staleMilestones,
      (tx, body, tag) => createMilestone(tx, caller, outcomeId, body, tag),
      (saved) => findMilestone(db, caller, receipt.parse(saved).id),
    );
  });

  app.openapi({ ...getMilestoneRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    return answerFound(c, await findMilestone(db, c.get("planner"), id));
  });

  app.openapi({ ...updateMilestoneRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      200,
      staleMilestone,
      (tx, body, tag) => updateMilestone(tx, caller, id, body, tag),
      () => findMilestone(db, caller, id),
    );
  });

  app.openapi({ ...listMilestoneTasksRoute, middleware: reads }, (c) => {
    const { id } = c.req.valid("param");
    const { cursor, ...selection } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listMilestoneTasks(db, c.get("planner"), id, { ...selection, after }),
    );
  });
}
