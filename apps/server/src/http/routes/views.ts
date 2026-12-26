import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createViewRoute,
  deleteViewRoute,
  getViewRoute,
  listViewsRoute,
  SavedView,
  updateViewRoute,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import { projectFor } from "../../db/projects.ts";
import { project } from "../../db/schema.ts";
import {
  createView,
  deleteView,
  findView,
  listViews,
  updateView,
} from "../../db/views.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeVisit, authorizeWrite } from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  transactRefusable,
} from "../idempotency.ts";
import { problem } from "../problem.ts";

const etag = ({ version }: SavedView) => ({ ETag: `"${version}"` });

export function registerViewRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, now }: AppDependencies,
): void {
  app.openapi(listViewsRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const page = await listViews(db, auth.caller, c.req.valid("query"));
    if (!("problem" in page)) return c.json(page, 200);
    return page.problem === "validation"
      ? problem(c, page.problem, { errors: page.errors })
      : problem(c, page.problem);
  });

  app.openapi(createViewRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { caller } = auth;
    const request = c.req.valid("json");
    const team = eq(project.id, request.teamId);
    if ("problem" in (await projectFor(db, caller, team, "read")))
      return problem(c, "not-found");
    const key = c.req.valid("header")["idempotency-key"];
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, caller.actor.id, key, request),
      (tx) => createView(tx, caller, request),
      (body) => ({ status: 201, body }),
    );
    if (run.outcome === "refused")
      return run.refusal.problem === "validation"
        ? problem(c, run.refusal.problem, { errors: run.refusal.errors })
        : problem(c, run.refusal.problem);
    if (run.outcome === "running") return problem(c, "idempotency-key-in-use");
    if (run.outcome === "reused") return problem(c, "idempotency-key-reused");
    const body = SavedView.parse(run.response.body);
    if (run.replayed && !(await findView(db, caller, body.id)))
      return problem(c, "not-found");
    return c.json(body, 201, { ...etag(body), ...replayHeaders(run.replayed) });
  });

  app.openapi(getViewRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const found = await findView(db, auth.caller, c.req.valid("param").id);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, etag(found));
  });

  app.openapi(updateViewRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const patch = c.req.valid("json");
    const match = c.req.valid("header")["if-match"];
    const expectedVersion =
      !match || match === "*" ? null : Number(match.slice(1, -1));
    const run = await transactRefusable(db, (tx) =>
      updateView(tx, auth.caller, id, patch, expectedVersion, now()),
    );
    if ("result" in run) return c.json(run.result, 200, etag(run.result));
    const { refusal } = run;
    if (refusal.problem === "validation")
      return problem(c, refusal.problem, { errors: refusal.errors });
    if (refusal.problem === "precondition-failed")
      return problem(c, refusal.problem, {
        title: "The view changed since the version in If-Match",
        version: refusal.version,
      });
    return problem(c, refusal.problem);
  });

  app.openapi(deleteViewRoute, async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const run = await transactRefusable(db, (tx) =>
      deleteView(tx, auth.caller, id),
    );
    if ("refusal" in run) return problem(c, run.refusal.problem);
    return c.body(null, 204);
  });
}
