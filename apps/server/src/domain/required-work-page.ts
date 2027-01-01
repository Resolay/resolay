import {
  type OutcomeId,
  type ProjectId,
  type RequiredWorkBucket,
  RequiredWorkCounts,
  type RequiredWorkPage,
  RequiredWorkReviewReason,
  type RequiredWorkTask,
  type StatusType,
  type TaskId,
  visibleWorkNotice,
} from "@resolay/schema";
import { pageOf } from "../http/pagination.ts";
import { isResolved } from "./graph.ts";
import { initiativeProgress } from "./initiative-progress.ts";

export type VisibleRequiredWork = Omit<RequiredWorkTask, "reviewReasons"> & {
  outsideScope: boolean;
  archived: boolean;
};

export type RequiredWorkSelection = {
  bucket: RequiredWorkBucket;
  teamId?: ProjectId | undefined;
  outcomeId?: OutcomeId | undefined;
  limit: number;
  after: string | null;
};

export function requiredWorkPage(
  visible: readonly VisibleRequiredWork[],
  { bucket, teamId, outcomeId, limit, after }: RequiredWorkSelection,
): RequiredWorkPage {
  const rows = visible
    .map(({ outsideScope, archived, ...row }) => ({
      ...row,
      reviewReasons: RequiredWorkReviewReason.options.filter(
        (reason) =>
          row.included &&
          (reason === "outsideScope"
            ? outsideScope
            : archived && !isResolved(row.statusType)),
      ),
    }))
    .sort((a, b) => (a.id < b.id ? 1 : -1));
  const ids = (keep: (task: RequiredWorkTask) => boolean) =>
    rows.filter(keep).map(({ id }) => id);
  const statuses = new Map<TaskId, StatusType>(
    rows.map((task) => [task.id, task.statusType]),
  );
  if (statuses.size !== rows.length)
    throw new Error("Required work rows repeat a task.");
  const progress = (left: (task: RequiredWorkTask) => boolean) =>
    initiativeProgress(
      {
        initialTaskIds: ids((task) => task.origin === "initial"),
        addedTaskIds: ids((task) => task.origin === "added"),
        excludedTaskIds: ids(left),
      },
      statuses,
    );
  const planned = progress((task) => !task.included);
  const eligible = progress(
    (task) => !task.included || task.reviewReasons.length > 0,
  );
  const kept = new Set(eligible.taskIds);
  const open = new Set([
    ...eligible.unfinishedTaskIds,
    ...eligible.canceledTaskIds,
  ]);
  const members: Record<RequiredWorkBucket, readonly TaskId[]> = {
    initial: planned.initialTaskIds,
    added: planned.addedTaskIds,
    excluded: planned.excludedTaskIds,
    required: planned.taskIds,
    eligible: eligible.taskIds,
    needsReview: planned.taskIds.filter((id) => !kept.has(id)),
    completed: eligible.taskIds.filter((id) => !open.has(id)),
    remaining: eligible.unfinishedTaskIds,
    canceled: eligible.canceledTaskIds,
  };
  const counts = RequiredWorkCounts.parse(
    Object.fromEntries(
      Object.entries(members).map(([name, taskIds]) => [name, taskIds.length]),
    ),
  );
  const selected = new Set(members[bucket]);
  const start = after?.toLowerCase();
  const rest = rows.filter(
    (task) =>
      selected.has(task.id) &&
      (!teamId || task.teamId === teamId) &&
      (!outcomeId || task.outcomeId === outcomeId) &&
      (!start || task.id < start),
  );
  return {
    ...pageOf(rest, limit, (task) => task),
    notice: visibleWorkNotice,
    counts,
    completion: eligible.progress,
  };
}
