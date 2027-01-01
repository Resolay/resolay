import type { ActorId, OutcomeId, ProjectId, TaskId } from "@resolay/schema";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Transaction } from "./client.ts";
import { requiredTask, scopeDecision, task } from "./schema.ts";

type SelectedTask = {
  taskId: TaskId;
  lastTeamId: ProjectId;
  archivedAt: Date | null;
};

export async function holdSelectedTasks(
  tx: Transaction,
  outcomeId: OutcomeId,
  teams: ReadonlySet<ProjectId>,
  taskIds: readonly TaskId[],
): Promise<SelectedTask[] | null> {
  const selected = [...new Set(taskIds)];
  const tasks = await tx
    .select({
      taskId: task.id,
      lastTeamId: task.projectId,
      archivedAt: task.archivedAt,
    })
    .from(task)
    .where(
      and(
        inArray(task.id, selected),
        eq(task.outcomeId, outcomeId),
        inArray(task.projectId, [...teams]),
      ),
    )
    .orderBy(asc(task.id))
    .for("share");
  return tasks.length === selected.length ? tasks : null;
}

export async function requireSelectedTasks(
  tx: Transaction,
  parent: { initiativeId: string } | { milestoneId: string },
  outcomeId: OutcomeId,
  tasks: readonly SelectedTask[],
  actorId: ActorId,
): Promise<void> {
  const required = await tx
    .insert(requiredTask)
    .values(
      tasks.map(({ taskId, lastTeamId }) => ({
        ...parent,
        outcomeId: "milestoneId" in parent ? outcomeId : null,
        taskId,
        origin: "initial" as const,
        lastTeamId,
        lastOutcomeId: outcomeId,
      })),
    )
    .returning({ requiredTaskId: requiredTask.id });
  await tx.insert(scopeDecision).values(
    required.map(({ requiredTaskId }) => ({
      requiredTaskId,
      version: 1,
      action: "initial" as const,
      actorId,
    })),
  );
}
