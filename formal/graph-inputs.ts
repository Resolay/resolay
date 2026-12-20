import type { TaskId } from "@resolay/schema";
import { type Edge, pathAlong } from "../apps/server/src/domain/graph.ts";

export type Vertex = "alpha" | "beta" | "gamma";
export type Parent = Vertex | "none";
export const tasks = {
  alpha: "00000000-0000-7000-8000-000000000001" as TaskId,
  beta: "00000000-0000-7000-8000-000000000002" as TaskId,
  gamma: "00000000-0000-7000-8000-000000000003" as TaskId,
};
export const vertices = Object.keys(tasks) as Vertex[];
export function vertexOf(id: TaskId): Vertex {
  const vertex = vertices.find((name) => tasks[name] === id);
  if (!vertex) throw new Error(`Unexpected graph task ${id}`);
  return vertex;
}

export function blockingCycle(
  edges: Edge[],
  from: Vertex,
  to: Vertex,
): TaskId[] | null {
  const reachable = new Set<TaskId>([tasks[to]]);
  for (const id of reachable) {
    for (const edge of edges) {
      if (edge.blockerId === id) reachable.add(edge.blockedId);
    }
  }
  return pathAlong(
    edges.filter((edge) => reachable.has(edge.blockerId)),
    tasks[to],
    tasks[from],
  );
}

export function dependencyKey(
  from: Vertex,
  to: Vertex,
  existing: boolean,
  cycle: TaskId[] | null,
  blockers: Vertex[],
): string {
  return `${from}/${to}/${existing}/${cycle?.map(vertexOf).join(",") ?? ""}/${blockers.join(",")}`;
}

export function parentKey(
  from: Vertex,
  to: Parent,
  current: Parent,
  line: Vertex[],
): string {
  return `${from}/${to}/${current}/${line.join(",")}`;
}
