import {
  type ActorId,
  type CreateOutcome,
  Outcome,
  OutcomeId,
  type OutcomeListQuery,
  type OutcomeTeam,
  type ProjectId,
  ProjectKey,
  StatusType,
  type TaskCounts,
  type UpdateOutcome,
  type ValidationIssue,
} from "@resolay/schema";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import { narrowed, type Reader } from "../auth/scopes.ts";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { decodeCursor, pageOf } from "../http/pagination.ts";
import { findAgent } from "./agents.ts";
import {
  type Database,
  one,
  type Queryable,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { holdTeams } from "./held-teams.ts";
import { holdCallerRole, lockActor, lockTaskGraph } from "./locks.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import { projectFor, projectKeyIs, readsTeam } from "./projects.ts";
import {
  outcome,
  outcomeTeam,
  outcomeUpdate,
  project,
  projectMember,
  status,
  task,
} from "./schema.ts";
import { isBlockedColumn } from "./tasks.ts";
import { findUserRow, toUser } from "./users.ts";

type Row = typeof outcome.$inferSelect;
type AccessRefusal = { problem: "forbidden" | "not-found" };
type InputError = { problem: "validation"; errors: ValidationIssue[] };
type CreateRefusal = InputError | { problem: "not-found" | "actor-not-member" };
type EditRefusal =
  | AccessRefusal
  | CreateRefusal
  | { problem: "lead-team-required" | "outcome-archived" }
  | { problem: "precondition-failed"; version: number }
  | { problem: "outcome-team-has-tasks"; teamId: ProjectId; count: number };

export async function callerInSnapshot<C extends Reader>(
  tx: Queryable,
  caller: C,
): Promise<C | null> {
  const { id, kind } = caller.actor;
  const user = kind === "human" ? await findUserRow(tx, id) : null;
  const actor =
    kind === "human" ? user && toUser(user) : await findAgent(tx, id);
  if (!actor || actor.deactivatedAt) return null;
  return { ...narrowed(caller, user), actor };
}

const zero: TaskCounts = {
  triage: 0,
  backlog: 0,
  unstarted: 0,
  started: 0,
  completed: 0,
  canceled: 0,
};

function progress({ backlog, unstarted, started, completed }: TaskCounts) {
  const total = backlog + unstarted + started + completed;
  return total === 0 ? null : (completed + started / 4) / total;
}

async function withTotals(
  db: Transaction,
  caller: Caller,
  rows: Row[],
  now: Date,
  timeZone = "UTC",
): Promise<Outcome[]> {
  if (!rows.length) return [];
  const today = now.toLocaleDateString("sv-SE", { timeZone });
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const grouped = await db
    .select({
      outcomeId: outcomeTeam.outcomeId,
      id: project.id,
      key: project.key,
      name: project.name,
      type: status.type,
      total: count(task.id),
      overdue:
        sql<number>`count(${task.id}) filter (where ${status.type} not in ('completed', 'canceled') and ${task.dueOn} < ${today}::date)`.mapWith(
          Number,
        ),
      blocked:
        sql<number>`count(${task.id}) filter (where ${isBlockedColumn})`.mapWith(
          Number,
        ),
      completedLast7Days:
        sql<number>`count(${task.id}) filter (where ${status.type} = 'completed' and ${task.completedAt} >= ${since})`.mapWith(
          Number,
        ),
    })
    .from(outcomeTeam)
    .innerJoin(project, eq(project.id, outcomeTeam.teamId))
    .leftJoin(
      task,
      and(
        eq(task.outcomeId, outcomeTeam.outcomeId),
        eq(task.projectId, outcomeTeam.teamId),
        isNull(task.archivedAt),
      ),
    )
    .leftJoin(status, eq(status.id, task.statusId))
    .where(
      and(
        inArray(
          outcomeTeam.outcomeId,
          rows.map((row) => row.id),
        ),
        readsTeam(caller, outcomeTeam.teamId),
      ),
    )
    .groupBy(outcomeTeam.outcomeId, project.id, status.type)
    .orderBy(asc(project.id));

  const teamsByOutcome = new Map<OutcomeId, Map<ProjectId, OutcomeTeam>>();
  const healthByOutcome = new Map<
    OutcomeId,
    [overdue: number, blocked: number, completedLast7Days: number]
  >();
  for (const row of grouped) {
    const teams =
      teamsByOutcome.get(row.outcomeId) ?? new Map<ProjectId, OutcomeTeam>();
    const team = teams.get(row.id) ?? {
      id: row.id,
      key: ProjectKey.parse(row.key),
      name: row.name,
      taskCounts: { ...zero },
      progress: null,
    };
    if (row.type) team.taskCounts[row.type] = row.total;
    teams.set(row.id, team);
    teamsByOutcome.set(row.outcomeId, teams);
    const [o, b, c] = healthByOutcome.get(row.outcomeId) ?? [0, 0, 0];
    healthByOutcome.set(row.outcomeId, [
      o + row.overdue,
      b + row.blocked,
      c + row.completedLast7Days,
    ]);
  }
  const latest = db
    .select({
      id: outcomeUpdate.id,
      health: outcomeUpdate.health,
      createdAt: outcomeUpdate.createdAt,
    })
    .from(outcomeUpdate)
    .where(
      and(
        eq(outcomeUpdate.outcomeId, outcome.id),
        isNull(outcomeUpdate.deletedAt),
      ),
    )
    .orderBy(desc(outcomeUpdate.createdAt), desc(outcomeUpdate.id))
    .limit(1)
    .as("latest");
  const updates = await db
    .select({
      outcomeId: outcome.id,
      id: latest.id,
      createdAt: latest.createdAt,
      health: latest.health,
    })
    .from(outcome)
    .innerJoinLateral(latest, sql`true`)
    .where(inArray(outcome.id, [...teamsByOutcome.keys()]));
  const byOutcome = new Map(
    updates.map(({ outcomeId, ...latest }) => [
      outcomeId,
      { ...latest, createdAt: latest.createdAt.toISOString() },
    ]),
  );
  return rows.map((row) => {
    const visible = teamsByOutcome.get(row.id);
    const teams = Array.from(visible?.values() ?? []);
    const taskCounts = { ...zero };
    for (const team of teams) {
      team.progress = progress(team.taskCounts);
      for (const type of StatusType.options)
        taskCounts[type] += team.taskCounts[type];
    }
    const [overdueCount, blockedCount, completedLast7Days] =
      healthByOutcome.get(row.id) ?? [0, 0, 0];
    return Outcome.parse({
      ...row,
      latestUpdate: byOutcome.get(row.id) ?? null,
      leadTeamId: visible?.has(row.leadTeamId) ? row.leadTeamId : null,
      teams,
      taskCounts,
      progress: progress(taskCounts),
      overdueCount,
      blockedCount,
      completedLast7Days,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      archivedAt: row.archivedAt?.toISOString() ?? null,
    });
  });
}

export function findOutcome(
  db: Database,
  authenticated: Caller,
  id: OutcomeId,
  now = new Date(),
  timeZone?: string,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const rows = await tx.select().from(outcome).where(eq(outcome.id, id));
    const [result] = await withTotals(tx, caller, rows, now, timeZone);
    return result?.teams.length ? result : null;
  }, readSnapshot);
}

export function listOutcomes(
  db: Database,
  authenticated: Caller,
  query: OutcomeListQuery,
  now = new Date(),
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return { problem: "not-found" } as const;
    return outcomePage(tx, caller, query, now);
  }, readSnapshot);
}

async function outcomePage(
  db: Transaction,
  caller: Caller,
  query: OutcomeListQuery,
  now: Date,
) {
  const start = decodeCursor(query.cursor);
  if (!start.valid)
    return { problem: "validation", errors: start.errors } as const;
  let teamId: ProjectId | undefined;
  if (query.team) {
    const lookup = await projectFor(
      db,
      caller,
      projectKeyIs(query.team),
      "read",
    );
    if ("problem" in lookup) return { problem: "not-found" } as const;
    teamId = lookup.found.row.id;
  }
  const participating = db
    .select({ id: outcomeTeam.outcomeId })
    .from(outcomeTeam)
    .where(
      and(
        readsTeam(caller, outcomeTeam.teamId),
        teamId && eq(outcomeTeam.teamId, teamId),
      ),
    );
  const rows = await db
    .select()
    .from(outcome)
    .where(
      and(
        inArray(outcome.id, participating),
        query.archived
          ? isNotNull(outcome.archivedAt)
          : isNull(outcome.archivedAt),
        query.state && inArray(outcome.state, query.state),
        start.after ? lt(outcome.id, OutcomeId.parse(start.after)) : undefined,
      ),
    )
    .orderBy(desc(outcome.id))
    .limit(query.limit + 1);
  const page = pageOf(rows, query.limit, (row) => row);
  const data = await withTotals(db, caller, page.data, now, query.timeZone);
  return {
    data: data.filter((item) => item.teams.length),
    nextCursor: page.nextCursor,
  };
}

async function canNameTeams(
  tx: Transaction,
  caller: Caller,
  ids: Set<ProjectId>,
) {
  const rows = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(inArray(project.id, [...ids]), readsTeam(caller, project.id)));
  return rows.length === ids.size;
}

function datesInvalid({
  startOn,
  targetOn,
}: Pick<Row, "startOn" | "targetOn">): InputError | null {
  if (!startOn || !targetOn || targetOn >= startOn) return null;
  return {
    problem: "validation",
    errors: [
      {
        in: "body",
        pointer: "/targetOn",
        detail: "The target date cannot precede the start date.",
      },
    ],
  };
}

async function addTeams(
  tx: Transaction,
  outcomeId: OutcomeId,
  ids: Set<ProjectId>,
) {
  if (ids.size)
    await tx
      .insert(outcomeTeam)
      .values([...ids].map((teamId) => ({ outcomeId, teamId })));
}

export async function createOutcome(
  tx: Transaction,
  authenticated: Caller,
  request: CreateOutcome,
  now: Date,
): Promise<Refusable<Outcome, CreateRefusal>> {
  const { teamIds, leadId, ...fields } = request;
  const teams = new Set([request.leadTeamId, ...(teamIds ?? [])]);
  const access = await lockOutcomeWrite(tx, authenticated, {
    requested: teams,
    leadId,
  });
  if (!access?.canNameRequested) return { refusal: { problem: "not-found" } };
  if (leadId && !access.leadTeams.size)
    return { refusal: { problem: "actor-not-member" } };
  const startOn =
    request.startOn ??
    (request.state === "started" ? now.toISOString().slice(0, 10) : null);
  const targetOn = request.targetOn ?? null;
  const refusal = datesInvalid({ startOn, targetOn });
  if (refusal) return { refusal };
  const { rows } = await tx.execute<{ id: string }>(sql`SELECT uuidv7() AS id`);
  const id = OutcomeId.parse(one(rows).id);
  await addTeams(tx, id, teams);
  const created = await tx
    .insert(outcome)
    .values({ ...fields, id, leadId, startOn, targetOn })
    .returning();
  return {
    result: one(await withTotals(tx, access.caller, created, now)),
    events: [],
  };
}

export async function participatingTeams(
  tx: Queryable,
  caller: Caller,
  id: OutcomeId,
) {
  const rows = await tx
    .select({ id: outcomeTeam.teamId })
    .from(outcomeTeam)
    .where(
      and(eq(outcomeTeam.outcomeId, id), readsTeam(caller, outcomeTeam.teamId)),
    );
  return new Set(rows.map((row) => row.id));
}

export function readInOutcome<Found>(
  db: Database,
  authenticated: Caller,
  id: OutcomeId,
  read: (tx: Transaction, caller: Caller) => Promise<Found | null>,
): Promise<Found | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    const teams = caller && (await participatingTeams(tx, caller, id));
    return caller && teams?.size ? read(tx, caller) : null;
  }, readSnapshot);
}

export async function canReplayOutcome(
  db: Database,
  authenticated: Caller,
  created: Outcome,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return false;
    const visible = await participatingTeams(tx, caller, created.id);
    if (!visible.size) return false;
    return canNameTeams(
      tx,
      caller,
      new Set(created.teams.map((team) => team.id)),
    );
  }, readSnapshot);
}

async function removalConflict(
  tx: Transaction,
  id: OutcomeId,
  removed: Set<ProjectId>,
) {
  const ids = [...removed];
  await tx
    .select({ id: outcomeTeam.teamId })
    .from(outcomeTeam)
    .where(and(eq(outcomeTeam.outcomeId, id), inArray(outcomeTeam.teamId, ids)))
    .orderBy(outcomeTeam.teamId)
    .for("update");
  const [linked] = await tx
    .select({ teamId: task.projectId, count: count() })
    .from(task)
    .where(and(eq(task.outcomeId, id), inArray(task.projectId, ids)))
    .groupBy(task.projectId)
    .orderBy(task.projectId)
    .limit(1);
  return linked;
}

export async function lockOutcomeWrite(
  tx: Transaction,
  authenticated: Caller,
  {
    id,
    linkedIds = [],
    requested,
    leadTeamId,
    leadId,
  }: {
    id?: OutcomeId;
    linkedIds?: readonly OutcomeId[];
    requested?: Set<ProjectId> | undefined;
    leadTeamId?: ProjectId | undefined;
    leadId?: ActorId | null | undefined;
  },
) {
  const people = leadId ? [leadId] : [];
  const holding = await holdCallerRole(tx, authenticated, people);
  const actorIds = new Set([authenticated.actor.id]);
  if (leadId) actorIds.add(leadId);
  for (const actorId of [...actorIds].sort()) {
    await lockActor(tx, actorId, "share");
  }
  const caller = await callerInSnapshot(tx, holding);
  if (!caller) return null;

  const participating = id && (await participatingTeams(tx, caller, id));
  if (participating && !participating.size) return null;
  const readable = and(
    inArray(outcome.id, [...linkedIds]),
    canReadOutcome(caller, outcome.id),
  );
  if (
    linkedIds.length &&
    (await tx.$count(outcome, readable)) !== linkedIds.length
  )
    return null;
  const original = requested && participating;
  await lockTaskGraph(tx);

  const outcomeIds = id ? [id, ...linkedIds] : [];
  const linked = await tx
    .select({ id: outcomeTeam.teamId, outcomeId: outcomeTeam.outcomeId })
    .from(outcomeTeam)
    .where(inArray(outcomeTeam.outcomeId, outcomeIds));
  const wanted = requested ?? new Set<ProjectId>();
  const teams = new Set([...linked.map(({ id }) => id), ...wanted]);
  if (original) for (const team of original) teams.add(team);
  if (leadTeamId) teams.add(leadTeamId);
  const held = await holdTeams(tx, caller, teams, {
    actorIds: people,
    memberships: and(
      inArray(projectMember.actorId, people),
      inArray(projectMember.projectId, [...teams]),
    ),
  });
  if (
    !held ||
    (original && [...original].some((team) => !held.teams.has(team)))
  )
    return null;
  if (leadTeamId && !held.teams.has(leadTeamId)) {
    const deleted = and(
      eq(project.id, leadTeamId),
      isNotNull(project.deletedAt),
    );
    if (await tx.$count(project, deleted)) return null;
  }
  const reachedIn = (at: OutcomeId | undefined) => {
    const teamsIn = linked.filter(({ outcomeId }) => outcomeId === at);
    return held.reached.intersection(new Set(teamsIn.map((team) => team.id)));
  };
  const current = reachedIn(id);
  if (outcomeIds.some((at) => !reachedIn(at).size)) return null;
  const canNameRequested = wanted.isSubsetOf(held.reached);
  const canNameLeadTeam = !leadTeamId || held.reached.has(leadTeamId);
  const leadTeams = new Set(
    [...teams].filter(
      (team) =>
        leadId &&
        (held.membersOf(team).has(leadId) || held.visitorsOf(team).has(leadId)),
    ),
  );

  const rows = await tx
    .select()
    .from(outcome)
    .where(inArray(outcome.id, outcomeIds))
    .orderBy(asc(outcome.id))
    .for("update");
  return {
    caller,
    original,
    current,
    canNameRequested,
    canNameLeadTeam,
    leadTeams,
    reached: held.reached,
    rows,
    row: rows.find((row) => row.id === id),
  };
}

export async function setOutcomeArchived(
  tx: Transaction,
  authenticated: Caller,
  id: OutcomeId,
  archived: boolean,
  now: Date,
): Promise<Refusable<Outcome, AccessRefusal>> {
  const access = await lockOutcomeWrite(tx, authenticated, { id });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const { caller, row, current } = access;
  if (!current.has(row.leadTeamId))
    return { refusal: { problem: "forbidden" } };
  const rows =
    archived === !!row.archivedAt
      ? [row]
      : await tx
          .update(outcome)
          .set({
            archivedAt: archived ? now : null,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(eq(outcome.id, id))
          .returning();
  return { result: one(await withTotals(tx, caller, rows, now)), events: [] };
}

export async function updateOutcome(
  tx: Transaction,
  authenticated: Caller,
  id: OutcomeId,
  patch: UpdateOutcome,
  expectedVersion: number | null,
  now: Date,
): Promise<Refusable<Outcome | null, EditRefusal>> {
  const { teamIds, ...fields } = patch;
  const requested = teamIds && new Set(teamIds);
  const access = await lockOutcomeWrite(tx, authenticated, {
    id,
    requested,
    leadTeamId: fields.leadTeamId,
    leadId: fields.leadId,
  });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const { caller, row, current, original } = access;
  if (expectedVersion !== null && expectedVersion !== row.version) {
    return {
      refusal: { problem: "precondition-failed", version: row.version },
    };
  }
  if (row.archivedAt) return { refusal: { problem: "outcome-archived" } };
  if (
    fields.leadTeamId &&
    (!current.has(row.leadTeamId) || !access.canNameLeadTeam)
  ) {
    return { refusal: { problem: "forbidden" } };
  }
  if (!access.canNameRequested) return { refusal: { problem: "not-found" } };
  const removed =
    original && requested
      ? original.difference(requested).intersection(current)
      : new Set<ProjectId>();
  const added =
    requested && original
      ? requested.difference(original).difference(current)
      : new Set<ProjectId>();
  const next = current.difference(removed).union(added);
  if (
    (fields.leadTeamId && !next.has(fields.leadTeamId)) ||
    (!fields.leadTeamId && removed.has(row.leadTeamId))
  ) {
    return { refusal: { problem: "lead-team-required" } };
  }
  if (fields.leadId && access.leadTeams.isDisjointFrom(next))
    return { refusal: { problem: "actor-not-member" } };
  const startOn = fields.startOn === undefined ? row.startOn : fields.startOn;
  if (fields.state === "started" && row.state !== "started" && !startOn) {
    fields.startOn = now.toISOString().slice(0, 10);
  }
  const refusal = datesInvalid({
    startOn: fields.startOn ?? startOn,
    targetOn: fields.targetOn === undefined ? row.targetOn : fields.targetOn,
  });
  if (refusal) return { refusal };
  if (removed.size) {
    const conflict = await removalConflict(tx, id, removed);
    if (conflict)
      return { refusal: { problem: "outcome-team-has-tasks", ...conflict } };
  }
  await addTeams(tx, id, added);
  const changed =
    added.size > 0 ||
    removed.size > 0 ||
    Object.entries(fields).some(
      ([key, value]) => row[key as keyof Row] !== value,
    );
  const rows = changed
    ? await tx
        .update(outcome)
        .set({ ...fields, version: row.version + 1, updatedAt: now })
        .where(eq(outcome.id, id))
        .returning()
    : [row];
  if (removed.size)
    await tx
      .delete(outcomeTeam)
      .where(
        and(
          eq(outcomeTeam.outcomeId, id),
          inArray(outcomeTeam.teamId, [...removed]),
        ),
      );
  if (!next.size) return { result: null, events: [] };
  return { result: one(await withTotals(tx, caller, rows, now)), events: [] };
}
