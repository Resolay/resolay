import {
  type InitiativeId,
  InitiativeTask,
  type OutcomeId,
  type ProjectId,
  type TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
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
  outcome,
  outcomeTeam,
  project,
  requiredTask,
  scopeDecision,
  status,
  task,
} from "./schema.ts";
import { lockTaskRows, visibleTo } from "./tasks.ts";

export const staleTask = {
  problem: "precondition-failed",
  title: "The task or its place in the initiative changed since the etag",
} as const;

type Refusal =
  | typeof staleTask
  | {
      problem:
        | "not-found"
        | "initiative-withdrawn"
        | "outcome-archived"
        | "task-archived";
    };

async function visibleTask(
  tx: Transaction,
  caller: Caller,
  id: InitiativeId,
  taskId: TaskId,
) {
  const inScope = sql<boolean>`exists (select from ${initiativeOutcome} link where link.initiative_id = ${initiative.id} and link.outcome_id = ${task.outcomeId} and link.linked)`;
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
      homeOutcomeId: initiative.homeOutcomeId,
      withdrawn: initiative.withdrawn,
      placeTeamId,
      placeOutcomeId,
    })
    .from(initiative)
    .innerJoin(task, eq(task.id, taskId))
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .leftJoin(
      requiredTask,
      and(
        eq(requiredTask.initiativeId, initiative.id),
        eq(requiredTask.taskId, task.id),
      ),
    )
    .where(
      and(
        eq(initiative.id, id),
        canReadOutcome(caller, initiative.homeOutcomeId),
        visibleTo(caller),
        sql`exists (select from ${initiativeOutcome} link where link.initiative_id = ${initiative.id} and link.outcome_id = ${placeOutcomeId})`,
        canReadOutcome(caller, placeOutcomeId),
        readsTeam(caller, placeTeamId),
      ),
    );
  if (!row) return null;
  const tag = await planningTags(tx);
  const { teamId, outcomeId, statusId, archived, origin, included } = row;
  const facts = [teamId, outcomeId, row.inScope, statusId, archived, origin];
  const own = JSON.stringify([...facts, included, row.ownDecisions]);
  return { ...row, etag: tag("initiative-task", id, row.id, own) };
}

export function findInitiativeTask(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
  taskId: TaskId,
): Promise<InitiativeTask | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    const found = caller && (await visibleTask(tx, caller, id, taskId));
    return found && InitiativeTask.parse(found);
  }, readSnapshot);
}

export async function saveInitiativeTask(
  tx: Transaction,
  authenticated: Caller,
  initiativeId: InitiativeId,
  taskId: TaskId,
  included: boolean,
  expectedTag: string,
): Promise<Refusable<{ id: TaskId }, Refusal>> {
  const missing = { refusal: { problem: "not-found" } } as const;
  const holding = await holdCallerRole(tx, authenticated);
  await lockActor(tx, holding.actor.id, "share");
  const caller = await callerInSnapshot(tx, holding);
  if (!caller) return missing;
  await lockTaskGraph(tx);
  const named = await visibleTask(tx, caller, initiativeId, taskId);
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
  const current = await visibleTask(tx, caller, initiativeId, taskId);
  if (!current || (included && !current.inScope)) return missing;
  if (current.etag !== expectedTag) return { refusal: staleTask };
  if (current.withdrawn)
    return { refusal: { problem: "initiative-withdrawn" } };
  if (projects.some(({ archivedAt }) => archivedAt))
    return { refusal: { problem: "outcome-archived" } };
  if (included && current.archived)
    return { refusal: { problem: "task-archived" } };
  const saved = { result: { id: taskId }, events: [] };
  if (included === current.included) return saved;
  const place = {
    lastTeamId: current.placeTeamId,
    lastOutcomeId: current.placeOutcomeId,
  };
  const { id: requiredTaskId, version } = one(
    await tx
      .insert(requiredTask)
      .values({ initiativeId, taskId, origin: "added", ...place })
      .onConflictDoUpdate({
        target: [requiredTask.initiativeId, requiredTask.taskId],
        targetWhere: isNotNull(requiredTask.initiativeId),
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
  return saved;
}
