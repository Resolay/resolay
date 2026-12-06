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

function withNode(
  nodes: readonly GraphNode[],
  node: GraphNode,
): readonly GraphNode[] {
  return nodes.map((other) => (other.id === node.id ? node : other));
}

function everyResolved(nodes: readonly GraphNode[]): ResolvedTask[] | null {
  const resolved = nodes.flatMap(({ id, identifier, statusType }) =>
    isResolved(statusType) ? [{ id, identifier, statusType }] : [],
  );
  return resolved.length === nodes.length ? resolved : null;
}

export function childrenResolvedBy(
  child: GraphNode,
  parent: ParentNode,
): { task: Task; children: ResolvedTask[] } | null {
  const children = withNode(parent.children, child);
  const resolved = everyResolved(children);
  return (
    resolved && {
      task: { ...parent.task, childCounts: countChildren(children) },
      children: resolved,
    }
  );
}
