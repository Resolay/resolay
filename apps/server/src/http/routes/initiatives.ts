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
import {
  admitPlanning,
  answerFound,
  answerPage,
  writePlanned,
} from "../planning.ts";

const receipt = Initiative.pick({ id: true });

export function registerInitiativeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listInitiativesRoute, middleware: reads }, (c) => {
    const { id } = c.req.valid("param");
    const { withdrawn, cursor, limit } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listInitiatives(db, c.get("planner"), id, withdrawn, after, limit),
    );
  });

  app.openapi({ ...createInitiativeRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id: home } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      201,
      staleSet,
      (tx, body, tag) => createInitiative(tx, caller, home, body, tag),
      (saved) => findInitiative(db, caller, receipt.parse(saved).id),
    );
  });

  app.openapi({ ...getInitiativeRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    return answerFound(c, await findInitiative(db, c.get("planner"), id));
  });

  app.openapi({ ...updateInitiativeRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      200,
      staleInitiative,
      (tx, body, tag) => updateInitiative(tx, caller, id, body, tag),
      () => findInitiative(db, caller, id),
    );
  });
}
