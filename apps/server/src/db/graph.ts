import {
  type GraphEdge,
  type GraphEdgeKind,
  graphNodeCap,
  type TaskGraph,
  type TaskGraphQuery,
  type TaskId,
  TaskIdentifier,
  type TaskSummary,
  type User,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { topologicalOrder } from "../domain/graph.ts";
import type { Queryable } from "./client.ts";
import { dependency, project, status, task } from "./schema.ts";
import { isBlockedColumn, visibleTo } from "./tasks.ts";

type Way = "up" | "down";

function stepsOf(
  db: Queryable,
  way: Way,
  kind: GraphEdgeKind,
  from: readonly TaskId[],
) {
  const ids = [...from];
  if (kind === "parent") {
    return way === "up"
      ? db
          .select({ id: task.parentId })
          .from(task)
          .where(and(inArray(task.id, ids), isNotNull(task.parentId)))
      : db
          .select({ id: task.id })
          .from(task)
          .where(inArray(task.parentId, ids));
  }
  return way === "up"
    ? db
        .select({ id: dependency.blockerId })
        .from(dependency)
        .where(inArray(dependency.blockedId, ids))
    : db
        .select({ id: dependency.blockedId })
        .from(dependency)
        .where(inArray(dependency.blockerId, ids));
}

async function visibleNeighbors(
  db: Queryable,
  user: User,
  way: Way,
  kinds: readonly GraphEdgeKind[],
  from: readonly TaskId[],
): Promise<TaskId[]> {
  if (from.length === 0) return [];
  const found = new Set<TaskId>();
  for (const kind of kinds) {
    for (const { id } of await stepsOf(db, way, kind, from)) {
      if (id !== null) found.add(id);
    }
  }
  if (found.size === 0) return [];
  const visible = await db
    .select({ id: task.id })
    .from(task)
    .where(and(inArray(task.id, [...found]), visibleTo(user)))
    .orderBy(asc(task.id));
  return visible.map((row) => row.id);
}

async function walk(
  db: Queryable,
  user: User,
  rootId: TaskId,
  { direction, depth, edges }: TaskGraphQuery,
): Promise<{ reached: TaskId[]; truncated: boolean }> {
  const reached = new Set<TaskId>([rootId]);
  const seen = { up: new Set<TaskId>(), down: new Set<TaskId>() };
  const frontier: Record<Way, TaskId[]> = {
    up: direction === "down" ? [] : [rootId],
    down: direction === "up" ? [] : [rootId],
  };
  let truncated = false;
  for (
    let level = 1;
    level <= (depth ?? graphNodeCap) &&
    frontier.up.length + frontier.down.length > 0;
    level += 1
  ) {
    for (const way of ["up", "down"] as const) {
      for (const id of frontier[way]) seen[way].add(id);
      const next = await visibleNeighbors(db, user, way, edges, frontier[way]);
      frontier[way] = next.filter((id) => {
        if (seen[way].has(id)) return false;
        if (!reached.has(id) && reached.size >= graphNodeCap) {
          truncated = true;
          return false;
        }
        reached.add(id);
        return true;
      });
    }
  }
  return { reached: [...reached], truncated };
}

async function summaries(
  db: Queryable,
  ids: readonly TaskId[],
): Promise<Map<TaskId, TaskSummary>> {
  const rows = await db
    .select({
      id: task.id,
      key: project.key,
      number: task.number,
      title: task.title,
      statusType: status.type,
      assigneeId: task.assigneeId,
      delegateId: task.delegateId,
      holderId: task.holderId,
      isBlocked: isBlockedColumn,
      parentId: task.parentId,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .where(inArray(task.id, [...ids]));
  return new Map(
    rows.map(({ key, number, ...row }) => [
      row.id,
      { ...row, identifier: TaskIdentifier.parse(`${key}-${number}`) },
    ]),
  );
}

async function edgesAmong(
  db: Queryable,
  ids: readonly TaskId[],
  kinds: readonly GraphEdgeKind[],
): Promise<GraphEdge[]> {
  const among = [...ids];
  const edges: GraphEdge[] = [];
  if (kinds.includes("parent")) {
    const children = await db
      .select({ id: task.id, parentId: task.parentId })
      .from(task)
      .where(and(inArray(task.id, among), inArray(task.parentId, among)))
      .orderBy(asc(task.parentId), asc(task.id));
    for (const { id, parentId } of children) {
      if (parentId !== null)
        edges.push({ from: parentId, to: id, kind: "parent" });
    }
  }
  if (kinds.includes("blocks")) {
    const blocks = await db
      .select({ from: dependency.blockerId, to: dependency.blockedId })
      .from(dependency)
      .where(
        and(
          inArray(dependency.blockerId, among),
          inArray(dependency.blockedId, among),
        ),
      )
      .orderBy(asc(dependency.blockerId), asc(dependency.blockedId));
    edges.push(...blocks.map((edge) => ({ ...edge, kind: "blocks" as const })));
  }
  return edges;
}

export async function graphAround(
  db: Queryable,
  user: User,
  rootId: TaskId,
  options: TaskGraphQuery,
): Promise<TaskGraph> {
  const { reached, truncated } = await walk(db, user, rootId, options);
  const nodes = await summaries(db, reached);
  const edges = await edgesAmong(db, reached, options.edges);
  const ordered =
    options.order === "topological"
      ? topologicalOrder(
          reached,
          edges.flatMap((edge) =>
            edge.kind === "blocks"
              ? [{ blockerId: edge.from, blockedId: edge.to }]
              : [],
          ),
        )
      : reached;
  return {
    nodes: ordered.flatMap((id) => {
      const node = nodes.get(id);
      return node ? [node] : [];
    }),
    edges,
    truncated,
  };
}
