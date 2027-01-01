import {
  InitiativeTask,
  type MilestoneId,
  type OutcomeId,
  type ProjectId,
  type TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import {
  type Database,
  one,
  readSnapshot,
  type Transaction,
} from "./client.ts";
import { holdTeams } from "./held-teams.ts";
import { holdCallerRole, lockActor, lockTaskGraph } from "./locks.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { planningTags } from "./planning-tag.ts";
import { readsTeam } from "./projects.ts";
import {
  initiative,
  initiativeOutcome,
  milestone,
  outcome,
  outcomeTeam,
  project,
  requiredTask,
  scopeDecision,
  status,
  task,
} from "./schema.ts";
import { lockTaskRows, visibleTo } from "./tasks.ts";

const ofMilestone = (outcomeId: SQLWrapper) =>
  sql<boolean>`${outcomeId} is not distinct from ${milestone.outcomeId}`;

const staleIn = (parent: "initiative" | "milestone") =>
  ({
    problem: "precondition-failed",
    title: `The task or its place in the ${parent} changed since the etag`,
  }) as const;

export const plans = {
  initiative: {
    tag: "initiative-task",
    table: initiative as PgTable,
    id: initiative.id,
    homeOutcomeId: sql<OutcomeId>`${initiative.homeOutcomeId}`,
    withdrawn: sql<boolean>`${initiative.withdrawn}`,
    parentId: requiredTask.initiativeId,
    inScope: sql<boolean>`exists (select from ${initiativeOutcome} link where link.initiative_id = ${initiative.id} and link.outcome_id = ${task.outcomeId} and link.linked)`,
    everInScope: (outcomeId: SQLWrapper) =>
      sql<boolean>`exists (select from ${initiativeOutcome} link where link.initiative_id = ${initiative.id} and link.outcome_id = ${outcomeId})`,
    heldElsewhere: sql<boolean>`false`,
    parentOf: (id: string, _home: OutcomeId) => ({ initiativeId: id }),
    stale: staleIn("initiative"),
  },
  milestone: {
    tag: "milestone-task",
    table: milestone as PgTable,
    id: milestone.id,
    homeOutcomeId: sql<OutcomeId>`${milestone.outcomeId}`,
    withdrawn: sql<boolean>`false`,
    parentId: requiredTask.milestoneId,
    inScope: ofMilestone(task.outcomeId),
    everInScope: ofMilestone,
    heldElsewhere: sql<boolean>`exists (select from ${requiredTask} held where held.outcome_id = ${milestone.outcomeId} and held.task_id = ${task.id} and held.milestone_id <> ${milestone.id} and held.included)`,
    parentOf: (milestoneId: string, outcomeId: OutcomeId) => ({
      milestoneId,
      outcomeId,
    }),
    stale: staleIn("milestone"),
  },
} as const;
type Plan = (typeof plans)[keyof typeof plans];

type Refusal =
  | Plan["stale"]
  | {
      problem:
        | "not-found"
        | "initiative-withdrawn"
        | "outcome-archived"
        | "task-archived"
        | "task-in-milestone"
        | "task-not-in-milestone";
    };

type SavePlannedTask = {
  included: boolean;
  from?: { milestoneId: MilestoneId; etag: string } | undefined;
};

async function visibleTask(
  tx: Transaction,
  caller: Caller,
  plan: Plan,
  id: string,
  taskId: TaskId,
) {
  const { inScope, homeOutcomeId, withdrawn, heldElsewhere } = plan;
  const placeTeamId = sql<ProjectId>`case when ${inScope} then ${task.projectId} else ${requiredTask.lastTeamId} end`;
  const placeOutcomeId = sql<OutcomeId>`case when ${inScope} then ${task.outcomeId} else ${requiredTask.lastOutcomeId} end`;
  const [row] = await tx
    .select({
      id: task.id,
      identifier: sql`${project.key} || '-' || ${task.number}`.mapWith(
        TaskIdentifier.parse,
      ),
      title: task.title,
      statusId: task.statusId,
      statusType: status.type,
      teamId: task.projectId,
      outcomeId: task.outcomeId,
      archived: sql<boolean>`${task.archivedAt} is not null`,
      inScope,
      origin: requiredTask.origin,
      included: sql<boolean>`coalesce(${requiredTask.included}, false)`,
      ownDecisions: tx.$count(
        scopeDecision,
        and(
          eq(scopeDecision.requiredTaskId, requiredTask.id),
          eq(scopeDecision.actorId, caller.actor.id),
        ),
      ),
      homeOutcomeId,
      withdrawn,
      heldElsewhere,
      placeTeamId,
      placeOutcomeId,
    })
    .from(plan.table)
    .innerJoin(task, eq(task.id, taskId))
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .leftJoin(
      requiredTask,
      and(eq(plan.parentId, plan.id), eq(requiredTask.taskId, task.id)),
    )
    .where(
      and(
        eq(plan.id, id),
        canReadOutcome(caller, homeOutcomeId),
        visibleTo(caller),
        plan.everInScope(placeOutcomeId),
        canReadOutcome(caller, placeOutcomeId),
        readsTeam(caller, placeTeamId),
      ),
    );
  if (!row) return null;
  const tag = await planningTags(tx);
  const { teamId, outcomeId, statusId, archived, origin, included } = row;
  const facts = [teamId, outcomeId, row.inScope, statusId, archived, origin];
  const own = JSON.stringify([...facts, included, row.ownDecisions]);
  return { ...row, etag: tag(plan.tag, id, row.id, own) };
}

export function findPlannedTask(
  db: Database,
  authenticated: Caller,
  plan: Plan,
  id: string,
  taskId: TaskId,
): Promise<InitiativeTask | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    const found = caller && (await visibleTask(tx, caller, plan, id, taskId));
    return found && InitiativeTask.parse(found);
  }, readSnapshot);
}

export async function savePlannedTask(
  tx: Transaction,
  authenticated: Caller,
  plan: Plan,
  id: string,
  taskId: TaskId,
  { included, from }: SavePlannedTask,
  expectedTag: string,
): Promise<Refusable<{ id: TaskId }, Refusal>> {
  const missing = { refusal: { problem: "not-found" } } as const;
  const holding = await holdCallerRole(tx, authenticated);
  await lockActor(tx, holding.actor.id, "share");
  const caller = await callerInSnapshot(tx, holding);
  if (!caller) return missing;
  await lockTaskGraph(tx);
  const named = await visibleTask(tx, caller, plan, id, taskId);
  if (!named) return missing;
  const outcomeIds = [named.homeOutcomeId, named.placeOutcomeId];
  const teams = await tx
    .select({ id: outcomeTeam.teamId })
    .from(outcomeTeam)
    .where(inArray(outcomeTeam.outcomeId, outcomeIds));
  await holdTeams(tx, caller, [
    named.teamId,
    named.placeTeamId,
    ...teams.map(({ id }) => id),
  ]);
  const projects = await tx
    .select({ archivedAt: outcome.archivedAt })
    .from(outcome)
    .where(inArray(outcome.id, outcomeIds))
    .orderBy(asc(outcome.id))
    .for("update");
  await lockTaskRows(tx, [taskId], "share");
  const current = await visibleTask(tx, caller, plan, id, taskId);
  if (!current || (included && !current.inScope)) return missing;
  const source =
    from && (await visibleTask(tx, caller, plan, from.milestoneId, taskId));
  if (from && source?.homeOutcomeId !== current.homeOutcomeId) return missing;
  if (current.etag !== expectedTag || source?.etag !== from?.etag)
    return { refusal: plan.stale };
  if (current.withdrawn)
    return { refusal: { problem: "initiative-withdrawn" } };
  if (projects.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "outcome-archived" } };
  if (included && current.archived)
    return { refusal: { problem: "task-archived" } };
  if (from && !source?.included)
    return { refusal: { problem: "task-not-in-milestone" } };
  if (included && !from && current.heldElsewhere)
    return { refusal: { problem: "task-in-milestone" } };
  const saved = { result: { id: taskId }, events: [] };
  if (included === current.included) return saved;
  const place = {
    lastTeamId: current.placeTeamId,
    lastOutcomeId: current.placeOutcomeId,
  };
  const decide = async (parentId: string, included: boolean) => {
    const parent = plan.parentOf(parentId, current.homeOutcomeId);
    const { id: requiredTaskId, version } = one(
      await tx
        .insert(requiredTask)
        .values({ ...parent, taskId, origin: "added", ...place })
        .onConflictDoUpdate({
          target: [plan.parentId, requiredTask.taskId],
          targetWhere: isNotNull(plan.parentId),
          set: {
            included,
            version: sql`${requiredTask.version} + 1`,
            ...place,
          },
        })
        .returning({ id: requiredTask.id, version: requiredTask.version }),
    );
    const change = included ? "restore" : "exclude";
    await tx.insert(scopeDecision).values({
      requiredTaskId,
      version,
      action: version === 1 ? "add" : change,
      actorId: caller.actor.id,
    });
  };
  if (from) await decide(from.milestoneId, false);
  await decide(id, included);
  return saved;
}
