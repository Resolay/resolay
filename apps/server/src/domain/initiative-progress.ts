import type { StatusType, TaskId } from "@resolay/schema";
import { isResolved } from "./graph.ts";

export type ProgressGroup = {
  initialTaskIds: readonly TaskId[];
  addedTaskIds: readonly TaskId[];
  excludedTaskIds: readonly TaskId[];
};

export function initiativeProgress(
  groups: readonly ProgressGroup[],
  visibleStatuses: ReadonlyMap<TaskId, StatusType>,
) {
  const initial = new Set<TaskId>();
  const added = new Set<TaskId>();
  const current = new Map<TaskId, StatusType>();
  for (const group of groups) {
    const excluded = new Set(group.excludedTaskIds);
    function collect(ids: readonly TaskId[], scope: Set<TaskId>) {
      for (const id of ids) {
        const status = visibleStatuses.get(id);
        if (!status) continue;
        scope.add(id);
        if (!excluded.has(id)) current.set(id, status);
      }
    }
    collect(group.initialTaskIds, initial);
    collect(group.addedTaskIds, added);
  }

  const resolved = { completed: 0, canceled: 0 };
  const unfinishedTaskIds: TaskId[] = [];
  for (const [id, status] of current) {
    if (isResolved(status)) resolved[status] += 1;
    else unfinishedTaskIds.push(id);
  }
  return {
    initialTaskIds: [...initial],
    addedTaskIds: [...added.difference(initial)],
    excludedTaskIds: [...initial.union(added).difference(current)],
    taskIds: [...current.keys()],
    unfinishedTaskIds,
    ...resolved,
  };
}
