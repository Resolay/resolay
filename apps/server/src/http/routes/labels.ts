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
  withTeamId,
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
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";
import { actsAsWorkspaceAdmin, type Reader } from "../../auth/scopes.ts";
import {
  isUniqueViolation,
  one,
  type Queryable,
  type Transaction,
} from "../../db/client.ts";
import { holdManagedTeam, holdStoredMembership } from "../../db/held-teams.ts";
import { holdCallerRole, lockLabelNames, lockTeams } from "../../db/locks.ts";
import {
  type ProjectRefusal,
  projectFor,
  projectKeyIs,
  readsTeam,
  visitsPublicTeams,
} from "../../db/projects.ts";
import {
  label,
  labelGroup,
  project,
  task,
  taskLabel,
  uniqueConstraint,
} from "../../db/schema.ts";
import { readableBy, replaceLabelOnTasks } from "../../db/tasks.ts";
import { replaceLabelInViews } from "../../db/views.ts";
import { withTeamBody, withTeamQuery } from "../team-input.ts";

const groupMate = alias(taskLabel, "group_mate");

import {
  type NewEvent,
  newEvent,
  previousValues,
  transactWithEvents,
} from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeVisit,
  type Caller,
} from "../caller.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";

type LabelGroupRow = typeof labelGroup.$inferSelect;
type LabelRow = typeof label.$inferSelect;
type NameTaken = { problem: "name-taken"; detail?: string };
type ScopeRefusal = ProjectRefusal | NameTaken;

function toLabelGroup(row: LabelGroupRow): LabelGroup {
  return withTeamId(LabelGroup.parse(row));
}

function toLabel(row: LabelRow): Label {
  return withTeamId(Label.parse(row));
}

async function refusalFor(
  tx: Transaction,
  caller: Caller,
  projectId: ProjectId | null,
  converting?: string,
): Promise<ScopeRefusal | null> {
  if (projectId) {
    const lookup = await holdManagedTeam(
      tx,
      caller,
      eq(project.id, projectId),
      "key share",
    );
    return "problem" in lookup ? lookup : null;
  }
  if (!actsAsWorkspaceAdmin(caller)) return { problem: "forbidden" };
  if (!converting) return null;
  const rows = await tx
    .select({ id: label.projectId })
    .from(label)
    .where(namedInOtherScope(label, converting, null));
  const ids = new Set(rows.flatMap(({ id }) => id ?? []));
  const teams = await lockTeams(tx, inArray(project.id, [...ids]));
  if (teams.size !== ids.size)
    return {
      problem: "name-taken",
      detail:
        "A team that is hidden from you has a label with this name. Rename this label first.",
    };
  const held = await holdStoredMembership(tx, [...ids], caller.actor.id);
  for (const id of ids) {
    const lookup = await projectFor(
      tx,
      caller,
      eq(project.id, id),
      "manage",
      held,
    );
    if ("problem" in lookup) return { problem: "forbidden" };
  }
  return null;
}

async function checkScope(
  tx: Transaction,
  caller: Caller,
  table: typeof label | typeof labelGroup,
  at: SQL,
  converting?: string,
): Promise<ScopeRefusal | { projectId: ProjectId | null }> {
  const [row] = await tx
    .select({ projectId: table.projectId })
    .from(table)
    .where(at);
  if (!row) return { problem: "not-found" };
  return (await refusalFor(tx, caller, row.projectId, converting)) ?? row;
}

async function groupRefusal(
  tx: Transaction,
  caller: Caller,
  id: LabelGroupId,
  projectId: ProjectId | null,
  lock: "key share" | "update",
): Promise<{ problem: "not-found" | "label-scope-mismatch" } | null> {
  const find = (where: SQL | undefined) =>
    tx
      .select({ id: labelGroup.id })
      .from(labelGroup)
      .where(and(eq(labelGroup.id, id), where));
  const ownScope = sql`${labelGroup.projectId} IS NOT DISTINCT FROM ${projectId}`;
  if ((await find(ownScope).for(lock)).length > 0) return null;
  const visits = await visitsPublicTeams(tx, caller);
  const read = readsTeam({ ...caller, visits }, labelGroup.projectId);
  const [seen] = await find(or(isNull(labelGroup.projectId), read));
  return { problem: seen ? "label-scope-mismatch" : "not-found" };
}

type SharedGroup = {
  problem: "labels-would-share-group";
  tasks: TaskIdentifier[];
  hiddenTaskCount: number;
};

async function tasksCrowdingGroup(
  tx: Transaction,
  caller: Caller,
  arriving: readonly LabelId[],
  groupId: LabelGroupId,
): Promise<SharedGroup | null> {
  const crowded = await tx
    .selectDistinct({
      key: project.key,
      number: task.number,
      readable: readableBy(caller),
    })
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
                notInArray(groupMate.labelId, [...arriving]),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(project.key), asc(task.number));
  if (crowded.length === 0) return null;
  const readable = crowded.filter((row) => row.readable);
  return {
    problem: "labels-would-share-group",
    tasks: readable.map(({ key, number }) =>
      TaskIdentifier.parse(`${key}-${number}`),
    ),
    hiddenTaskCount: crowded.length - readable.length,
  };
}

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

async function groupNameTaken(
  tx: Transaction,
  name: string | undefined,
  projectId: ProjectId | null,
): Promise<NameTaken | null> {
  if (name === undefined) return null;
  const [taken] = await tx
    .select({ found: sql`1` })
    .from(labelGroup)
    .where(namedInOtherScope(labelGroup, name, projectId))
    .limit(1);
  return taken ? { problem: "name-taken" } : null;
}

async function namesakesOf(
  tx: Transaction,
  name: string,
  projectId: ProjectId | null,
): Promise<Label[]> {
  const rows = await tx
    .select()
    .from(label)
    .where(namedInOtherScope(label, name, projectId))
    .orderBy(asc(label.id))
    .for("update");
  return rows.map(toLabel);
}

function namesakesRefusal(
  projectId: ProjectId | null,
): NameTaken | typeof projectLabelsHoldName {
  return projectId === null ? projectLabelsHoldName : { problem: "name-taken" };
}

async function deleteLabels(
  tx: Transaction,
  actor: Actor,
  doomed: readonly Label[],
  replacement: LabelId | null,
): Promise<NewEvent[]> {
  const ids = doomed.map(({ id }) => id);
  const relabeled = await replaceLabelOnTasks(tx, actor, ids, replacement);
  if (replacement) await replaceLabelInViews(tx, ids, replacement);
  await tx.delete(label).where(inArray(label.id, ids));
  return [
    ...relabeled,
    ...doomed.map((deleted) =>
      newEvent(
        "label.deleted",
        actor,
        { type: "label", id: deleted.id },
        { object: deleted },
        deleted.projectId,
      ),
    ),
  ];
}

async function scopeCondition(
  db: Queryable,
  reader: Reader,
  key: string | undefined,
  column: PgColumn,
) {
  if (key === undefined) return { where: isNull(column) };
  const lookup = await projectFor(db, reader, projectKeyIs(key), "read");
  if ("problem" in lookup) return lookup;
  return { where: or(isNull(column), eq(column, lookup.found.row.id)) };
}

export function registerLabelRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  app.openapi(withTeamQuery(listLabelGroupsRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, project: key } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const scope = await scopeCondition(
      db,
      auth.caller,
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

  const createGroupWithTeam = withTeamBody(
    createLabelGroupRoute,
    "projectId",
    "teamId",
  );
  app.openapi(createGroupWithTeam, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const request = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        ProjectRefusal | NameTaken | LabelGroup
      >(db, async (tx) => {
        const caller = await holdCallerRole(tx, auth.caller);
        await lockLabelNames(tx, "labelGroup");
        const refused = await refusalFor(tx, caller, request.projectId);
        if (refused) return { result: refused, events: [] };
        const taken = await groupNameTaken(tx, request.name, request.projectId);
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
        const caller = await holdCallerRole(tx, auth.caller);
        await lockLabelNames(tx, "labelGroup");
        const scope = await checkScope(
          tx,
          caller,
          labelGroup,
          eq(labelGroup.id, id),
        );
        if ("problem" in scope) return { result: scope, events: [] };
        const [row] = await tx
          .select()
          .from(labelGroup)
          .where(eq(labelGroup.id, id))
          .for("no key update");
        if (!row) return { result: { problem: "not-found" }, events: [] };
        const taken = await groupNameTaken(tx, change.name, row.projectId);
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

  app.openapi(withTeamQuery(listLabelsRoute), async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, project: key } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const scope = await scopeCondition(db, auth.caller, key, label.projectId);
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

  const createLabelWithTeam = withTeamBody(
    createLabelRoute,
    "projectId",
    "teamId",
  );
  app.openapi(createLabelWithTeam, async (c) => {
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
        const caller = await holdCallerRole(tx, auth.caller);
        await lockLabelNames(tx, "label");
        const refused = await refusalFor(
          tx,
          caller,
          request.projectId,
          converting ? request.name : undefined,
        );
        if (refused) return { result: refused, events: [] };
        const namesakes = await namesakesOf(
          tx,
          request.name,
          request.projectId,
        );
        if (namesakes.length > 0 && !converting) {
          return { result: namesakesRefusal(request.projectId), events: [] };
        }
        if (request.groupId !== null) {
          const refusal = await groupRefusal(
            tx,
            caller,
            request.groupId,
            request.projectId,
            "key share",
          );
          if (refusal) return { result: refusal, events: [] };
          if (namesakes.length > 0) {
            const crowded = await tasksCrowdingGroup(
              tx,
              auth.caller,
              namesakes.map(({ id }) => id),
              request.groupId,
            );
            if (crowded) return { result: crowded, events: [] };
          }
        }
        const created = toLabel(
          one(await tx.insert(label).values(request).returning()),
        );
        const replaced =
          namesakes.length === 0
            ? []
            : await deleteLabels(tx, actor, namesakes, created.id);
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
            ...replaced,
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
    const { replaceProjectLabels, ...change } = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<
        | ProjectRefusal
        | NameTaken
        | typeof projectLabelsHoldName
        | { problem: "label-scope-mismatch" }
        | SharedGroup
        | Label
      >(db, async (tx) => {
        const caller = await holdCallerRole(tx, auth.caller);
        if (change.name !== undefined) await lockLabelNames(tx, "label");
        const scope = await checkScope(
          tx,
          caller,
          label,
          eq(label.id, id),
          replaceProjectLabels ? change.name : undefined,
        );
        if ("problem" in scope) return { result: scope, events: [] };
        const matching =
          change.name === undefined
            ? undefined
            : namedInOtherScope(label, change.name, scope.projectId);
        const rows = await tx
          .select()
          .from(label)
          .where(or(eq(label.id, id), matching))
          .orderBy(asc(label.id))
          .for(
            change.groupId === undefined && !replaceProjectLabels
              ? "no key update"
              : "update",
          );
        const row = rows.find((entry) => entry.id === id);
        if (!row) return { result: { problem: "not-found" }, events: [] };
        const before = toLabel(row);
        const namesakes = rows.filter((entry) => entry !== row).map(toLabel);
        if (
          namesakes.length > 0 &&
          !(replaceProjectLabels && before.projectId === null)
        ) {
          return { result: namesakesRefusal(before.projectId), events: [] };
        }
        const regrouped =
          change.groupId !== undefined && change.groupId !== before.groupId;
        const groupId = regrouped ? change.groupId : before.groupId;
        if (regrouped && groupId) {
          const refusal = await groupRefusal(
            tx,
            caller,
            groupId,
            before.projectId,
            "update",
          );
          if (refusal) return { result: refusal, events: [] };
        }
        if (groupId && (regrouped || namesakes.length > 0)) {
          const crowded = await tasksCrowdingGroup(
            tx,
            auth.caller,
            [id, ...namesakes.map((namesake) => namesake.id)],
            groupId,
          );
          if (crowded) return { result: crowded, events: [] };
        }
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
        const replaced =
          namesakes.length === 0
            ? []
            : await deleteLabels(tx, actor, namesakes, id);
        const previous = previousValues(before, after);
        return {
          result: after,
          events: [
            ...(Object.keys(previous).length === 0
              ? []
              : [
                  newEvent(
                    "label.updated",
                    actor,
                    { type: "label", id },
                    { object: after, previous },
                    after.projectId,
                  ),
                ]),
            ...replaced,
          ],
        };
      });
      if (!("problem" in result)) return c.json(result, 200);
      const { problem: slug, ...extra } = result;
      return problem(c, slug, extra);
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
    const { result } = await transactWithEvents<ScopeRefusal | null>(
      db,
      async (tx) => {
        const caller = await holdCallerRole(tx, auth.caller);
        const scope = await checkScope(tx, caller, label, eq(label.id, id));
        if ("problem" in scope) return { result: scope, events: [] };
        const [row] = await tx
          .select()
          .from(label)
          .where(eq(label.id, id))
          .for("update");
        if (!row) return { result: { problem: "not-found" }, events: [] };
        return {
          result: null,
          events: await deleteLabels(tx, actor, [toLabel(row)], null),
        };
      },
    );
    if (result) return problem(c, result.problem);
    return c.body(null, 204);
  });
}
