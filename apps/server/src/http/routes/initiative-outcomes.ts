import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  getInitiativeOutcomeRoute,
  listInitiativeOutcomesRoute,
  saveInitiativeOutcomeRoute,
} from "@resolay/schema";
import {
  findInitiativeOutcome,
  listInitiativeOutcomes,
  saveInitiativeOutcome,
  staleLink,
} from "../../db/initiative-links.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import { replayHeaders, unanswered } from "../idempotency.ts";
import { decodeCursor } from "../pagination.ts";
import { admitPlanning, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

export function registerInitiativeOutcomeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi(
    { ...listInitiativeOutcomesRoute, middleware: reads },
    async (c) => {
      const { id } = c.req.valid("param");
      const { cursor, limit } = c.req.valid("query");
      const start = decodeCursor(cursor);
      if (!start.valid)
        return problem(c, "validation", { errors: start.errors });
      const caller = c.get("planner");
      const { after } = start;
      const list = await listInitiativeOutcomes(db, caller, id, after, limit);
      return list ? c.json(list, 200) : problem(c, "not-found");
    },
  );

  app.openapi(
    { ...getInitiativeOutcomeRoute, middleware: reads },
    async (c) => {
      const { id, outcomeId } = c.req.valid("param");
      const caller = c.get("planner");
      const found = await findInitiativeOutcome(db, caller, id, outcomeId);
      if (!found) return problem(c, "not-found");
      return c.json(found, 200, { ETag: found.etag });
    },
  );

  app.openapi(
    { ...saveInitiativeOutcomeRoute, middleware: writes },
    async (c) => {
      const caller = c.get("planner");
      const { id, outcomeId } = c.req.valid("param");
      const sent = {
        headers: c.req.valid("header"),
        body: c.req.valid("json"),
      };
      const run = await transactPlanned(
        c,
        db,
        sent,
        staleLink,
        (tx, { linked }, tag) =>
          saveInitiativeOutcome(tx, caller, id, outcomeId, linked, tag),
      );
      if (run.outcome !== "answered") return unanswered(c, run);
      const now = await findInitiativeOutcome(db, caller, id, outcomeId);
      if (!now) return problem(c, "not-found");
      return c.json(now, 200, {
        ETag: now.etag,
        ...replayHeaders(run.replayed),
      });
    },
  );
}
