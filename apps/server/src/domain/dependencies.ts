import type {
  Dependency,
  DependencyId,
  HiddenTask,
  TaskChange,
  TaskChangeId,
  TaskChanges,
  TaskId,
  TaskIdentifier,
  TaskRef,
  UpdateTask,
} from "@resolay/schema";
import { type NewEvent, newEvent } from "../events/log.ts";
import {
  type Dependent,
  type Edge,
  type GraphNode,
  unblockedByUnlinking,
} from "./graph.ts";
import type { Writer } from "./tasks.ts";

export type CycleStep = TaskIdentifier | HiddenTask;

export type DependencyRefusal =
  | { problem: "dependency-on-itself" }
  | { problem: "dependency-cycle"; cycle: CycleStep[] };

export type DependencyWrite = {
  dependency: Dependency;
  created: boolean;
  events: NewEvent[];
};

type EdgeChange = "link" | "unlink";

const dependencyFields = {
  removeBlocks: { edit: "unlink", taskIs: "blocker" },
  removeBlockedBy: { edit: "unlink", taskIs: "blocked" },
  blocks: { edit: "link", taskIs: "blocker" },
  blockedBy: { edit: "link", taskIs: "blocked" },
} as const satisfies Record<
  string,
  { edit: EdgeChange; taskIs: "blocker" | "blocked" }
>;

export type DependencyField = keyof typeof dependencyFields;

export type DependencyEdits = Pick<UpdateTask, DependencyField>;

export type EdgeEdit = { edit: EdgeChange; blocked: TaskRef; blocker: TaskRef };

export function edgeEdits(
  taskId: TaskId,
  requested: DependencyEdits,
): EdgeEdit[] {
  return Object.entries(dependencyFields).flatMap(([field, { edit, taskIs }]) =>
    (requested[field as DependencyField] ?? []).map(
      (other): EdgeEdit =>
        taskIs === "blocker"
          ? { edit, blocker: taskId, blocked: other }
          : { edit, blocked: taskId, blocker: other },
    ),
  );
}

export function addDependency(
  blocker: GraphNode,
  blocked: Dependent,
  existing: Dependency | null,
  cycle: readonly CycleStep[] | null,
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

export type EdgeNeighbors = {
  blockersOfBlocked: readonly TaskId[];
  blockedByBlocker: readonly TaskId[];
};

export function dependencyHistory(
  edge: Edge,
  neighbors: EdgeNeighbors,
  edit: "link" | "unlink",
  by: Writer,
  draft: {
    at: string;
    blockedChange: TaskChangeId;
    blockerChange: TaskChangeId;
  },
): TaskChange[] {
  const listChange = (ids: readonly TaskId[], id: TaskId) => {
    const from = [...ids].sort();
    const to =
      edit === "link"
        ? [...new Set([...from, id])].sort()
        : from.filter((other) => other !== id);
    return { from, to };
  };
  const entry = (
    id: TaskChangeId,
    taskId: TaskId,
    changes: TaskChanges,
  ): TaskChange => ({
    id,
    taskId,
    actorId: by.id,
    createdAt: draft.at,
    changes,
    relay: false,
  });
  return [
    entry(draft.blockedChange, edge.blockedId, {
      blockerIds: listChange(neighbors.blockersOfBlocked, edge.blockerId),
    }),
    entry(draft.blockerChange, edge.blockerId, {
      blockingIds: listChange(neighbors.blockedByBlocker, edge.blockedId),
    }),
  ];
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
