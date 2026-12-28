import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createViewPreferencesRoute,
  deleteViewPreferencesRoute,
  listViewPreferencesRoute,
  updateViewPreferencesRoute,
  viewPreferencesOf,
} from "@resolay/schema";
import { z } from "zod";
import {
  deleteViewPreferences,
  holdView,
  namedViewPreferences,
  replacePreferences,
  saveViewPreferences,
  viewPreferencesFor,
  visibleProjectId,
  visibleTo,
} from "../../db/view-preferences.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeHuman, visiting } from "../caller.ts";
import { problem, validationProblem } from "../problem.ts";
import { withTeamBody, withTeamQuery } from "../team-input.ts";

export function registerViewPreferencesRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(withTeamQuery(listViewPreferencesRoute), async (c) => {
    const auth = visiting(authorizeHuman(c, "read"));
    if ("denied" in auth) return auth.denied;
    const { viewType, project: key } = c.req.valid("query");
    const scope = await visibleProjectId(db, auth.caller, key);
    if ("problem" in scope) return problem(c, scope.problem);
    const data = await viewPreferencesFor(db, auth.user, {
      viewType,
      projectId: scope.projectId,
    });
    return c.json({ data }, 200);
  });

  const createWithTeam = withTeamBody(
    createViewPreferencesRoute,
    "project",
    "team",
  );
  app.openapi(createWithTeam, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const request = c.req.valid("json");
    const saved = await db.transaction(async (tx) => {
      const scope = await visibleProjectId(
        tx,
        auth.caller,
        "project" in request ? request.project : undefined,
      );
      if ("problem" in scope) return scope;
      const view = {
        type: request.type,
        viewType: request.viewType,
        projectId: scope.projectId,
        userId: request.type === "user" ? auth.user.id : null,
        preferences: request.preferences,
      };
      return (await holdView(tx, auth.caller, view))
        ? saveViewPreferences(tx, view)
        : { problem: "not-found" as const };
    });
    if ("problem" in saved) return problem(c, saved.problem);
    return c.json(saved, 201);
  });

  app.openapi(updateViewPreferencesRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const row = await namedViewPreferences(db, id);
    if (!row || !(await visibleTo(db, auth.caller, row))) {
      return problem(c, "not-found");
    }
    const change = z
      .object({ preferences: viewPreferencesOf[row.viewType] })
      .safeParse(c.req.valid("json"));
    if (!change.success) {
      const { errors } = validationProblem("json", change.error);
      return problem(c, "validation", { errors });
    }
    const updated = await db.transaction(async (tx) => {
      return (await holdView(tx, auth.caller, row))
        ? replacePreferences(tx, id, change.data.preferences)
        : undefined;
    });
    if (!updated) return problem(c, "not-found");
    return c.json(updated, 200);
  });

  app.openapi(deleteViewPreferencesRoute, async (c) => {
    const auth = visiting(authorizeHuman(c, "tasks:write"));
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const row = await namedViewPreferences(db, id);
    if (!row) return c.body(null, 204);
    if (row.type === "user" && row.userId === auth.user.id) {
      if (!(await deleteViewPreferences(db, auth.caller, row)))
        return problem(c, "not-found");
      return c.body(null, 204);
    }
    if (await visibleTo(db, auth.caller, row)) return problem(c, "forbidden");
    return problem(c, "not-found");
  });
}
