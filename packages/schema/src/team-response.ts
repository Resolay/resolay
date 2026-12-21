import type { ProjectId } from "./projects.ts";
import type { GraphNode, TaskGraph } from "./tasks.ts";

export function withTeamId<Value extends { projectId: ProjectId | null }>(
  value: Value,
) {
  return { ...value, teamId: value.projectId };
}

export function withVisibleTeamId(node: GraphNode) {
  return "projectId" in node ? withTeamId(node) : node;
}

export function withGraphTeamIds(graph: TaskGraph) {
  return { ...graph, nodes: graph.nodes.map(withVisibleTeamId) };
}
