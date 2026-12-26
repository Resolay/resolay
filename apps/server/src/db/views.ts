import { isDeepStrictEqual } from "node:util";
import {
  ActorId,
  type CreateView,
  type Label,
  type LabelId,
  type ProjectId,
  SavedView,
  type UpdateView,
  type ValidationIssue,
  type ViewCondition,
  ViewId,
  type ViewListQuery,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { actsAsWorkspaceOwner, type Reader } from "../auth/scopes.ts";
import { acceptedPreferences } from "../domain/view-preferences.ts";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { decodeCursor, pageOf } from "../http/pagination.ts";
import {
  type Database,
  one,
  type Queryable,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { holdEachTeam } from "./held-teams.ts";
import { holdCallerRole } from "./locks.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { projectFor, projectKeyIs, readsTeam } from "./projects.ts";
import { actor, label, project, savedView, status } from "./schema.ts";

type Row = typeof savedView.$inferSelect;
type Filtered = Pick<Row, "projectId" | "filter">;
type AccessRefusal = { problem: "not-found" | "forbidden" };
type InputRefusal =
  | AccessRefusal
  | { problem: "validation"; errors: ValidationIssue[] };
type EditRefusal =
  | InputRefusal
  | { problem: "precondition-failed"; version: number };

const notFound = { refusal: { problem: "not-found" } } as const;
const forbidden = { refusal: { problem: "forbidden" } } as const;

function readsView(reader: Reader): SQL {
  return and(
    readsTeam(reader, savedView.projectId),
    or(savedView.shared, eq(savedView.ownerId, reader.actor.id)),
  ) as SQL;
}

function readableView(db: Queryable, reader: Reader, id: ViewId) {
  return db
    .select()
    .from(savedView)
    .where(and(eq(savedView.id, id), readsView(reader)));
}

const isId = (value: string) => ActorId.safeParse(value).success;

async function goneValues(
  db: Queryable,
  views: readonly Filtered[],
  hold = false,
) {
  const named = (field: string) =>
    views
      .flatMap(({ filter }) => filter)
      .filter((condition) => condition.field === field)
      .flatMap(({ values }) => values.filter(isId));
  const ofTeams = async (
    field: string,
    table: typeof status | typeof label,
  ) => {
    const rows = db
      .select({ id: table.id, teamId: table.projectId })
      .from(table)
      .where(inArray(table.id, named(field)))
      .orderBy(asc(table.id));
    return new Map(
      (await (hold ? rows.for("key share") : rows)).map((row) => [
        row.id,
        row.teamId,
      ]),
    );
  };
  const actors = await db
    .select({ id: actor.id })
    .from(actor)
    .where(and(inArray(actor.id, named("assignee")), ne(actor.kind, "system")));
  const known = new Map([
    ["status", await ofTeams("status", status)],
    ["label", await ofTeams("label", label)],
    ["assignee", new Map(actors.map(({ id }) => [id, null]))],
  ]);
  return ({ projectId, filter }: Filtered) =>
    filter.flatMap(({ field, values }, at) => {
      const teams = known.get(field);
      return values.flatMap((value, index) => {
        const team = teams?.get(value);
        if (!teams || !isId(value) || team === null || team === projectId)
          return [];
        return [{ field, value, pointer: `/filter/${at}/values/${index}` }];
      });
    });
}

async function holdValues(
  tx: Transaction,
  projectId: ProjectId,
  filter: ViewCondition[],
) {
  const goneFrom = await goneValues(tx, [{ projectId, filter }], true);
  return (stored: ViewCondition[]): ValidationIssue[] =>
    goneFrom({ projectId, filter })
      .filter(
        ({ field, value }) =>
          !stored.some((at) => at.field === field && at.values.includes(value)),
      )
      .map(({ pointer }) => ({
        in: "body",
        pointer,
        detail: "Unknown in this team.",
      }));
}

async function shown(db: Queryable, rows: Row[]): Promise<SavedView[]> {
  const goneFrom = await goneValues(db, rows);
  return rows.map((row) =>
    SavedView.parse({
      ...row,
      teamId: row.projectId,
      updatedById: row.updatedBy,
      display: acceptedPreferences(row.viewType, row.display),
      missing: [...new Set(goneFrom(row).map(({ field }) => field))],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }),
  );
}

export function findView(db: Database, authenticated: Caller, id: ViewId) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    const rows = caller ? await readableView(tx, caller, id) : [];
    const [found] = await shown(tx, rows);
    return found ?? null;
  }, readSnapshot);
}

export function listViews(
  db: Database,
  authenticated: Caller,
  query: ViewListQuery,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return { problem: "not-found" } as const;
    const start = decodeCursor(query.cursor);
    if (!start.valid)
      return { problem: "validation", errors: start.errors } as const;
    const team = query.team && projectKeyIs(query.team);
    const lookup = team && (await projectFor(tx, caller, team, "read"));
    if (lookup && "problem" in lookup) return { problem: "not-found" } as const;
    const rows = await tx
      .select()
      .from(savedView)
      .where(
        and(
          readsView(caller),
          lookup ? eq(savedView.projectId, lookup.found.row.id) : undefined,
          start.after ? lt(savedView.id, ViewId.parse(start.after)) : undefined,
        ),
      )
      .orderBy(desc(savedView.id))
      .limit(query.limit + 1);
    const page = pageOf(rows, query.limit, (row) => row);
    return { ...page, data: await shown(tx, page.data) };
  }, readSnapshot);
}

async function holdTeam(tx: Transaction, caller: Caller, teamId: ProjectId) {
  const held = await holdEachTeam(tx, caller, [teamId]);
  if (!held) return null;
  const joined = held.membersOf(teamId).has(caller.actor.id);
  return { isMember: joined || actsAsWorkspaceOwner(caller) };
}

async function holdView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  filter: ViewCondition[] = [],
) {
  const caller = await holdCallerRole(tx, authenticated);
  const [seen] = await readableView(tx, caller, id);
  const team = seen && (await holdTeam(tx, caller, seen.projectId));
  if (!team) return null;
  const unknownBeside = await holdValues(tx, seen.projectId, filter);
  const [row] = await readableView(tx, caller, id).for("update");
  if (!row) return null;
  return {
    ...team,
    caller,
    row,
    isOwn: row.ownerId === caller.actor.id,
    unknown: unknownBeside(row.filter),
  };
}

export async function createView(
  tx: Transaction,
  authenticated: Caller,
  { teamId: projectId, ...request }: CreateView,
): Promise<Refusable<SavedView, InputRefusal>> {
  const caller = await holdCallerRole(tx, authenticated);
  const team = await holdTeam(tx, caller, projectId);
  if (!team) return notFound;
  if (request.shared && !team.isMember) return forbidden;
  const errors = (await holdValues(tx, projectId, request.filter))([]);
  if (errors.length) return { refusal: { problem: "validation", errors } };
  const { id } = caller.actor;
  const created = await tx
    .insert(savedView)
    .values({ ...request, projectId, ownerId: id, updatedBy: id })
    .returning();
  return { result: one(await shown(tx, created)), events: [] };
}

export async function updateView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  patch: UpdateView,
  expectedVersion: number | null,
  now: Date,
): Promise<Refusable<SavedView, EditRefusal>> {
  const held = await holdView(tx, authenticated, id, patch.filter);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn, unknown } = held;
  const { shared = row.shared } = patch;
  if ((row.shared || shared) && !isMember) return forbidden;
  if (shared !== row.shared && !isOwn) return forbidden;
  const { version } = row;
  if (expectedVersion !== null && expectedVersion !== version)
    return { refusal: { problem: "precondition-failed", version } };
  if (unknown.length)
    return { refusal: { problem: "validation", errors: unknown } };
  const before = one(await shown(tx, [row]));
  const changed = Object.entries(patch).some(
    ([key, value]) => !isDeepStrictEqual(value, before[key as keyof SavedView]),
  );
  if (!changed) return { result: before, events: [] };
  const updated = await tx
    .update(savedView)
    .set({
      ...patch,
      version: version + 1,
      updatedAt: now,
      updatedBy: caller.actor.id,
    })
    .where(eq(savedView.id, id))
    .returning();
  return { result: one(await shown(tx, updated)), events: [] };
}

export async function deleteView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
): Promise<Refusable<null, AccessRefusal>> {
  const held = await holdView(tx, authenticated, id);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn } = held;
  if (!isOwn || (row.shared && !isMember)) {
    const team = eq(project.id, row.projectId);
    const managed = await projectFor(tx, caller, team, "manage");
    if ("problem" in managed) return forbidden;
  }
  await tx.delete(savedView).where(eq(savedView.id, id));
  return { result: null, events: [] };
}

export async function replaceLabelInViews(
  tx: Transaction,
  merged: readonly Label[],
  to: LabelId,
): Promise<void> {
  for (const { id, projectId } of merged) {
    const naming = JSON.stringify([{ field: "label", values: [id] }]);
    const views = await tx
      .select({ id: savedView.id, filter: savedView.filter })
      .from(savedView)
      .where(
        and(
          sql`${savedView.projectId} = ${projectId}`,
          sql`${savedView.filter} @> ${naming}::jsonb`,
        ),
      )
      .orderBy(asc(savedView.id))
      .for("update");
    for (const view of views) {
      const filter = view.filter.map((condition) => {
        if (condition.field !== "label") return condition;
        const values = condition.values.map((at) => (at === id ? to : at));
        return { ...condition, values: [...new Set(values)] };
      });
      await tx
        .update(savedView)
        .set({ filter, version: sql`${savedView.version} + 1` })
        .where(eq(savedView.id, view.id));
    }
  }
}
