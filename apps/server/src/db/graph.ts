import {
  type GraphEdge,
  type GraphEdgeKind,
  type GraphNode,
  graphNodeCap,
  type TaskGraph,
  type TaskGraphQuery,
  type TaskId,
  TaskIdentifier,
  type TaskSummary,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import { topologicalOrder } from "../domain/graph.ts";
import type { Queryable } from "./client.ts";
import { shownTaskOutcome } from "./outcome-visibility.ts";
import type { TeamReader } from "./projects.ts";
import {
  activeProject,
  dependency,
  project,
  status,
  task,
  taskRelation,
} from "./schema.ts";
import {
  isBlockedColumn,
  isWaitingColumn,
  readableBy,
  visibleTo,
} from "./tasks.ts";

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

type Neighbor = { id: TaskId; readable: boolean };

async function neighbors(
  db: Queryable,
  reader: Reader,
  way: Way,
  kinds: readonly GraphEdgeKind[],
  from: readonly TaskId[],
): Promise<Neighbor[]> {
  if (from.length === 0) return [];
  const found = new Set<TaskId>();
  for (const kind of kinds) {
    for (const { id } of await stepsOf(db, way, kind, from)) {
      if (id !== null) found.add(id);
    }
  }
  if (found.size === 0) return [];
  return db
    .select({
      id: task.id,
      readable: readableBy(reader),
    })
    .from(task)
    .where(inArray(task.id, [...found]))
    .orderBy(asc(task.id));
}

async function walk(
  db: Queryable,
  reader: Reader,
  rootId: TaskId,
  { direction, depth, edges }: TaskGraphQuery,
): Promise<{ ids: TaskId[]; truncated: boolean }> {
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
      const next = await neighbors(db, reader, way, edges, frontier[way]);
      frontier[way] = next.flatMap(({ id, readable }) => {
        if (seen[way].has(id)) return [];
        if (!reached.has(id) && reached.size >= graphNodeCap) {
          truncated = true;
          return [];
        }
        reached.add(id);
        return readable ? [id] : [];
      });
    }
  }
  return { ids: [...reached], truncated };
}

export async function summaries(
  db: Queryable,
  ids: readonly TaskId[],
  reader?: TeamReader,
  withWaiting = false,
): Promise<Map<TaskId, TaskSummary & { isWaiting?: boolean }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: task.id,
      projectId: task.projectId,
      outcomeId: reader ? shownTaskOutcome(db, reader) : task.outcomeId,
      key: project.key,
      number: task.number,
      title: task.title,
      statusType: status.type,
      ...(reader && { dueOn: task.dueOn }),
      assigneeId: task.assigneeId,
      delegateId: task.delegateId,
      holderId: task.holderId,
      isBlocked: isBlockedColumn,
      ...(withWaiting && { isWaiting: isWaitingColumn }),
      parentId: task.parentId,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(status, eq(status.id, task.statusId))
    .where(
      and(
        inArray(task.id, [...ids]),
        reader ? visibleTo(reader) : activeProject(),
      ),
    );
  return new Map(
    rows.map(({ key, number, ...row }) => [
      row.id,
      { ...row, identifier: TaskIdentifier.parse(`${key}-${number}`) },
    ]),
  );
}

export async function relatedTasksOf(
  db: Queryable,
  reader: TeamReader,
  id: TaskId,
): Promise<TaskSummary[]> {
  const links = await db
    .select({
      other: sql<TaskId>`case when ${taskRelation.taskA} = ${id} then ${taskRelation.taskB} else ${taskRelation.taskA} end`,
    })
    .from(taskRelation)
    .where(or(eq(taskRelation.taskA, id), eq(taskRelation.taskB, id)));
  if (links.length === 0) return [];
  const byId = await summaries(
    db,
    links.map((link) => link.other),
    reader,
  );
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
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
  caller: Reader,
  rootId: TaskId,
  options: TaskGraphQuery,
): Promise<TaskGraph> {
  const { ids, truncated } = await walk(db, caller, rootId, options);
  const nodes = await summaries(db, ids, caller);
  const edges = (await edgesAmong(db, ids, options.edges)).filter(
    (edge) => nodes.has(edge.from) || nodes.has(edge.to),
  );
  const ordered =
    options.order === "topological"
      ? topologicalOrder(
          ids,
          edges.flatMap((edge) =>
            edge.kind === "blocks"
              ? [{ blockerId: edge.from, blockedId: edge.to }]
              : [],
          ),
        )
      : ids;
  return {
    nodes: ordered.map(
      (id): GraphNode => nodes.get(id) ?? { id, hidden: true },
    ),
    edges,
    truncated,
  };
}
