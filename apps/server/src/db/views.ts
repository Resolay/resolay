import { isDeepStrictEqual } from "node:util";
import {
  ActorId,
  type CreateView,
  type LabelId,
  OutcomeId,
  optionalDefaults,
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
import {
  actor,
  label,
  outcomeTeam,
  project,
  savedView,
  status,
  viewDisplay,
} from "./schema.ts";

type Row = typeof savedView.$inferSelect;
type Filtered = Pick<Row, "projectId" | "filter">;
type AccessRefusal = { problem: "not-found" | "forbidden" };
type InputRefusal =
  | AccessRefusal
  | { problem: "validation"; errors: ValidationIssue[] };
type StaleRefusal = { problem: "precondition-failed"; version: number };
type EditRefusal = InputRefusal | StaleRefusal;

const notFound = { refusal: { problem: "not-found" } } as const;
const forbidden = { refusal: { problem: "forbidden" } } as const;

export function readsView(reader: Reader): SQL {
  return and(
    readsTeam(reader, savedView.projectId),
    or(savedView.shared, eq(savedView.ownerId, reader.actor.id)),
  ) as SQL;
}

export function readableView(db: Queryable, reader: Reader, id: ViewId) {
  return db
    .select()
    .from(savedView)
    .where(and(eq(savedView.id, id), readsView(reader)));
}

const isId = (value: string) => ActorId.safeParse(value).success;

async function loadReferences(
  db: Queryable,
  views: readonly Filtered[],
  hold = false,
) {
  const conditions = views.flatMap(({ filter }) => filter);
  const ids = conditions.flatMap(({ field, values }) =>
    field === "project"
      ? values.flatMap((value) => OutcomeId.safeParse(value).data ?? [])
      : [],
  );
  const memberships = ids.length
    ? await db
        .select()
        .from(outcomeTeam)
        .where(inArray(outcomeTeam.outcomeId, ids))
    : [];
  const projects = new Set(
    memberships.map(({ outcomeId, teamId }) => `${outcomeId}:${teamId}`),
  );
  const teams = new Map<string, Map<string, ProjectId | null>>();
  const tables = { label, status, assignee: actor, holder: actor };
  for (const [field, table] of Object.entries(tables)) {
    const named = conditions.filter((condition) => condition.field === field);
    const values = new Set(named.flatMap((condition) => condition.values));
    const ids = [...values].filter(isId);
    const ofTeam = "projectId" in table;
    const query = db
      .select({
        id: table.id,
        teamId: ofTeam ? table.projectId : sql<null>`null`,
      })
      .from(table)
      .where(
        and(
          inArray(table.id, ids),
          ofTeam ? undefined : ne(table.kind, "system"),
        ),
      )
      .orderBy(asc(table.id));
    const held = hold && ofTeam ? query.for("key share") : query;
    const rows = ids.length ? await held : [];
    teams.set(field, new Map(rows.map(({ id, teamId }) => [id, teamId])));
  }
  return ({ projectId, filter }: Filtered) =>
    filter.flatMap(({ field, values }, at) => {
      const known = teams.get(field);
      return values.flatMap((value, index) => {
        const team = known?.get(value);
        if (!isId(value)) return [];
        if (
          field === "project"
            ? projects.has(`${value}:${projectId}`)
            : !known || team === null || team === projectId
        )
          return [];
        return [{ field, value, pointer: `/filter/${at}/values/${index}` }];
      });
    });
}

async function holdReferences(
  tx: Transaction,
  projectId: ProjectId,
  filter: ViewCondition[],
) {
  const goneIn = await loadReferences(tx, [{ projectId, filter }], true);
  return (stored: ViewCondition[]): ValidationIssue[] =>
    goneIn({ projectId, filter })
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
  const goneIn = await loadReferences(db, rows);
  return rows.map((row) =>
    SavedView.parse({
      ...row,
      teamId: row.projectId,
      updatedById: row.updatedBy,
      display: acceptedPreferences(row.viewType, row.display),
      missing: [...new Set(goneIn(row).map(({ field }) => field))],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }),
  );
}

function ownDisplay(viewId: ViewId, userId: ActorId) {
  return and(eq(viewDisplay.viewId, viewId), eq(viewDisplay.userId, userId));
}

async function forReader(db: Queryable, caller: Caller, view: SavedView) {
  if (caller.actor.kind !== "human") return view;
  const key = ownDisplay(view.id, caller.actor.id);
  const [row] = await db.select().from(viewDisplay).where(key);
  const personalDisplay = acceptedPreferences(view.viewType, row?.preferences);
  return SavedView.parse({ ...view, personalDisplay });
}

type Display = SavedView["display"];
const orderOf = (d: Display) =>
  d.orderManually
    ? "manual"
    : d.orderByRecentlyFinished
      ? "finished"
      : d.orderByTimeInStatus || d.viewOrdering;

function choices(view: SavedView, changes: Display = {}, next: Display = {}) {
  if (!Object.keys(changes).length) return {};
  const base = { orderReversed: false, ...optionalDefaults, ...view.display };
  function apply(choice: Display, same: boolean) {
    const keys = Object.keys(choice) as (keyof Display)[];
    if (!keys.some((key) => key in changes)) return;
    if (same) for (const key of keys) delete next[key];
    else Object.assign(next, choice);
  }
  const {
    layout,
    showTimeline,
    viewOrdering,
    orderByTimeInStatus,
    orderByRecentlyFinished,
    orderManually,
    ...fields
  } = { ...view.display, ...optionalDefaults, ...changes };
  const order = {
    viewOrdering,
    orderByTimeInStatus,
    orderByRecentlyFinished,
    orderManually,
  };
  apply(order, orderOf(order) === orderOf(base));
  if (!base.orderManually && !next.orderManually) delete next.orderManually;
  apply(
    { layout, showTimeline },
    showTimeline === base.showTimeline &&
      (showTimeline || layout === base.layout),
  );
  for (const [key, value] of Object.entries(fields))
    apply({ [key]: value }, value === base[key as keyof Display]);
  return next;
}

export function findView(db: Database, authenticated: Caller, id: ViewId) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    const rows = caller ? await readableView(tx, caller, id) : [];
    const [found] = await shown(tx, rows);
    return found && caller ? forReader(tx, caller, found) : null;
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

export async function holdViewTeam(
  tx: Transaction,
  caller: Caller,
  teamId: ProjectId,
) {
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
  const team = seen && (await holdViewTeam(tx, caller, seen.projectId));
  if (!team) return null;
  const unknownBeside = await holdReferences(tx, seen.projectId, filter);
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
  const team = await holdViewTeam(tx, caller, projectId);
  if (!team) return notFound;
  if (request.shared && !team.isMember) return forbidden;
  const errors = (await holdReferences(tx, projectId, request.filter))([]);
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
  { personalDisplay, ...patch }: UpdateView,
  expectedVersion: number | null,
  now: Date,
): Promise<Refusable<SavedView, EditRefusal>> {
  const held = await holdView(tx, authenticated, id, patch.filter);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn, unknown } = held;
  if (
    personalDisplay &&
    (caller.actor.kind !== "human" || Object.keys(patch).length)
  )
    return forbidden;
  const { shared = row.shared } = patch;
  if (!personalDisplay && (row.shared || shared) && !isMember) return forbidden;
  if (shared !== row.shared && !isOwn) return forbidden;
  const { version } = row;
  if (expectedVersion !== null && expectedVersion !== version)
    return { refusal: { problem: "precondition-failed", version } };
  if (unknown.length)
    return { refusal: { problem: "validation", errors: unknown } };
  const before = one(await shown(tx, [row]));
  if (patch.display) {
    const display = {
      orderReversed: false,
      ...optionalDefaults,
      ...patch.display,
    };
    if (!Object.keys(choices(before, display)).length) delete patch.display;
  }
  if (personalDisplay || patch.display) {
    const userId = caller.actor.id;
    const key = ownDisplay(id, userId);
    const [old] = await tx.delete(viewDisplay).where(key).returning();
    const preferences = choices(before, personalDisplay, old?.preferences);
    if (Object.keys(preferences).length)
      await tx.insert(viewDisplay).values({ viewId: id, userId, preferences });
  }
  const changed = Object.entries(patch).some(
    ([key, value]) => !isDeepStrictEqual(value, before[key as keyof SavedView]),
  );
  if (!changed)
    return { result: await forReader(tx, caller, before), events: [] };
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
  return {
    result: await forReader(tx, caller, one(await shown(tx, updated))),
    events: [],
  };
}

export async function deleteView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  expectedVersion: number | null,
): Promise<Refusable<null, AccessRefusal | StaleRefusal>> {
  const held = await holdView(tx, authenticated, id);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn } = held;
  if (!isOwn || (row.shared && !isMember)) {
    const team = eq(project.id, row.projectId);
    const managed = await projectFor(tx, caller, team, "manage");
    if ("problem" in managed) return forbidden;
  }
  const { version } = row;
  if (expectedVersion !== null && expectedVersion !== version)
    return { refusal: { problem: "precondition-failed", version } };
  await tx.delete(savedView).where(eq(savedView.id, id));
  return { result: null, events: [] };
}

export async function replaceLabelInViews(
  tx: Transaction,
  merged: string[],
  to: LabelId,
): Promise<void> {
  const naming = sql`jsonb_build_object('field', 'label', 'values', jsonb_build_array(${label.id}))`;
  const views = await tx
    .select({ id: savedView.id, filter: savedView.filter })
    .from(savedView)
    .innerJoin(label, sql`${label.projectId} = ${savedView.projectId}`)
    .where(
      and(
        inArray(label.id, merged),
        sql`${savedView.filter} @> jsonb_build_array(${naming})`,
      ),
    )
    .orderBy(asc(savedView.id))
    .for("update", { of: savedView });
  const replace = (condition: ViewCondition) => {
    if (condition.field !== "label") return condition;
    const values = condition.values.map((at) =>
      merged.includes(at) ? to : at,
    );
    return { ...condition, values: [...new Set(values)] };
  };
  const next = JSON.stringify(
    views.map(({ id, filter }) => ({ id, filter: filter.map(replace) })),
  );
  await tx
    .update(savedView)
    .set({ filter: sql`next.filter`, version: sql`${savedView.version} + 1` })
    .from(
      sql`jsonb_to_recordset(${next}::jsonb) AS next(id uuid, filter jsonb)`,
    )
    .where(eq(savedView.id, sql`next.id`));
}
