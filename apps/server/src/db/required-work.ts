import {
  type InitiativeId,
  type MilestoneId,
  type OutcomeId,
  type RequiredWorkPage,
  TaskIdentifier,
} from "@resolay/schema";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import {
  type RequiredWorkSelection,
  requiredWorkPage,
  type VisibleRequiredWork,
} from "../domain/required-work-page.ts";
import type { Caller } from "../http/caller.ts";
import { type Database, readSnapshot, type Transaction } from "./client.ts";
import { canReadOutcome } from "./outcome-visibility.ts";
import { callerInSnapshot } from "./outcomes.ts";
import { readsTeam } from "./projects.ts";
import {
  initiative,
  initiativeOutcome,
  milestone,
  project,
  requiredTask,
  status,
  task,
} from "./schema.ts";
import { visibleTo } from "./tasks.ts";

type Link = { outcomeId: OutcomeId; linked: boolean };

function visibleWork(
  tx: Transaction,
  caller: Caller,
  ofParent: SQL,
  visibleLinks: readonly Link[],
): Promise<VisibleRequiredWork[]> {
  const everLinked = visibleLinks.map(({ outcomeId }) => outcomeId);
  const linked = visibleLinks.flatMap((link) =>
    link.linked ? [link.outcomeId] : [],
  );
  const inScope = sql<boolean>`coalesce(${inArray(task.outcomeId, linked)}, false)`;
  return tx
    .select({
      id: task.id,
      identifier: sql`${project.key} || '-' || ${task.number}`.mapWith(
        TaskIdentifier.parse,
      ),
      title: task.title,
      statusId: task.statusId,
      assigneeId: task.assigneeId,
      delegateId: task.delegateId,
      teamId: task.projectId,
      outcomeId: task.outcomeId,
      statusType: status.type,
      origin: requiredTask.origin,
      included: requiredTask.included,
      outsideScope: sql<boolean>`not ${inScope}`,
      archived: sql<boolean>`${task.archivedAt} is not null`,
    })
    .from(requiredTask)
    .innerJoin(task, eq(task.id, requiredTask.taskId))
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .where(
      and(
        ofParent,
        visibleTo(caller),
        or(
          inScope,
          and(
            inArray(requiredTask.lastOutcomeId, everLinked),
            readsTeam(caller, requiredTask.lastTeamId),
          ),
        ),
      ),
    );
}

function requiredWork(
  db: Database,
  authenticated: Caller,
  ofParent: SQL,
  linksSeenBy: (tx: Transaction, caller: Caller) => PromiseLike<Link[]>,
  selection: RequiredWorkSelection,
): Promise<RequiredWorkPage | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const links = await linksSeenBy(tx, caller);
    const { teamId, outcomeId } = selection;
    const isLinked = links.some(
      (link) => link.linked && link.outcomeId === outcomeId,
    );
    if (!links.length || (outcomeId && !isLinked)) return null;
    if (teamId) {
      const [team] = await tx
        .select({ id: project.id })
        .from(project)
        .where(and(eq(project.id, teamId), readsTeam(caller, project.id)));
      if (!team) return null;
    }
    const rows = await visibleWork(tx, caller, ofParent, links);
    return requiredWorkPage(rows, selection);
  }, readSnapshot);
}

export function listInitiativeTasks(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
  selection: RequiredWorkSelection,
): Promise<RequiredWorkPage | null> {
  const links = (tx: Transaction, caller: Caller) =>
    tx
      .select({
        outcomeId: initiativeOutcome.outcomeId,
        linked: initiativeOutcome.linked,
      })
      .from(initiative)
      .innerJoin(
        initiativeOutcome,
        eq(initiativeOutcome.initiativeId, initiative.id),
      )
      .where(
        and(
          eq(initiative.id, id),
          canReadOutcome(caller, initiative.homeOutcomeId),
          canReadOutcome(caller, initiativeOutcome.outcomeId),
        ),
      );
  const ofInitiative = eq(requiredTask.initiativeId, id);
  return requiredWork(db, authenticated, ofInitiative, links, selection);
}

export function listMilestoneTasks(
  db: Database,
  authenticated: Caller,
  id: MilestoneId,
  selection: RequiredWorkSelection,
): Promise<RequiredWorkPage | null> {
  const links = (tx: Transaction, caller: Caller) =>
    tx
      .select({
        outcomeId: milestone.outcomeId,
        linked: sql<boolean>`true`,
      })
      .from(milestone)
      .where(
        and(eq(milestone.id, id), canReadOutcome(caller, milestone.outcomeId)),
      );
  const ofMilestone = eq(requiredTask.milestoneId, id);
  return requiredWork(db, authenticated, ofMilestone, links, selection);
}
