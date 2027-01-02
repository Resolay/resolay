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
import {
  admitPlanning,
  answerFound,
  answerPage,
  writePlanned,
} from "../planning.ts";

export function registerInitiativeOutcomeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listInitiativeOutcomesRoute, middleware: reads }, (c) => {
    const { id } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listInitiativeOutcomes(db, c.get("planner"), id, after, limit),
    );
  });

  app.openapi(
    { ...getInitiativeOutcomeRoute, middleware: reads },
    async (c) => {
      const { id, outcomeId } = c.req.valid("param");
      return answerFound(
        c,
        await findInitiativeOutcome(db, c.get("planner"), id, outcomeId),
      );
    },
  );

  app.openapi({ ...saveInitiativeOutcomeRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id, outcomeId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      200,
      staleLink,
      (tx, { linked }, tag) =>
        saveInitiativeOutcome(tx, caller, id, outcomeId, linked, tag),
      () => findInitiativeOutcome(db, caller, id, outcomeId),
    );
  });
}
