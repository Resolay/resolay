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
import { decodeCursor } from "../pagination.ts";
import { admitPlanning, answerPlanned, transactPlanned } from "../planning.ts";
import { problem } from "../problem.ts";

const receipt = Commitment.pick({ id: true });

export function registerCommitmentRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, planning }: AppDependencies,
): void {
  const reads = admitPlanning(planning, "read");
  const writes = admitPlanning(planning, "tasks:write");

  app.openapi({ ...listCommitmentsRoute, middleware: reads }, async (c) => {
    const { id } = c.req.valid("param");
    const { cursor, limit, state } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const caller = c.get("planner");
    const { after } = start;
    const list = await listCommitments(db, caller, id, state, after, limit);
    if (!list) return problem(c, "not-found");
    return c.json(list, 200, { ETag: list.etag });
  });

  app.openapi({ ...createCommitmentRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(
      c,
      db,
      sent,
      staleCommitments,
      (tx, { text }, tag) => createCommitment(tx, caller, id, text, tag),
    );
    return answerPlanned(c, run, 201, (saved) =>
      findCommitment(db, caller, id, receipt.parse(saved).id),
    );
  });

  app.openapi({ ...getCommitmentRoute, middleware: reads }, async (c) => {
    const { id, commitmentId } = c.req.valid("param");
    const caller = c.get("planner");
    const found = await findCommitment(db, caller, id, commitmentId);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, { ETag: found.etag });
  });

  app.openapi({ ...settleCommitmentRoute, middleware: writes }, async (c) => {
    const caller = c.get("planner");
    const { id, commitmentId } = c.req.valid("param");
    const sent = { headers: c.req.valid("header"), body: c.req.valid("json") };
    const run = await transactPlanned(
      c,
      db,
      sent,
      staleCommitment,
      (tx, { settlement }, tag) =>
        settleCommitment(tx, caller, id, commitmentId, settlement, tag),
    );
    return answerPlanned(c, run, 200, () =>
      findCommitment(db, caller, id, commitmentId),
    );
  });
}
