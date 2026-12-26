import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createStatusRoute,
  createTeamStatusRoute,
  deleteStatusRoute,
  listStatusesRoute,
  listTeamStatusesRoute,
  type Status,
  type StatusType,
  updateStatusRoute,
} from "@resolay/schema";
import { eq } from "drizzle-orm";
import { isUniqueViolation, one, type Transaction } from "../../db/client.ts";
import { holdManagedTeam } from "../../db/held-teams.ts";
import { holdCallerRole, lockTaskGraph } from "../../db/locks.ts";
import {
  type ProjectRefusal,
  projectFor,
  projectKeyIs,
  type StatusRow,
  statusesOf,
  toStatus,
} from "../../db/projects.ts";
import { project, status, uniqueConstraint } from "../../db/schema.ts";
import { moveTasksOfStatus } from "../../db/tasks.ts";
import {
  type EventActor,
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
import { problem } from "../problem.ts";
import { registerTeamRoute } from "../team-routes.ts";

const typesThatMayRunOut: ReadonlySet<StatusType> = new Set(["triage"]);

function placeAmong<Row>(
  others: readonly Row[],
  index: number,
): { at: number; positions: { row: Row; position: number }[] } {
  const at = Math.min(Math.max(index, 0), others.length);
  return {
    at,
    positions: others.map((row, i) => ({
      row,
      position: i < at ? i : i + 1,
    })),
  };
}

function statusEvent(
  type: "status.created" | "status.deleted",
  by: EventActor,
  row: StatusRow,
): NewEvent {
  const object = toStatus(row);
  return newEvent(
    type,
    by,
    { type: "status", id: object.id },
    { object },
    object.projectId,
  );
}

function statusUpdated(
  by: EventActor,
  before: StatusRow,
  after: StatusRow,
): NewEvent[] {
  const object = toStatus(after);
  const previous = previousValues(toStatus(before), object);
  if (Object.keys(previous).length === 0) return [];
  return [
    newEvent(
      "status.updated",
      by,
      { type: "status", id: object.id },
      { object, previous },
      object.projectId,
    ),
  ];
}

async function moveOthers(
  tx: Transaction,
  by: EventActor,
  positions: readonly { row: StatusRow; position: number }[],
): Promise<NewEvent[]> {
  const events: NewEvent[] = [];
  for (const { row, position } of positions) {
    if (row.position === position) continue;
    const moved = one(
      await tx
        .update(status)
        .set({ position })
        .where(eq(status.id, row.id))
        .returning(),
    );
    events.push(...statusUpdated(by, row, moved));
  }
  return events;
}

async function lockedStatuses(
  tx: Transaction,
  caller: Caller,
  id: string,
): Promise<ProjectRefusal | { target: StatusRow; all: StatusRow[] }> {
  const [found] = await tx
    .select({ projectId: status.projectId })
    .from(status)
    .where(eq(status.id, id));
  if (!found) return { problem: "not-found" };
  const lookup = await holdManagedTeam(
    tx,
    caller,
    eq(project.id, found.projectId),
    "no key update",
  );
  if ("problem" in lookup) return lookup;
  const all = await statusesOf(tx, found.projectId);
  const target = all.find((row) => row.id === id);
  if (!target) return { problem: "not-found" };
  return { target, all };
}

export function registerStatusRoutes(
  app: OpenAPIHono<AppEnv>,
  { db }: AppDependencies,
): void {
  registerTeamRoute(
    app,
    [listStatusesRoute, listTeamStatusesRoute],
    async (c) => {
      const auth = await authorizeVisit(c, db);
      if ("denied" in auth) return auth.denied;
      const { key } = c.req.valid("param");
      const lookup = await projectFor(
        db,
        auth.caller,
        projectKeyIs(key),
        "read",
      );
      if ("problem" in lookup) return problem(c, lookup.problem);
      const rows = await statusesOf(db, lookup.found.row.id);
      return c.json({ data: rows.map(toStatus) }, 200);
    },
  );

  registerTeamRoute(
    app,
    [createStatusRoute, createTeamStatusRoute],
    async (c) => {
      const auth = authorize(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { actor } = auth.caller;
      const { key } = c.req.valid("param");
      const { position, ...fields } = c.req.valid("json");
      try {
        const { result } = await transactWithEvents<ProjectRefusal | Status>(
          db,
          async (tx) => {
            await holdCallerRole(tx, auth.caller);
            const lookup = await holdManagedTeam(
              tx,
              auth.caller,
              projectKeyIs(key),
              "no key update",
            );
            if ("problem" in lookup) return { result: lookup, events: [] };
            const projectId = lookup.found.row.id;
            const others = await statusesOf(tx, projectId);
            const placed = placeAmong(others, position ?? others.length);
            const shifted = await moveOthers(tx, actor, placed.positions);
            const created = one(
              await tx
                .insert(status)
                .values({ ...fields, projectId, position: placed.at })
                .returning(),
            );
            return {
              result: toStatus(created),
              events: [
                statusEvent("status.created", actor, created),
                ...shifted,
              ],
            };
          },
        );
        if ("problem" in result) return problem(c, result.problem);
        return c.json(result, 201);
      } catch (error) {
        if (isUniqueViolation(error, uniqueConstraint.statusName)) {
          return problem(c, "name-taken");
        }
        throw error;
      }
    },
  );

  app.openapi(updateStatusRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const { position, ...fields } = c.req.valid("json");
    try {
      const { result } = await transactWithEvents<ProjectRefusal | Status>(
        db,
        async (tx) => {
          await holdCallerRole(tx, auth.caller);
          const found = await lockedStatuses(tx, auth.caller, id);
          if ("problem" in found) return { result: found, events: [] };
          const { target, all } = found;
          const others = all.filter((row) => row.id !== id);
          const placed = placeAmong(others, position ?? all.indexOf(target));
          const shifted = await moveOthers(tx, actor, placed.positions);
          const updated = one(
            await tx
              .update(status)
              .set({ ...fields, position: placed.at })
              .where(eq(status.id, id))
              .returning(),
          );
          return {
            result: toStatus(updated),
            events: [...statusUpdated(actor, target, updated), ...shifted],
          };
        },
      );
      if ("problem" in result) return problem(c, result.problem);
      return c.json(result, 200);
    } catch (error) {
      if (isUniqueViolation(error, uniqueConstraint.statusName)) {
        return problem(c, "name-taken");
      }
      throw error;
    }
  });

  app.openapi(deleteStatusRoute, async (c) => {
    const auth = authorize(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { actor } = auth.caller;
    const { id } = c.req.valid("param");
    const { moveTo } = c.req.valid("query");
    const { result } = await transactWithEvents<
      | ProjectRefusal
      | { problem: "invalid-move-target" | "last-status-of-type" }
      | null
    >(db, async (tx) => {
      await holdCallerRole(tx, auth.caller);
      await lockTaskGraph(tx);
      const found = await lockedStatuses(tx, auth.caller, id);
      if ("problem" in found) return { result: found, events: [] };
      const { target, all } = found;
      const others = all.filter((row) => row.id !== id);
      if (!others.some((row) => row.id === moveTo)) {
        return { result: { problem: "invalid-move-target" }, events: [] };
      }
      if (
        !typesThatMayRunOut.has(target.type) &&
        !others.some((row) => row.type === target.type)
      ) {
        return { result: { problem: "last-status-of-type" }, events: [] };
      }
      const moved = await moveTasksOfStatus(tx, actor, id, moveTo);
      await tx.delete(status).where(eq(status.id, id));
      const placed = placeAmong(others, others.length);
      const shifted = await moveOthers(tx, actor, placed.positions);
      return {
        result: null,
        events: [
          ...moved,
          statusEvent("status.deleted", actor, target),
          ...shifted,
        ],
      };
    });
    if (result) return problem(c, result.problem);
    return c.body(null, 204);
  });
}
