import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  archiveOutcomeRoute,
  createOutcomeRoute,
  getOutcomeRoute,
  listOutcomesRoute,
  Outcome,
  restoreOutcomeRoute,
  updateOutcomeRoute,
} from "@resolay/schema";
import {
  canReplayOutcome,
  createOutcome,
  findOutcome,
  listOutcomes,
  setOutcomeArchived,
  updateOutcome,
} from "../../db/outcomes.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeVisit, authorizeWrite } from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  transactRefusable,
} from "../idempotency.ts";
import { problem } from "../problem.ts";

const invalidLead = {
  title:
    "The lead must be an active member of a participating team you can see, or an active person when such a team is public",
};

const etag = (item: Outcome) => ({ ETag: `"${item.version}"` });

export function registerOutcomeRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, now }: AppDependencies,
) {
  app.openapi(listOutcomesRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const page = await listOutcomes(db, auth.caller, c.req.valid("query"));
    if ("problem" in page)
      return page.problem === "validation"
        ? problem(c, page.problem, { errors: page.errors })
        : problem(c, page.problem);
    return c.json(page, 200);
  });

  app.openapi(getOutcomeRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const found = await findOutcome(db, auth.caller, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, etag(found));
  });

  app.openapi(createOutcomeRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(
        c,
        auth.caller.actor.id,
        c.req.valid("header")["idempotency-key"],
        request,
      ),
      (tx) => createOutcome(tx, auth.caller, request, now()),
      (body) => ({ status: 201, body }),
    );
    if (run.outcome === "refused") {
      const { refusal } = run;
      if (refusal.problem === "validation")
        return problem(c, "validation", { errors: refusal.errors });
      if (refusal.problem === "actor-not-member")
        return problem(c, refusal.problem, invalidLead);
      return problem(c, refusal.problem);
    }
    if (run.outcome === "running") return problem(c, "idempotency-key-in-use");
    if (run.outcome === "reused") return problem(c, "idempotency-key-reused");
    const body = Outcome.parse(run.response.body);
    if (run.replayed && !(await canReplayOutcome(db, auth.caller, body)))
      return problem(c, "not-found");
    return c.json(body, 201, { ...etag(body), ...replayHeaders(run.replayed) });
  });

  app.openapi(updateOutcomeRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const patch = c.req.valid("json");
    const match = c.req.valid("header")["if-match"];
    const expectedVersion =
      !match || match === "*" ? null : Number(match.slice(1, -1));
    const run = await transactRefusable(db, (tx) =>
      updateOutcome(tx, auth.caller, id, patch, expectedVersion, now()),
    );
    if ("refusal" in run) {
      if (run.refusal.problem === "validation")
        return problem(c, "validation", { errors: run.refusal.errors });
      if (run.refusal.problem === "actor-not-member")
        return problem(c, run.refusal.problem, invalidLead);
      if (run.refusal.problem === "precondition-failed")
        return problem(c, run.refusal.problem, {
          title: "The project changed since the version in If-Match",
          version: run.refusal.version,
        });
      const { problem: slug, ...details } = run.refusal;
      return problem(c, slug, details);
    }
    if (run.result === null) return c.body(null, 204);
    return c.json(run.result, 200, etag(run.result));
  });

  for (const [route, archived] of [
    [archiveOutcomeRoute, true],
    [restoreOutcomeRoute, false],
  ] as const) {
    app.openapi(route, async (c) => {
      const auth = authorizeWrite(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { id } = c.req.valid("param");
      const run = await transactRefusable(db, (tx) =>
        setOutcomeArchived(tx, auth.caller, id, archived, now()),
      );
      if ("refusal" in run) return problem(c, run.refusal.problem);
      return c.json(run.result, 200, etag(run.result));
    });
  }
}
