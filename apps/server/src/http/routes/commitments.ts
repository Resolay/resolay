import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  Commitment,
  createCommitmentRoute,
  getCommitmentRoute,
  listCommitmentsRoute,
  settleCommitmentRoute,
} from "@resolay/schema";
import {
  createCommitment,
  findCommitment,
  listCommitments,
  settleCommitment,
  staleCommitment,
  staleCommitments,
} from "../../db/commitments.ts";
import type { AppDependencies } from "../app.ts";
import type { AppEnv } from "../caller.ts";
import {
  admitPlanning,
  answerFound,
  answerPage,
  writePlanned,
} from "../planning.ts";

const receipt = Commitment.pick({ id: true });

export function registerCommitmentRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listCommitmentsRoute, middleware: reads }, (c) => {
    const { id } = c.req.valid("param");
    const { cursor, limit, state } = c.req.valid("query");
    return answerPage(c, cursor, (after) =>
      listCommitments(db, c.get("planner"), id, state, after, limit),
    );
  });

  app.openapi({ ...createCommitmentRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      201,
      staleCommitments,
      (tx, { text }, tag) => createCommitment(tx, caller, id, text, tag),
      (saved) => findCommitment(db, caller, id, receipt.parse(saved).id),
    );
  });

  app.openapi({ ...getCommitmentRoute, middleware: reads }, async (c) => {
    const { id, commitmentId } = c.req.valid("param");
    return answerFound(
      c,
      await findCommitment(db, c.get("planner"), id, commitmentId),
    );
  });

  app.openapi({ ...settleCommitmentRoute, middleware: writes }, (c) => {
    const caller = c.get("planner");
    const { id, commitmentId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    return writePlanned(
      c,
      db,
      sent,
      200,
      staleCommitment,
      (tx, { settlement }, tag) =>
        settleCommitment(tx, caller, id, commitmentId, settlement, tag),
      () => findCommitment(db, caller, id, commitmentId),
    );
  });
}
