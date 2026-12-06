import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createLabelGroupRoute,
  createLabelRoute,
  deleteLabelRoute,
  Label,
  LabelGroup,
  listLabelGroupsRoute,
  listLabelsRoute,
  type ProjectId,
  type User,
  updateLabelGroupRoute,
  updateLabelRoute,
} from "@resolay/schema";
import { and, asc, eq, gt, isNull, or } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { isUniqueViolation, one, type Queryable } from "../../db/client.ts";
import { type ProjectRefusal, projectFor } from "../../db/projects.ts";
import {
  label,
  labelGroup,
  project,
  uniqueConstraint,
} from "../../db/schema.ts";
import {
  newEvent,
  previousValues,
  transactWithEvents,
} from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import { type AppEnv, authorize } from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

type LabelGroupRow = typeof labelGroup.$inferSelect;
type LabelRow = typeof label.$inferSelect;

function toLabelGroup(row: LabelGroupRow): LabelGroup {
  return LabelGroup.parse(row);
}

function toLabel(row: LabelRow): Label {
  return Label.parse(row);
}

async function refusalFor(
  db: Queryable,
  user: User,
  projectId: ProjectId | null,
  need: "read" | "manage",
): Promise<ProjectRefusal | null> {
  if (projectId === null) {
    return need === "manage" && user.role !== "admin"
      ? { problem: "forbidden" }
      : null;
  }
  const lookup = await projectFor(db, user, eq(project.id, projectId), need);
  return "problem" in lookup ? lookup : null;
}

async function scopeCondition(
  db: Queryable,
  user: User,
  key: string | undefined,
  column: PgColumn,
) {
  if (key === undefined) return { where: isNull(column) };
  const lookup = await projectFor(db, user, eq(project.key, key), "read");
  if ("problem" in lookup) return lookup;
  return { where: or(isNull(column), eq(column, lookup.found.row.id)) };
}

export function registerLabelRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(listLabelGroupsRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, project: key } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const scope = await scopeCondition(
      db,
      auth.caller.user,
      key,
      labelGroup.projectId,
    );
    if ("problem" in scope) return problem(c, scope.problem);
    const rows = await db
      .select()
      .from(labelGroup)
      .where(
        and(
          scope.where,
          start.after ? gt(labelGroup.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(labelGroup.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toLabelGroup), 200);
  });

  app.openapi(createLabelGroupRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth.caller;
    const request = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<ProjectRefusal | LabelGroup>(
        db,
        async (tx) => {
          const refused = await refusalFor(
            tx,
            user,
            request.projectId,
            "manage",
          );
          if (refused) return { result: refused, events: [] };
          const created = toLabelGroup(
            one(await tx.insert(labelGroup).values(request).returning()),
          );
          return {
            result: created,
            events: [
              newEvent(
                "label_group.created",
                user,
                { type: "label_group", id: created.id },
                { object: created },
                created.projectId,
              ),
            ],
          };
        },
      );
      if ("problem" in result) return problem(c, result.problem);
      return c.json(result, 201);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.labelGroupName)) {
        return problem(c, "name-taken");
      }
      throw error;
    }
  });

  app.openapi(updateLabelGroupRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth.caller;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<ProjectRefusal | LabelGroup>(
        db,
        async (tx) => {
          const [row] = await tx
            .select()
            .from(labelGroup)
            .where(eq(labelGroup.id, id))
            .for("no key update");
          if (!row) return { result: { problem: "not-found" }, events: [] };
          const refused = await refusalFor(tx, user, row.projectId, "manage");
          if (refused) return { result: refused, events: [] };
          const before = toLabelGroup(row);
          const after = toLabelGroup(
            one(
              await tx
                .update(labelGroup)
                .set(change)
                .where(eq(labelGroup.id, id))
                .returning(),
            ),
          );
          const previous = previousValues(before, after);
          return {
            result: after,
            events:
              Object.keys(previous).length === 0
                ? []
                : [
                    newEvent(
                      "label_group.updated",
                      user,
                      { type: "label_group", id },
                      { object: after, previous },
                      after.projectId,
                    ),
                  ],
          };
        },
      );
      if ("problem" in result) return problem(c, result.problem);
      return c.json(result, 200);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.labelGroupName)) {
        return problem(c, "name-taken");
      }
      throw error;
    }
  });

  app.openapi(listLabelsRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, project: key } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const scope = await scopeCondition(
      db,
      auth.caller.user,
      key,
      label.projectId,
    );
    if ("problem" in scope) return problem(c, scope.problem);
    const rows = await db
      .select()
      .from(label)
      .where(
        and(scope.where, start.after ? gt(label.id, start.after) : undefined),
      )
      .orderBy(asc(label.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toLabel), 200);
  });

  app.openapi(createLabelRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth.caller;
    const request = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        ProjectRefusal | { problem: "label-scope-mismatch" } | Label
      >(db, async (tx) => {
        const refused = await refusalFor(tx, user, request.projectId, "manage");
        if (refused) return { result: refused, events: [] };
        if (request.groupId !== null) {
          const [group] = await tx
            .select({ projectId: labelGroup.projectId })
            .from(labelGroup)
            .where(eq(labelGroup.id, request.groupId))
            .for("key share");
          if (!group) return { result: { problem: "not-found" }, events: [] };
          if (group.projectId !== request.projectId) {
            return { result: { problem: "label-scope-mismatch" }, events: [] };
          }
        }
        const created = toLabel(
          one(await tx.insert(label).values(request).returning()),
        );
        return {
          result: created,
          events: [
            newEvent(
              "label.created",
              user,
              { type: "label", id: created.id },
              { object: created },
              created.projectId,
            ),
          ],
        };
      });
      if ("problem" in result) return problem(c, result.problem);
      return c.json(result, 201);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.labelName)) {
        return problem(c, "name-taken");
      }
      throw error;
    }
  });

  app.openapi(updateLabelRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth.caller;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<ProjectRefusal | Label>(
        db,
        async (tx) => {
          const [row] = await tx
            .select()
            .from(label)
            .where(eq(label.id, id))
            .for("no key update");
          if (!row) return { result: { problem: "not-found" }, events: [] };
          const refused = await refusalFor(tx, user, row.projectId, "manage");
          if (refused) return { result: refused, events: [] };
          const before = toLabel(row);
          const after =
            Object.keys(change).length === 0
              ? before
              : toLabel(
                  one(
                    await tx
                      .update(label)
                      .set(change)
                      .where(eq(label.id, id))
                      .returning(),
                  ),
                );
          const previous = previousValues(before, after);
          return {
            result: after,
            events:
              Object.keys(previous).length === 0
                ? []
                : [
                    newEvent(
                      "label.updated",
                      user,
                      { type: "label", id },
                      { object: after, previous },
                      after.projectId,
                    ),
                  ],
          };
        },
      );
      if ("problem" in result) return problem(c, result.problem);
      return c.json(result, 200);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.labelName)) {
        return problem(c, "name-taken");
      }
      throw error;
    }
  });

  app.openapi(deleteLabelRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth.caller;
    const { id } = c.req.valid("param");
    const { result } = await transactWithEvents<ProjectRefusal | null>(
      db,
      async (tx) => {
        const [row] = await tx
          .select()
          .from(label)
          .where(eq(label.id, id))
          .for("update");
        if (!row) return { result: { problem: "not-found" }, events: [] };
        const refused = await refusalFor(tx, user, row.projectId, "manage");
        if (refused) return { result: refused, events: [] };
        await tx.delete(label).where(eq(label.id, id));
        const deleted = toLabel(row);
        return {
          result: null,
          events: [
            newEvent(
              "label.deleted",
              user,
              { type: "label", id },
              { object: deleted },
              deleted.projectId,
            ),
          ],
        };
      },
    );
    if (result) return problem(c, result.problem);
    return c.body(null, 204);
  });
}
