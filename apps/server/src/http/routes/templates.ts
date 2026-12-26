import { isDeepStrictEqual } from "node:util";
import type { OpenAPIHono } from "@hono/zod-openapi";
import * as routes from "@resolay/schema";
import { asc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { one, readSnapshot } from "../../db/client.ts";
import { holdManagedTeam } from "../../db/held-teams.ts";
import { holdCallerRole } from "../../db/locks.ts";
import { callerInSnapshot } from "../../db/outcomes.ts";
import { projectFor, projectKeyIs } from "../../db/projects.ts";
import { project, template } from "../../db/schema.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorizeVisit, authorizeWrite } from "../caller.ts";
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
        .where(inTeam(team.found.row.id))
        .orderBy(asc(template.name));
      return c.json({ data, nextCursor: null }, 200);
    }, readSnapshot);
  });

  async function write(
    c: Context<AppEnv>,
    input: Omit<Template, "id" | "version"> | Pick<Template, "id">,
    patch?: routes.UpdateTemplate,
  ) {
    const auth = authorizeWrite(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    return db.transaction(async (tx) => {
      const caller = await holdCallerRole(tx, auth.caller);
      const team =
        "teamId" in input
          ? eq(project.id, input.teamId)
          : inArray(
              project.id,
              tx
                .select({ id: template.teamId })
                .from(template)
                .where(eq(template.id, input.id)),
            );
      const held = await holdManagedTeam(tx, caller, team, "no key update");
      if ("problem" in held) return problem(c, held.problem);
      const scope = inTeam(held.found.row.id);
      const rows = await tx
        .select({ id: template.id, name: template.name })
        .from(template)
        .where(scope);
      if ("teamId" in input) {
        if (rows.length >= 50) {
          const detail = "A team can have up to 50 templates.";
          return problem(c, "validation", {
            errors: [{ in: "body" as const, pointer: "/teamId", detail }],
          });
        }
        if (rows.some((row) => row.name === input.name))
          return problem(c, "name-taken");
        return one(await tx.insert(template).values(input).returning());
      }
      const at = eq(template.id, input.id);
      const [row] = await tx.select().from(template).where(at);
      if (!row) return problem(c, "not-found");
      const version = expectedVersion(c.req.header("if-match"));
      if (version !== null && version !== row.version)
        return problem(c, "precondition-failed", {
          title: "The template has changed.",
          version: row.version,
        });
      if (!patch) return one(await tx.delete(template).where(at).returning());
      if (rows.some((r) => r.name === patch.name && r.id !== row.id))
        return problem(c, "name-taken");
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

  app.openapi(routes.createTemplateRoute, async (c) => {
    const row = await write(c, c.req.valid("json"));
    return row instanceof Response ? row : c.json(row, 201, etag(row));
  });
  app.openapi(routes.updateTemplateRoute, async (c) => {
    const row = await write(c, c.req.valid("param"), c.req.valid("json"));
    return row instanceof Response ? row : c.json(row, 200, etag(row));
  });
  app.openapi(routes.deleteTemplateRoute, async (c) => {
    const row = await write(c, c.req.valid("param"));
    return row instanceof Response ? row : c.body(null, 204);
  });
}
