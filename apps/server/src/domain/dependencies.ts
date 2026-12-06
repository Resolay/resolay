import type { Dependency, DependencyId, TaskIdentifier } from "@resolay/schema";
import { type NewEvent, newEvent } from "../events/log.ts";
import {
  type Dependent,
  type GraphNode,
  unblockedByUnlinking,
} from "./graph.ts";
import type { Writer } from "./tasks.ts";

export type DependencyRefusal =
  | { problem: "dependency-on-itself" }
  | { problem: "dependency-cycle"; cycle: TaskIdentifier[] };

export type DependencyWrite = {
  dependency: Dependency;
  created: boolean;
  events: NewEvent[];
};

export function addDependency(
  blocker: GraphNode,
  blocked: Dependent,
  existing: Dependency | null,
  cycle: readonly TaskIdentifier[] | null,
  draft: { id: DependencyId; at: string },
  by: Writer,
): DependencyWrite | DependencyRefusal {
  if (blocker.id === blocked.task.id) {
    return { problem: "dependency-on-itself" };
  }
  if (existing) return { dependency: existing, created: false, events: [] };
  if (cycle) return { problem: "dependency-cycle", cycle: [...cycle] };
  const dependency: Dependency = {
    id: draft.id,
    blockerId: blocker.id,
    blockedId: blocked.task.id,
    createdById: by.id,
    createdAt: draft.at,
  };
  return {
    dependency,
    created: true,
    events: [
      newEvent(
        "dependency.created",
        by,
        { type: "dependency", id: dependency.id },
        { object: dependency },
        blocked.task.projectId,
        blocked.task.id,
      ),
    ],
  };
}

export function removeDependency(
  existing: Dependency | null,
  blocker: GraphNode,
  blocked: Dependent,
  by: Writer,
): NewEvent[] {
  if (!existing) return [];
  const { task } = blocked;
  const blockers = unblockedByUnlinking(blocker, blocked);
  return [
    newEvent(
      "dependency.deleted",
      by,
      { type: "dependency", id: existing.id },
      { object: existing },
      task.projectId,
      task.id,
    ),
    ...(blockers
      ? [
          newEvent(
            "task.unblocked",
            by,
            { type: "task", id: task.id },
            { object: { ...task, isBlocked: false }, blockers },
            task.projectId,
            task.id,
          ),
        ]
      : []),
  ];
}
