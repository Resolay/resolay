import { isDeepStrictEqual } from "node:util";
import type { OpenAPIHono } from "@hono/zod-openapi";
import * as routes from "@resolay/schema";
import { eq, inArray, type SQL } from "drizzle-orm";
import type { Context } from "hono";
import {
  isUniqueViolation,
  one,
  readSnapshot,
  type Transaction,
} from "../../db/client.ts";
import { holdManagedTeam } from "../../db/held-teams.ts";
import { holdCallerRole } from "../../db/locks.ts";
import { callerInSnapshot } from "../../db/outcomes.ts";
import { projectFor, projectKeyIs } from "../../db/projects.ts";
import { project, template, uniqueConstraint } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize, authorizeVisit } from "../caller.ts";
import { expectedVersion } from "../idempotency.ts";
import { problem } from "../problem.ts";

type Template = routes.TaskTemplate;
const etag = ({ version }: Template) => ({ ETag: `"${version}"` });
const inTeam = (id: routes.ProjectId) => eq(template.teamId, id);

export function registerTemplateRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
) {
  app.openapi(routes.listTemplatesRoute, async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const key = projectKeyIs(c.req.valid("query").team);
    return db.transaction(async (tx) => {
      const caller = await callerInSnapshot(tx, auth.caller);
      const team = caller && (await projectFor(tx, caller, key, "read"));
      if (!team || "problem" in team) return problem(c, "not-found");
      const data = await tx
        .select()
        .from(template)
        .where(inTeam(team.found.row.id));
      data.sort(
        (a, b) =>
          a.name.localeCompare(b.name, "en", { sensitivity: "accent" }) ||
          a.id.localeCompare(b.id),
      );
      return c.json({ data, nextCursor: null }, 200);
    }, readSnapshot);
  });

  function nameConflict(c: Context<AppEnv>) {
    return (error: unknown) => {
      if (isUniqueViolation(error, uniqueConstraint.templateName))
        return problem(c, "name-taken");
      throw error;
    };
  }

  async function write<T>(
    c: Context<AppEnv>,
    team: SQL,
    run: (tx: Transaction) => Promise<T>,
  ) {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    return db.transaction(async (tx) => {
      const caller = await holdCallerRole(tx, auth.caller);
      const held = await holdManagedTeam(tx, caller, team, "no key update");
      return "problem" in held ? problem(c, held.problem) : run(tx);
    });
  }

  app.openapi(routes.createTemplateRoute, async (c) => {
    const body = c.req.valid("json");
    const team = eq(project.id, body.teamId);
    return write(c, team, async (tx) => {
      if ((await tx.$count(template, inTeam(body.teamId))) >= 50) {
        const detail = "A team can have up to 50 templates.";
        return problem(c, "validation", {
          errors: [{ in: "body" as const, pointer: "/teamId", detail }],
        });
      }
      const row = one(await tx.insert(template).values(body).returning());
      return c.json(row, 201, etag(row));
    }).catch(nameConflict(c));
  });

  function change(
    c: Context<AppEnv>,
    id: Template["id"],
    patch?: routes.UpdateTemplate,
  ) {
    const at = eq(template.id, id);
    const team = inArray(
      project.id,
      db.select({ id: template.teamId }).from(template).where(at),
    );
    return write(c, team, async (tx) => {
      const [row] = await tx.select().from(template).where(at);
      if (!row) return problem(c, "not-found");
      const version = expectedVersion(c.req.header("if-match"));
      if (version !== null && version !== row.version)
        return problem(c, "precondition-failed", {
          title: "The template has changed.",
          version: row.version,
        });
      if (!patch) {
        await tx.delete(template).where(at);
        return row;
      }
      if (isDeepStrictEqual(row, { ...row, ...patch })) return row;
      return one(
        await tx
          .update(template)
          .set({ ...patch, version: row.version + 1 })
          .where(at)
          .returning(),
      );
    });
  }
  app.openapi(routes.updateTemplateRoute, async (c) => {
    const row = await change(
      c,
      c.req.valid("param").id,
      c.req.valid("json"),
    ).catch(nameConflict(c));
    return row instanceof Response ? row : c.json(row, 200, etag(row));
  });
  app.openapi(routes.deleteTemplateRoute, async (c) => {
    const row = await change(c, c.req.valid("param").id);
    return row instanceof Response ? row : c.body(null, 204);
  });
}
