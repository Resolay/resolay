import type { StatusType, TaskId } from "@resolay/schema";
import { isResolved } from "./graph.ts";

export type ProgressScope = {
  initialTaskIds: readonly TaskId[];
  addedTaskIds: readonly TaskId[];
  excludedTaskIds: readonly TaskId[];
};

export function initiativeProgress(
  scope: ProgressScope,
  visibleStatuses: ReadonlyMap<TaskId, StatusType>,
) {
  const initial = new Set(scope.initialTaskIds);
  const excluded = new Set(scope.excludedTaskIds);
  const initialTaskIds: TaskId[] = [];
  const addedTaskIds: TaskId[] = [];
  const excludedTaskIds: TaskId[] = [];
  const taskIds: TaskId[] = [];
  const unfinishedTaskIds: TaskId[] = [];
  const canceledTaskIds: TaskId[] = [];
  let completed = 0;
  for (const id of new Set([...initial, ...scope.addedTaskIds])) {
    const status = visibleStatuses.get(id);
    if (!status) continue;
    if (initial.has(id)) initialTaskIds.push(id);
    else addedTaskIds.push(id);
    if (excluded.has(id)) {
      excludedTaskIds.push(id);
      continue;
    }
    taskIds.push(id);
    if (!isResolved(status)) unfinishedTaskIds.push(id);
    else if (status === "canceled") canceledTaskIds.push(id);
    else completed += 1;
  }
  const total = completed + unfinishedTaskIds.length;
  return {
    initialTaskIds,
    addedTaskIds,
    excludedTaskIds,
    taskIds,
    unfinishedTaskIds,
    canceledTaskIds,
    completed,
    progress: total === 0 ? null : completed / total,
  };
}
