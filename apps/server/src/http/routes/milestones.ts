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
import { replayHeaders, unanswered } from "../idempotency.ts";
import { decodeCursor } from "../pagination.ts";
import { admitPlanning, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

const receipt = Milestone.pick({ id: true });

export function registerMilestoneRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listMilestonesRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const planner = c.get("planner");
    const list = await listMilestones(db, planner, id, start.after, limit);
    if (!list) return problem(c, "not-found");
    return c.json(list, 200, { ETag: list.etag });
  });

  app.openapi({ ...createMilestoneRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id: outcomeId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(
      c,
      db,
      sent,
      staleMilestones,
      (tx, body, tag) => createMilestone(tx, caller, outcomeId, body, tag),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const { id } = receipt.parse(run.response.body);
    const saved = await findMilestone(db, caller, id);
    if (!saved) return problem(c, "not-found");
    return c.json(saved, 201, {
      ETag: saved.etag,
      ...replayHeaders(run.replayed),
    });
  });

  app.openapi({ ...getMilestoneRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const found = await findMilestone(db, c.get("planner"), id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, { ETag: found.etag });
  });

  app.openapi({ ...updateMilestoneRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(
      c,
      db,
      sent,
      staleMilestone,
      (tx, body, tag) => updateMilestone(tx, caller, id, body, tag),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const saved = await findMilestone(db, caller, id);
    if (!saved) return problem(c, "not-found");
    return c.json(saved, 200, {
      ETag: saved.etag,
      ...replayHeaders(run.replayed),
    });
  });

  app.openapi({ ...listMilestoneTasksRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const { cursor, ...selection } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const { after } = start;
    const planner = c.get("planner");
    const work = { ...selection, after };
    const page = await listMilestoneTasks(db, planner, id, work);
    return page ? c.json(page, 200) : problem(c, "not-found");
  });
}
