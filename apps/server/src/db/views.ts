import { isDeepStrictEqual } from "node:util";
import {
  ActorId,
  type CreateView,
  type CreateWorkspaceView,
  type LabelId,
  OutcomeId,
  optionalDefaults,
  type ProjectId,
  SavedView,
  type UpdateView,
  type UpdateWorkspaceView,
  type ValidationIssue,
  type ViewCondition,
  ViewId,
  type ViewListQuery,
  WorkspaceView,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { actsAsWorkspaceAdmin, type Reader } from "../auth/scopes.ts";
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
import { holdEachTeam, holdTeams } from "./held-teams.ts";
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

type View = SavedView | WorkspaceView;
type Scope = "team" | "workspace";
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

export function readsView(reader: Reader, scope: Scope | "both"): SQL {
  return and(
    or(
      scope !== "team" ? isNull(savedView.projectId) : undefined,
      scope !== "workspace"
        ? readsTeam(reader, savedView.projectId)
        : undefined,
    ),
    or(savedView.shared, eq(savedView.ownerId, reader.actor.id)),
  ) as SQL;
}

export function readableView(
  db: Queryable,
  reader: Reader,
  id: ViewId,
  scope: Scope | "both",
) {
  return db
    .select()
    .from(savedView)
    .where(and(eq(savedView.id, id), readsView(reader, scope)));
}

const isId = (value: string) => ActorId.safeParse(value).success;

async function loadReferences(
  db: Queryable,
  views: readonly Filtered[],
  caller: Reader,
  hold = false,
) {
  const reader = views[0]?.projectId === null ? caller : undefined;
  const conditions = views.flatMap(({ filter }) => filter);
  const ids = conditions.flatMap(({ field, values }) =>
    field === "project"
      ? values.flatMap((value) => OutcomeId.safeParse(value).data ?? [])
      : [],
  );
  const query = db
    .select()
    .from(outcomeTeam)
    .where(
      and(
        inArray(outcomeTeam.outcomeId, ids),
        reader && readsTeam(reader, outcomeTeam.teamId),
      ),
    )
    .orderBy(outcomeTeam.outcomeId, outcomeTeam.teamId);
  const memberships = ids.length
    ? await (reader && hold ? query.for("share") : query)
    : [];
  const projects = new Set(
    memberships.map(
      ({ outcomeId, teamId }) => `${outcomeId}:${reader ? null : teamId}`,
    ),
  );
  const teams = new Map<string, Map<string, ProjectId | null>>();
  const tables = {
    label,
    status,
    assignee: actor,
    holder: actor,
    team: project,
  };
  for (const [field, table] of Object.entries(tables)) {
    const named = conditions.filter((condition) => condition.field === field);
    const values = new Set(named.flatMap((condition) => condition.values));
    const ids = [...values].filter(isId);
    const team =
      "projectId" in table
        ? table.projectId
        : "kind" in table
          ? null
          : table.id;
    const visible =
      reader && team ? or(isNull(team), readsTeam(reader, team)) : undefined;
    const query = db
      .select({
        id: table.id,
        teamId: team ?? sql<null>`null`,
      })
      .from(table)
      .where(
        and(inArray(table.id, ids), team ? visible : ne(actor.kind, "system")),
      )
      .orderBy(asc(table.id));
    const held = hold && (team || reader) ? query.for("key share") : query;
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
            : !known ||
              team === null ||
              team === projectId ||
              (reader && team !== undefined)
        )
          return [];
        return [{ field, value, pointer: `/filter/${at}/values/${index}` }];
      });
    });
}

async function holdReferences(
  tx: Transaction,
  projectId: ProjectId | null,
  filter: ViewCondition[],
  caller: Caller,
) {
  const view = { projectId, filter };
  const goneIn = await loadReferences(tx, [view], caller, true);
  return (stored: ViewCondition[]): ValidationIssue[] =>
    goneIn(view)
      .filter(
        ({ field, value }) =>
          !projectId ||
          !stored.some((at) => at.field === field && at.values.includes(value)),
      )
      .map(({ pointer }) => ({
        in: "body",
        pointer,
        detail: projectId ? "Unknown in this team." : "Unknown value.",
      }));
}

async function shown(
  db: Queryable,
  rows: Row[],
  caller: Caller,
): Promise<View[]> {
  const goneIn = await loadReferences(db, rows, caller);
  return rows.map((row) => {
    const gone = goneIn(row);
    const filter = row.projectId
      ? row.filter
      : row.filter.map((c) => ({
          ...c,
          values: c.values.filter(
            (v) => !gone.some((g) => g.field === c.field && g.value === v),
          ),
        }));
    return (row.projectId ? SavedView : WorkspaceView).parse({
      ...row,
      teamId: row.projectId,
      filter,
      updatedById: row.updatedBy,
      display: row.projectId
        ? acceptedPreferences(row.viewType, row.display)
        : row.display,
      missing: row.projectId
        ? [...new Set(gone.map(({ field }) => field))]
        : [],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  });
}

function ownDisplay(viewId: ViewId, userId: ActorId) {
  return and(eq(viewDisplay.viewId, viewId), eq(viewDisplay.userId, userId));
}

async function forReader(db: Queryable, caller: Caller, view: View) {
  if (caller.actor.kind !== "human") return view;
  const key = ownDisplay(view.id, caller.actor.id);
  const [row] = await db.select().from(viewDisplay).where(key);
  if (!("teamId" in view))
    return WorkspaceView.parse({
      ...view,
      personalDisplay: ownChoices(row?.preferences),
    });
  const personalDisplay = acceptedPreferences(view.viewType, row?.preferences);
  return SavedView.parse({ ...view, personalDisplay });
}

type Display = View["display"] & {
  orderManually?: boolean | undefined;
  showTimeline?: boolean | undefined;
  groupByProject?: boolean | undefined;
};
const groupsByProject = (d: Pick<Display, "taskGrouping" | "groupByProject">) =>
  d.taskGrouping === "none" && !!d.groupByProject;
function ownChoices({ groupByProject, ...own }: Display = {}): Display {
  return own.taskGrouping === "none"
    ? { ...own, groupByProject: !!groupByProject }
    : own;
}
function keepProject<T extends Display>(choice: T, current: Display): T {
  const unmarked =
    choice.taskGrouping === "none" && choice.groupByProject === undefined;
  return unmarked && groupsByProject(current)
    ? { ...choice, groupByProject: true }
    : choice;
}
const orderOf = (d: Display) =>
  d.orderManually
    ? "manual"
    : d.orderByRecentlyFinished
      ? "finished"
      : d.orderByTimeInStatus || d.viewOrdering;

function choices(
  view: { display: Display },
  changes: Display = {},
  next: Display = {},
) {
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
    taskGrouping,
    groupByProject,
    ...fields
  } = {
    ...view.display,
    ...optionalDefaults,
    groupByProject: undefined,
    ...changes,
  };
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
  const grouping = { taskGrouping, groupByProject };
  apply(
    grouping,
    taskGrouping === base.taskGrouping &&
      groupsByProject(grouping) === groupsByProject(base),
  );
  const ordered = Object.keys(order).some(
    (key) => key in changes && key in next,
  );
  for (const [key, value] of Object.entries(fields)) {
    const directs = ordered && key === "orderReversed";
    apply({ [key]: value }, !directs && value === base[key as keyof Display]);
  }
  return next;
}

export function findView(
  db: Database,
  authenticated: Caller,
  id: ViewId,
  scope: Scope,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const rows = await readableView(tx, caller, id, scope);
    const [found] = await shown(tx, rows, caller);
    return found ? forReader(tx, caller, found) : null;
  }, readSnapshot);
}

export function listViews(
  db: Database,
  authenticated: Caller,
  query: ViewListQuery,
  scope: Scope,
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
          readsView(caller, scope),
          lookup ? eq(savedView.projectId, lookup.found.row.id) : undefined,
          start.after ? lt(savedView.id, ViewId.parse(start.after)) : undefined,
        ),
      )
      .orderBy(desc(savedView.id))
      .limit(query.limit + 1);
    const page = pageOf(rows, query.limit, (row) => row);
    return { ...page, data: await shown(tx, page.data, caller) };
  }, readSnapshot);
}

export async function holdViewTeam(
  tx: Transaction,
  caller: Caller,
  teamId: ProjectId | null,
  filter: ViewCondition[] = [],
) {
  if (!teamId) {
    const values = filter.flatMap((c) =>
      c.field === "text" ? [] : c.values.filter(isId),
    );
    const ids = sql`any(${sql.param(values)}::uuid[])`;
    const refs = await tx.execute<{ id: ProjectId }>(sql`
      SELECT id FROM project WHERE id = ${ids}
      UNION SELECT project_id FROM status WHERE id = ${ids}
      UNION SELECT project_id FROM label WHERE id = ${ids} AND project_id IS NOT NULL
      UNION SELECT team_id FROM outcome_team WHERE outcome_id = ${ids}`);
    const held = await holdTeams(
      tx,
      caller,
      refs.rows.map((r) => r.id),
    );
    return held && { isMember: caller.authority === "full" };
  }
  const held = await holdEachTeam(tx, caller, [teamId]);
  if (!held) return null;
  return { isMember: held.membersOf(teamId).has(caller.actor.id) };
}

async function holdView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  scope: Scope,
  filter: ViewCondition[] = [],
) {
  const caller = await holdCallerRole(tx, authenticated);
  const [seen] = await readableView(tx, caller, id, scope);
  const team = seen && (await holdViewTeam(tx, caller, seen.projectId, filter));
  if (!team) return null;
  const check = await holdReferences(tx, seen.projectId, filter, caller);
  const [row] = await readableView(tx, caller, id, scope).for("update");
  if (!row) return null;
  return {
    ...team,
    caller,
    row,
    isOwn: row.ownerId === caller.actor.id,
    unknown: check(row.filter),
  };
}

export async function createView(
  tx: Transaction,
  authenticated: Caller,
  request: CreateView | CreateWorkspaceView,
): Promise<Refusable<View, InputRefusal>> {
  const caller = await holdCallerRole(tx, authenticated);
  const projectId = "teamId" in request ? request.teamId : null;
  const team = await holdViewTeam(tx, caller, projectId, request.filter);
  if (!team) return notFound;
  if (request.shared && !team.isMember) return forbidden;
  const check = await holdReferences(tx, projectId, request.filter, caller);
  const errors = check([]);
  if (errors.length) return { refusal: { problem: "validation", errors } };
  const { id } = caller.actor;
  const created = await tx
    .insert(savedView)
    .values({ ...request, projectId, ownerId: id, updatedBy: id })
    .returning();
  return { result: one(await shown(tx, created, caller)), events: [] };
}

export async function updateView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  input: Omit<UpdateView | UpdateWorkspaceView, "filter"> & {
    filter?: ViewCondition[] | undefined;
    removeFields?: string[] | undefined;
    saveTogether?: boolean | undefined;
  },
  scope: Scope,
  expectedVersion: number | null,
  now: Date,
): Promise<Refusable<View, EditRefusal>> {
  const { personalDisplay, removeFields, saveTogether, ...patch } = input;
  const held = await holdView(tx, authenticated, id, scope, patch.filter);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn, unknown } = held;
  const personalOnly =
    personalDisplay && !Object.keys(patch).length && !removeFields;
  if (
    personalDisplay &&
    (caller.actor.kind !== "human" || !(personalOnly || saveTogether))
  )
    return forbidden;
  const { shared = row.shared } = patch;
  if (!personalOnly && (row.shared || shared) && !isMember) return forbidden;
  if (shared !== row.shared && !isOwn) return forbidden;
  const { version } = row;
  if (expectedVersion !== null && expectedVersion !== version)
    return { refusal: { problem: "precondition-failed", version } };
  if (unknown.length)
    return { refusal: { problem: "validation", errors: unknown } };
  const before = one(await shown(tx, [row], caller));
  const alwaysChange = !row.projectId && patch.filter !== undefined;
  if (!row.projectId && (patch.filter || removeFields)) {
    const next = new Map(row.filter.map((c) => [c.field, c]));
    for (const field of removeFields ?? []) next.delete(field);
    for (const condition of patch.filter ?? [])
      next.set(condition.field, condition);
    patch.filter = [...next.values()];
  }
  if (patch.display) {
    patch.display = keepProject(patch.display, before.display);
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
    const next = { display: patch.display ?? before.display };
    const current = { ...before.display, ...ownChoices(old?.preferences) };
    const own = personalDisplay && keepProject(personalDisplay, current);
    const preferences = choices(next, own, old?.preferences);
    if (Object.keys(preferences).length)
      await tx.insert(viewDisplay).values({ viewId: id, userId, preferences });
  }
  const changed =
    alwaysChange ||
    Object.entries(patch).some(
      ([key, value]) =>
        !isDeepStrictEqual(
          value,
          key === "filter" ? row.filter : before[key as keyof View],
        ),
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
    result: await forReader(tx, caller, one(await shown(tx, updated, caller))),
    events: [],
  };
}

export async function deleteView(
  tx: Transaction,
  authenticated: Caller,
  id: ViewId,
  expectedVersion: number | null,
  scope: Scope,
): Promise<Refusable<null, AccessRefusal | StaleRefusal>> {
  const held = await holdView(tx, authenticated, id, scope);
  if (!held) return notFound;
  const { caller, row, isMember, isOwn } = held;
  if (!row.projectId) {
    if (row.shared && (!isMember || (!isOwn && !actsAsWorkspaceAdmin(caller))))
      return forbidden;
  } else if (!isOwn || (row.shared && !isMember)) {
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
