import type { OpenAPIHono, RouteConfig } from "@hono/zod-openapi";
import {
  createViewRoute,
  createWorkspaceViewRoute,
  deleteViewRoute,
  deleteWorkspaceViewRoute,
  getViewRoute,
  getWorkspaceViewRoute,
  listViewsRoute,
  listWorkspaceViewsRoute,
  page as pageOf,
  SavedView,
  updateViewRoute,
  updateWorkspaceViewRoute,
  WorkspaceView,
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
  expectedVersion,
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  transactRefusable,
  unanswered,
} from "../idempotency.ts";
import { problem } from "../problem.ts";

const staleTitle = "The view changed since the version in If-Match";

const etag = ({ version }: { version: number }) => ({ ETag: `"${version}"` });

export function registerViewRoutes(
  app: OpenAPIHono<AppEnv>,
  deps: AppDependencies,
): void {
  for (const scope of ["team", "workspace"] as const)
    register(app, deps, scope);
}

function register(
  app: OpenAPIHono<AppEnv>,
  { db, now }: AppDependencies,
  scope: "team" | "workspace",
) {
  const workspace = scope === "workspace";
  function route<A extends RouteConfig, B extends RouteConfig>(
    team: A,
    all: B,
  ): Pick<A | B, keyof (A | B)> {
    return workspace ? all : team;
  }
  app.openapi(route(listViewsRoute, listWorkspaceViewsRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const page = await listViews(db, auth.caller, c.req.valid("query"), scope);
    if (!("problem" in page))
      return c.json(
        (workspace ? pageOf(WorkspaceView) : pageOf(SavedView)).parse(page),
        200,
      );
    return page.problem === "validation"
      ? problem(c, page.problem, { errors: page.errors })
      : problem(c, page.problem);
  });

  app.openapi(route(createViewRoute, createWorkspaceViewRoute), async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { caller } = auth;
    const request = c.req.valid("json");
    if (
      "teamId" in request &&
      "problem" in
        (await projectFor(db, caller, eq(project.id, request.teamId), "read"))
    )
      return problem(c, "not-found");
    const key = c.req.valid("header")["idempotency-key"];
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, caller.actor.id, key, request),
      (tx) => createView(tx, caller, request),
      (body) => ({ status: 201, body }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    let body = (workspace ? WorkspaceView : SavedView).parse(run.response.body);
    if (run.replayed) {
      const current = await findView(db, caller, body.id, scope);
      if (!current) return problem(c, "not-found");
      if (workspace) body = current;
    }
    return c.json(body, 201, { ...etag(body), ...replayHeaders(run.replayed) });
  });

  app.openapi(route(getViewRoute, getWorkspaceViewRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const found = await findView(db, auth.caller, id, scope);
    if (!found) return problem(c, "not-found");
    return c.json(found, 200, etag(found));
  });

  app.openapi(route(updateViewRoute, updateWorkspaceViewRoute), async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const patch = c.req.valid("json");
    const version = expectedVersion(c.req.valid("header")["if-match"]);
    const run = await transactRefusable(db, (tx) =>
      updateView(tx, auth.caller, id, patch, scope, version, now()),
    );
    if ("result" in run) return c.json(run.result, 200, etag(run.result));
    const { refusal } = run;
    if (refusal.problem === "validation")
      return problem(c, refusal.problem, { errors: refusal.errors });
    if (refusal.problem === "precondition-failed")
      return problem(c, refusal.problem, {
        title: staleTitle,
        version: refusal.version,
      });
    return problem(c, refusal.problem);
  });

  app.openapi(route(deleteViewRoute, deleteWorkspaceViewRoute), async (c) => {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const version = expectedVersion(c.req.valid("header")["if-match"]);
    const run = await transactRefusable(db, (tx) =>
      deleteView(tx, auth.caller, id, version, scope),
    );
    if ("result" in run) return c.body(null, 204);
    const { refusal } = run;
    return refusal.problem === "precondition-failed"
      ? problem(c, refusal.problem, {
          title: staleTitle,
          version: refusal.version,
        })
      : problem(c, refusal.problem);
  });
}
