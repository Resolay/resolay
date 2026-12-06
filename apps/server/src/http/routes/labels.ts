import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Actor,
  createLabelGroupRoute,
  createLabelRoute,
  deleteLabelRoute,
  Label,
  LabelGroup,
  type LabelGroupId,
  type LabelId,
  listLabelGroupsRoute,
  listLabelsRoute,
  type ProjectId,
  TaskIdentifier,
  updateLabelGroupRoute,
  updateLabelRoute,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";
import { isWorkspaceAdmin } from "../../auth/scopes.ts";
import {
  isUniqueViolation,
  one,
  type Queryable,
  type Transaction,
} from "../../db/client.ts";
import { lockLabelNames } from "../../db/locks.ts";
import {
  type ProjectRefusal,
  projectFor,
  projectKeyIs,
} from "../../db/projects.ts";
import {
  label,
  labelGroup,
  project,
  task,
  taskLabel,
  uniqueConstraint,
} from "../../db/schema.ts";
import { replaceLabelOnTasks } from "../../db/tasks.ts";

const groupMate = alias(taskLabel, "group_mate");

import {
  type NewEvent,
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
  actor: Actor,
  projectId: ProjectId | null,
  need: "read" | "manage",
): Promise<ProjectRefusal | null> {
  if (projectId === null) {
    return need === "manage" && !isWorkspaceAdmin(actor)
      ? { problem: "forbidden" }
      : null;
  }
  const lookup = await projectFor(db, actor, eq(project.id, projectId), need);
  return "problem" in lookup ? lookup : null;
}

type SharedGroup = {
  problem: "labels-would-share-group";
  tasks: TaskIdentifier[];
};

async function moveLabelToGroup(
  tx: Transaction,
  moving: Label,
  groupId: LabelGroupId | null,
): Promise<
  { problem: "not-found" | "label-scope-mismatch" } | SharedGroup | null
> {
  if (groupId === null) return null;
  const [group] = await tx
    .select({ projectId: labelGroup.projectId })
    .from(labelGroup)
    .where(eq(labelGroup.id, groupId))
    .for("update");
  if (!group) return { problem: "not-found" };
  if (group.projectId !== moving.projectId) {
    return { problem: "label-scope-mismatch" };
  }
  return tasksCrowdingGroup(tx, [moving.id], groupId);
}

async function tasksCrowdingGroup(
  tx: Transaction,
  arriving: readonly LabelId[],
  groupId: LabelGroupId,
): Promise<SharedGroup | null> {
  const crowded = await tx
    .selectDistinct({ key: project.key, number: task.number })
    .from(taskLabel)
    .innerJoin(task, eq(task.id, taskLabel.taskId))
    .innerJoin(project, eq(project.id, task.projectId))
    .where(
      and(
        inArray(taskLabel.labelId, arriving),
        exists(
          tx
            .select({ found: sql`1` })
            .from(groupMate)
            .where(
              and(
                eq(groupMate.taskId, taskLabel.taskId),
                eq(groupMate.groupId, groupId),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(project.key), asc(task.number));
  return crowded.length === 0
    ? null
    : {
        problem: "labels-would-share-group",
        tasks: crowded.map(({ key, number }) =>
          TaskIdentifier.parse(`${key}-${number}`),
        ),
      };
}

type NameTaken = { problem: "name-taken" };

const projectLabelsHoldName = {
  problem: "name-taken",
  detail:
    "Project labels use this name. Sending `replaceProjectLabels: true` converts them into this workspace-wide label.",
} as const;

const named = { label, labelGroup } as const;

function namedInOtherScope(
  table: (typeof named)[keyof typeof named],
  name: string,
  projectId: ProjectId | null,
) {
  return and(
    eq(table.name, name),
    projectId === null ? isNotNull(table.projectId) : isNull(table.projectId),
  );
}

async function nameTakenInOtherScope(
  tx: Transaction,
  kind: keyof typeof named,
  name: string | undefined,
  projectId: ProjectId | null,
): Promise<NameTaken | null> {
  if (name === undefined) return null;
  const table = named[kind];
  const [taken] = await tx
    .select({ found: sql`1` })
    .from(table)
    .where(namedInOtherScope(table, name, projectId))
    .limit(1);
  return taken ? { problem: "name-taken" } : null;
}

async function deleteLabel(
  tx: Transaction,
  actor: Actor,
  doomed: Label,
  replacement: LabelId | null,
): Promise<{ relabeled: NewEvent[]; deleted: NewEvent }> {
  const relabeled = await replaceLabelOnTasks(
    tx,
    actor,
    doomed.id,
    replacement,
  );
  await tx.delete(label).where(eq(label.id, doomed.id));
  return {
    relabeled,
    deleted: newEvent(
      "label.deleted",
      actor,
      { type: "label", id: doomed.id },
      { object: doomed },
      doomed.projectId,
    ),
  };
}

async function scopeCondition(
  db: Queryable,
  actor: Actor,
  key: string | undefined,
  column: PgColumn,
) {
  if (key === undefined) return { where: isNull(column) };
  const lookup = await projectFor(db, actor, projectKeyIs(key), "read");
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
      auth.caller.actor,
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
    const { actor } = auth.caller;
    const request = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        ProjectRefusal | NameTaken | LabelGroup
      >(db, async (tx) => {
        await lockLabelNames(tx, "labelGroup");
        const refused = await refusalFor(
          tx,
          actor,
          request.projectId,
          "manage",
        );
        if (refused) return { result: refused, events: [] };
        const taken = await nameTakenInOtherScope(
          tx,
          "labelGroup",
          request.name,
          request.projectId,
        );
        if (taken) return { result: taken, events: [] };
        const created = toLabelGroup(
          one(await tx.insert(labelGroup).values(request).returning()),
        );
        return {
          result: created,
          events: [
            newEvent(
              "label_group.created",
              actor,
              { type: "label_group", id: created.id },
              { object: created },
              created.projectId,
            ),
          ],
        };
      });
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
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        ProjectRefusal | NameTaken | LabelGroup
      >(db, async (tx) => {
        await lockLabelNames(tx, "labelGroup");
        const [row] = await tx
          .select()
          .from(labelGroup)
          .where(eq(labelGroup.id, id))
          .for("no key update");
        if (!row) return { result: { problem: "not-found" }, events: [] };
        const refused = await refusalFor(tx, actor, row.projectId, "manage");
        if (refused) return { result: refused, events: [] };
        const taken = await nameTakenInOtherScope(
          tx,
          "labelGroup",
          change.name,
          row.projectId,
        );
        if (taken) return { result: taken, events: [] };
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
                    actor,
                    { type: "label_group", id },
                    { object: after, previous },
                    after.projectId,
                  ),
                ],
        };
      });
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
      auth.caller.actor,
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
    const { actor } = auth.caller;
    const { replaceProjectLabels, ...request } = c.req.valid("json");
    const converting = replaceProjectLabels && request.projectId === null;
    try {
      const { result } = await transactWithEvents<
        | ProjectRefusal
        | NameTaken
        | typeof projectLabelsHoldName
        | { problem: "label-scope-mismatch" }
        | SharedGroup
        | Label
      >(db, async (tx) => {
        await lockLabelNames(tx, "label");
        const refused = await refusalFor(
          tx,
          actor,
          request.projectId,
          "manage",
        );
        if (refused) return { result: refused, events: [] };
        const namesakes = (
          await tx
            .select()
            .from(label)
            .where(namedInOtherScope(label, request.name, request.projectId))
            .orderBy(asc(label.id))
            .for("update")
        ).map(toLabel);
        if (namesakes.length > 0 && !converting) {
          return {
            result:
              request.projectId === null
                ? projectLabelsHoldName
                : { problem: "name-taken" },
            events: [],
          };
        }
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
          if (namesakes.length > 0) {
            const crowded = await tasksCrowdingGroup(
              tx,
              namesakes.map(({ id }) => id),
              request.groupId,
            );
            if (crowded) return { result: crowded, events: [] };
          }
        }
        const created = toLabel(
          one(await tx.insert(label).values(request).returning()),
        );
        const replaced = [];
        for (const namesake of namesakes) {
          replaced.push(await deleteLabel(tx, actor, namesake, created.id));
        }
        return {
          result: created,
          events: [
            newEvent(
              "label.created",
              actor,
              { type: "label", id: created.id },
              { object: created },
              created.projectId,
            ),
            ...replaced.flatMap(({ relabeled }) => relabeled),
            ...replaced.map(({ deleted }) => deleted),
          ],
        };
      });
      if (!("problem" in result)) return c.json(result, 201);
      const { problem: slug, ...extra } = result;
      return problem(c, slug, extra);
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
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const change = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        | ProjectRefusal
        | NameTaken
        | { problem: "label-scope-mismatch" }
        | SharedGroup
        | Label
      >(db, async (tx) => {
        if (change.name !== undefined) await lockLabelNames(tx, "label");
        const [row] = await tx
          .select()
          .from(label)
          .where(eq(label.id, id))
          .for(change.groupId === undefined ? "no key update" : "update");
        if (!row) return { result: { problem: "not-found" }, events: [] };
        const refused = await refusalFor(tx, actor, row.projectId, "manage");
        if (refused) return { result: refused, events: [] };
        const taken = await nameTakenInOtherScope(
          tx,
          "label",
          change.name,
          row.projectId,
        );
        if (taken) return { result: taken, events: [] };
        if (change.groupId !== undefined && change.groupId !== row.groupId) {
          const moved = await moveLabelToGroup(
            tx,
            toLabel(row),
            change.groupId,
          );
          if (moved) return { result: moved, events: [] };
        }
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
        if (change.groupId !== undefined) {
          await tx
            .update(taskLabel)
            .set({ groupId: after.groupId })
            .where(eq(taskLabel.labelId, id));
        }
        const previous = previousValues(before, after);
        return {
          result: after,
          events:
            Object.keys(previous).length === 0
              ? []
              : [
                  newEvent(
                    "label.updated",
                    actor,
                    { type: "label", id },
                    { object: after, previous },
                    after.projectId,
                  ),
                ],
        };
      });
      if (!("problem" in result)) return c.json(result, 200);
      if (result.problem === "labels-would-share-group") {
        return problem(c, result.problem, { tasks: result.tasks });
      }
      return problem(c, result.problem);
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
    const { actor } = auth.caller;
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
        const refused = await refusalFor(tx, actor, row.projectId, "manage");
        if (refused) return { result: refused, events: [] };
        const { relabeled, deleted } = await deleteLabel(
          tx,
          actor,
          toLabel(row),
          null,
        );
        return { result: null, events: [...relabeled, deleted] };
      },
    );
    if (result) return problem(c, result.problem);
    return c.body(null, 204);
  });
}
