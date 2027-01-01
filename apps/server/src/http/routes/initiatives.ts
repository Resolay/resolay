import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createInitiativeRoute,
  getInitiativeRoute,
  Initiative,
  listInitiativesRoute,
  updateInitiativeRoute,
} from "@resolay/schema";
import {
  createInitiative,
  findInitiative,
  listInitiatives,
  staleInitiative,
  staleSet,
  updateInitiative,
} from "../../db/initiatives.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { replayHeaders, unanswered } from "../idempotency.ts";
import { decodeCursor } from "../pagination.ts";
import { admitPlanning, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

const receipt = Initiative.pick({ id: true });

export function registerInitiativeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listInitiativesRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const { withdrawn, cursor, limit } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const planner = c.get("planner");
    const list = await listInitiatives(
      db,
      planner,
      id,
      withdrawn,
      start.after,
      limit,
    );
    if (!list) return problem(c, "not-found");
    return c.json(list, 200, { ETag: list.etag });
  });

  app.openapi({ ...createInitiativeRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id: home } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(c, db, sent, staleSet, (tx, body, tag) =>
      createInitiative(tx, caller, home, body, tag),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const { id } = receipt.parse(run.response.body);
    const saved = await findInitiative(db, caller, id);
    if (!saved) return problem(c, "not-found");
    return c.json(saved, 201, {
      ETag: saved.etag,
      ...replayHeaders(run.replayed),
    });
  });

  app.openapi({ ...getInitiativeRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const found = await findInitiative(db, c.get("planner"), id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, { ETag: found.etag });
  });

  app.openapi({ ...updateInitiativeRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(
      c,
      db,
      sent,
      staleInitiative,
      (tx, body, tag) => updateInitiative(tx, caller, id, body, tag),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const saved = await findInitiative(db, caller, id);
    if (!saved) return problem(c, "not-found");
    return c.json(saved, 200, {
      ETag: saved.etag,
      ...replayHeaders(run.replayed),
    });
  });
}
