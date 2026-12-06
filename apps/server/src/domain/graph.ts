import type {
  ChildCounts,
  ResolvedStatusType,
  ResolvedTask,
  StatusType,
  Task,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";

export type GraphNode = {
  id: TaskId;
  identifier: TaskIdentifier;
  statusType: StatusType;
};

export type ParentNode = { task: Task; children: readonly GraphNode[] };

export type Dependent = {
  task: Task;
  statusType: StatusType;
  blockers: readonly GraphNode[];
};

export type Edge = { blockerId: TaskId; blockedId: TaskId };

export function isResolved(type: StatusType): type is ResolvedStatusType {
  return type === "completed" || type === "canceled";
}

export function countChildren(children: readonly GraphNode[]): ChildCounts {
  const counts: ChildCounts = {
    triage: 0,
    backlog: 0,
    unstarted: 0,
    started: 0,
    completed: 0,
    canceled: 0,
  };
  for (const child of children) counts[child.statusType] += 1;
  return counts;
}

export const noChildren: ChildCounts = countChildren([]);

export function replaceNode(
  nodes: readonly GraphNode[],
  node: GraphNode,
): GraphNode[] {
  return nodes.map((other) => (other.id === node.id ? node : other));
}

export function everyResolved(
  nodes: readonly GraphNode[],
): ResolvedTask[] | null {
  const resolved = nodes.flatMap(({ id, identifier, statusType }) =>
    isResolved(statusType) ? [{ id, identifier, statusType }] : [],
  );
  return resolved.length === nodes.length ? resolved : null;
}

export function blockedState(
  statusType: StatusType,
  waitsOnBlocker: boolean,
): boolean {
  return !isResolved(statusType) && waitsOnBlocker;
}

export function unblockedByResolving(
  blocker: GraphNode,
  dependents: readonly Dependent[],
): { task: Task; blockers: ResolvedTask[] }[] {
  return dependents.flatMap((dependent) => {
    if (isResolved(dependent.statusType)) return [];
    const blockers = everyResolved(replaceNode(dependent.blockers, blocker));
    return blockers ? [{ task: dependent.task, blockers }] : [];
  });
}

export function unblockedByUnlinking(
  blocker: GraphNode,
  blocked: Dependent,
): ResolvedTask[] | null {
  if (isResolved(blocked.statusType) || isResolved(blocker.statusType)) {
    return null;
  }
  return everyResolved(
    blocked.blockers.filter((other) => other.id !== blocker.id),
  );
}

export function pathAlong(
  edges: readonly Edge[],
  from: TaskId,
  to: TaskId,
): TaskId[] | null {
  const dependents = Map.groupBy(edges, (edge) => edge.blockerId);
  const cameFrom = new Map<TaskId, TaskId | null>([[from, null]]);
  const queue: TaskId[] = [from];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (next === to) {
      const path: TaskId[] = [];
      for (let at: TaskId | null = next; at !== null; ) {
        path.unshift(at);
        at = cameFrom.get(at) ?? null;
      }
      return path;
    }
    for (const { blockedId } of dependents.get(next) ?? []) {
      if (!cameFrom.has(blockedId)) {
        cameFrom.set(blockedId, next);
        queue.push(blockedId);
      }
    }
  }
  return null;
}
