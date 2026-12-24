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
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { actsAsWorkspaceAdmin, type Reader } from "../auth/scopes.ts";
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
import { lockActor, lockTaskGraph } from "./locks.ts";
import { projectFor, projectKeyIs, reachesEveryTeam } from "./projects.ts";
import {
  outcome,
  outcomeTeam,
  project,
  projectMember,
  status,
  task,
} from "./schema.ts";
import { findUser } from "./users.ts";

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
  const actor =
    kind === "human" ? await findUser(tx, id) : await findAgent(tx, id);
  if (!actor || actor.deactivatedAt) return null;
  return { ...caller, actor };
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

function visibleTeams(
  db: Queryable,
  caller: Caller,
  column: typeof outcomeTeam.teamId | typeof project.id,
  mode: "read" | "lock" = "read",
) {
  const membership = db
    .select({ id: projectMember.projectId })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.actorId, caller.actor.id),
        eq(projectMember.projectId, column),
      ),
    );
  return or(
    reachesEveryTeam(caller),
    exists(mode === "lock" ? membership.for("key share") : membership),
  );
}

async function withTotals(
  db: Transaction,
  caller: Caller,
  rows: Row[],
): Promise<Outcome[]> {
  if (!rows.length) return [];
  const grouped = await db
    .select({
      outcomeId: outcomeTeam.outcomeId,
      id: project.id,
      key: project.key,
      name: project.name,
      type: status.type,
      total: count(task.id),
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
        visibleTeams(db, caller, outcomeTeam.teamId),
      ),
    )
    .groupBy(outcomeTeam.outcomeId, project.id, status.type)
    .orderBy(asc(project.id));

  const teamsByOutcome = new Map<OutcomeId, Map<ProjectId, OutcomeTeam>>();
  for (const { outcomeId, id, key, name, type, total } of grouped) {
    const teams =
      teamsByOutcome.get(outcomeId) ?? new Map<ProjectId, OutcomeTeam>();
    const team = teams.get(id) ?? {
      id,
      key: ProjectKey.parse(key),
      name,
      taskCounts: { ...zero },
      progress: null,
    };
    if (type) team.taskCounts[type] = total;
    teams.set(id, team);
    teamsByOutcome.set(outcomeId, teams);
  }
  return rows.map((row) => {
    const visible = teamsByOutcome.get(row.id);
    const teams = Array.from(visible?.values() ?? []);
    const taskCounts = { ...zero };
    for (const team of teams) {
      team.progress = progress(team.taskCounts);
      for (const type of StatusType.options)
        taskCounts[type] += team.taskCounts[type];
    }
    return Outcome.parse({
      ...row,
      leadTeamId: visible?.has(row.leadTeamId) ? row.leadTeamId : null,
      teams,
      taskCounts,
      progress: progress(taskCounts),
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
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const rows = await tx.select().from(outcome).where(eq(outcome.id, id));
    const [result] = await withTotals(tx, caller, rows);
    return result?.teams.length ? result : null;
  }, readSnapshot);
}

export function listOutcomes(
  db: Database,
  authenticated: Caller,
  query: OutcomeListQuery,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return { problem: "not-found" } as const;
    return outcomePage(tx, caller, query);
  }, readSnapshot);
}

async function outcomePage(
  db: Transaction,
  caller: Caller,
  query: OutcomeListQuery,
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
    if (
      "problem" in lookup ||
      (!lookup.found.myRole && !actsAsWorkspaceAdmin(caller))
    )
      return { problem: "not-found" } as const;
    teamId = lookup.found.row.id;
  }
  const participating = db
    .select({ id: outcomeTeam.outcomeId })
    .from(outcomeTeam)
    .where(
      and(
        visibleTeams(db, caller, outcomeTeam.teamId),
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
  const data = await withTotals(db, caller, page.data);
  return {
    data: data.filter((item) => item.teams.length),
    nextCursor: page.nextCursor,
  };
}

async function canNameTeams(
  tx: Transaction,
  caller: Caller,
  ids: Set<ProjectId>,
  mode: "read" | "lock",
) {
  const rows = await tx
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        inArray(project.id, [...ids]),
        visibleTeams(tx, caller, project.id, mode),
      ),
    );
  return rows.length === ids.size;
}

async function lockLeadMemberships(
  tx: Transaction,
  id: ActorId,
  teams: Set<ProjectId>,
) {
  const members = await tx
    .select({ teamId: projectMember.projectId })
    .from(projectMember)
    .where(
      and(
        eq(projectMember.actorId, id),
        inArray(projectMember.projectId, [...teams]),
      ),
    )
    .orderBy(projectMember.projectId)
    .for("share");
  return new Set(members.map(({ teamId }) => teamId));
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
    result: one(await withTotals(tx, access.caller, created)),
    events: [],
  };
}

export async function participatingTeams(
  tx: Queryable,
  caller: Caller,
  id: OutcomeId,
  mode: "read" | "lock",
) {
  const rows = await tx
    .select({ id: outcomeTeam.teamId })
    .from(outcomeTeam)
    .where(
      and(
        eq(outcomeTeam.outcomeId, id),
        visibleTeams(tx, caller, outcomeTeam.teamId, mode),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export async function canReplayOutcome(
  db: Database,
  authenticated: Caller,
  created: Outcome,
) {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return false;
    if (actsAsWorkspaceAdmin(caller)) return true;
    const visible = await participatingTeams(tx, caller, created.id, "read");
    if (!visible.size) return false;
    return canNameTeams(
      tx,
      caller,
      new Set(created.teams.map((team) => team.id)),
      "read",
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

async function lockOutcomeWrite(
  tx: Transaction,
  authenticated: Caller,
  {
    id,
    requested,
    leadTeamId,
    leadId,
  }: {
    id?: OutcomeId;
    requested?: Set<ProjectId> | undefined;
    leadTeamId?: ProjectId | undefined;
    leadId?: ActorId | null | undefined;
  },
) {
  const actorIds = new Set([authenticated.actor.id]);
  if (leadId) actorIds.add(leadId);
  let leadActive = false;
  for (const actorId of [...actorIds].sort()) {
    const locked = await lockActor(tx, actorId, "share");
    if (actorId === leadId) leadActive = locked?.deactivatedAt === null;
  }
  const caller = await callerInSnapshot(tx, authenticated);
  if (!caller) return null;

  const original =
    id && requested && (await participatingTeams(tx, caller, id, "read"));
  await lockTaskGraph(tx);

  const current = id
    ? await participatingTeams(tx, caller, id, "lock")
    : new Set<ProjectId>();
  if (id && !current.size) return null;
  const canNameRequested =
    !requested || (await canNameTeams(tx, caller, requested, "lock"));
  const canNameLeadTeam =
    !leadTeamId ||
    (await canNameTeams(tx, caller, new Set([leadTeamId]), "lock"));
  const leadTeams =
    leadId && leadActive && canNameRequested
      ? await lockLeadMemberships(
          tx,
          leadId,
          requested ? current.union(requested) : current,
        )
      : new Set<ProjectId>();

  const [row] = id
    ? await tx.select().from(outcome).where(eq(outcome.id, id)).for("update")
    : [];
  return {
    caller,
    original,
    current,
    canNameRequested,
    canNameLeadTeam,
    leadTeams,
    row,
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
  return { result: one(await withTotals(tx, caller, rows)), events: [] };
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
  return { result: one(await withTotals(tx, caller, rows)), events: [] };
}
