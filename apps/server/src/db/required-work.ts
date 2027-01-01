import {
  type InitiativeId,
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
  project,
  requiredTask,
  status,
  task,
} from "./schema.ts";
import { visibleTo } from "./tasks.ts";

function visibleWork(
  tx: Transaction,
  caller: Caller,
  ofParent: SQL,
  visibleLinks: readonly { outcomeId: OutcomeId; linked: boolean }[],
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

export function listInitiativeTasks(
  db: Database,
  authenticated: Caller,
  id: InitiativeId,
  selection: RequiredWorkSelection,
): Promise<RequiredWorkPage | null> {
  return db.transaction(async (tx) => {
    const caller = await callerInSnapshot(tx, authenticated);
    if (!caller) return null;
    const links = await tx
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
    const ofInitiative = eq(requiredTask.initiativeId, id);
    const rows = await visibleWork(tx, caller, ofInitiative, links);
    return requiredWorkPage(rows, selection);
  }, readSnapshot);
}
