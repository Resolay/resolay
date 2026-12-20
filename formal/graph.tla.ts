import {
  type Edge,
  topologicalOrder,
} from "../apps/server/src/domain/graph.ts";
import {
  blockingCycle,
  dependencyKey,
  type Parent,
  parentKey,
  tasks,
  type Vertex,
  vertices,
} from "./graph-inputs.ts";

type Connection = "first" | "second";
type Kind = "blocking" | "parent";
type Link = { from: Vertex; to: Parent };

type Refusal = { problem: string; cycle?: Vertex[] };
export type DependencyCase =
  | Refusal
  | { from: Vertex; to: Vertex; created: boolean };
export type ParentCase = Refusal | { parent: Parent };
type Result = DependencyCase | ParentCase;
type Request = Link & { result: Result | null; existing: boolean };
type Cases = {
  dependency: Record<string, DependencyCase>;
  parent: Record<string, ParentCase>;
};

const taskIds = Object.values(tasks);
const realWrites: Cases = { dependency: {}, parent: {} };

const mutation = {};
const graphOptions = {
  onlyGraph: "either" as Kind | "either",
  lockBlockingGraph: true,
  lockParentGraph: true,
  immediateParentOnly: false,
  wrongParent: false,
  wrongCreated: false,
  omitFromOrder: false,
  ...mutation,
};

let refusalMismatch = false;
let resultMismatch = false;
let kind: Kind | "unselected" = "unselected";
const links: Record<Vertex, Vertex[]> = { alpha: [], beta: [], gamma: [] };
const pending: Record<Connection, Request | "finished" | null> = {
  first: null,
  second: null,
};

export const chooseGraph = (graph: Kind, existingLink: boolean) => {
  if (
    kind !== "unselected" ||
    (graphOptions.onlyGraph !== "either" && graphOptions.onlyGraph !== graph)
  )
    return;
  kind = graph;
  if (existingLink) links.alpha = ["beta"];
};

export const requestLink = (
  connection: Connection,
  from: Vertex,
  to: Parent,
) => {
  if (
    kind === "unselected" ||
    pending[connection] ||
    (connection === "second" && pending.first === null) ||
    (kind === "blocking" && to === "none")
  )
    return;
  pending[connection] = { from, to, result: null, existing: false };
};

function edges(): Edge[] {
  return vertices.flatMap((from) =>
    links[from].map((to) => ({ blockerId: tasks[from], blockedId: tasks[to] })),
  );
}

function reaches(from: Vertex, to: Vertex): boolean {
  const visited = new Set<Vertex>();
  const candidates = [...links[from]];
  for (const next of candidates) {
    if (next === to) return true;
    if (visited.has(next)) continue;
    visited.add(next);
    candidates.push(...links[next]);
  }
  return false;
}

function blockingResult(
  from: Vertex,
  to: Vertex,
  existing: boolean,
): DependencyCase {
  const cycle =
    existing || from === to ? null : blockingCycle(edges(), from, to);
  const blockers = vertices.filter((vertex) => links[vertex].includes(to));
  const result =
    realWrites.dependency[dependencyKey(from, to, existing, cycle, blockers)];
  if (!result) throw new Error("Missing dependency case. Run pnpm formal.");
  if (graphOptions.wrongCreated && "created" in result && result.created) {
    return { ...result, created: false };
  }
  return result;
}

function parentResult(from: Vertex, to: Parent): ParentCase {
  const line: Vertex[] = [];
  for (let next = to; next !== "none"; next = links[next][0] ?? "none") {
    if (line.includes(next)) break;
    line.push(next);
  }
  const ancestors =
    graphOptions.immediateParentOnly && line.length === 3
      ? line.slice(0, 2)
      : line;
  const current = links[from][0] ?? "none";
  const result = realWrites.parent[parentKey(from, to, current, ancestors)];
  if (!result) throw new Error("Missing parent case. Run pnpm formal.");
  if (
    graphOptions.wrongParent &&
    "parent" in result &&
    result.parent !== current
  ) {
    return { parent: current };
  }
  return result;
}

export const checkLink = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request === "finished" || request.result) return;
  const other = pending[connection === "first" ? "second" : "first"];
  const locked =
    kind === "parent"
      ? graphOptions.lockParentGraph
      : graphOptions.lockBlockingGraph;
  if (locked && other && other !== "finished" && other.result) return;
  const { from, to } = request;
  const existing = to !== "none" && links[from].includes(to);
  const expected =
    to === "none"
      ? null
      : from === to || (!existing && reaches(to, from))
        ? kind === "parent"
          ? "task-tree-cycle"
          : from === to
            ? "dependency-on-itself"
            : "dependency-cycle"
        : null;
  if (kind === "blocking" && to === "none")
    throw new Error("Missing blocker endpoint");
  const result =
    kind === "parent"
      ? parentResult(from, to)
      : blockingResult(from, to as Vertex, existing);
  refusalMismatch ||=
    ("problem" in result ? result.problem : null) !== expected;
  if ("cycle" in result && result.cycle) {
    const cycle = result.cycle;
    refusalMismatch ||=
      cycle[0] !== from ||
      cycle[1] !== to ||
      cycle.at(-1) !== from ||
      new Set(cycle.slice(1)).size !== cycle.length - 1 ||
      cycle
        .slice(1, -1)
        .some(
          (vertex, index) =>
            !links[vertex].includes(cycle[index + 2] as Vertex),
        );
  } else if (expected === "dependency-cycle") {
    refusalMismatch = true;
  }
  request.existing = existing;
  request.result = result;
};

export const commitLink = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request === "finished" || !request.result) return;
  const { from, to, existing, result } = request;
  if ("parent" in result) {
    links[from] = result.parent === "none" ? [] : [result.parent];
    resultMismatch ||= result.parent !== to;
  }
  if ("created" in result) {
    if (result.created && !links[result.from].includes(result.to)) {
      links[result.from] = [...links[result.from], result.to].sort();
    }
    resultMismatch ||=
      result.from !== from || result.to !== to || result.created === existing;
  }
  pending[connection] = "finished";
};

function acyclic(): boolean {
  return vertices.every((vertex) => !reaches(vertex, vertex));
}

export const blockingGraphAcyclic = () => kind !== "blocking" || acyclic();

export const linkRefusalsMatchGraph = () => !refusalMismatch;

export const linkWritesMatchRequest = () => !resultMismatch;

export const parentGraphAcyclic = () => kind !== "parent" || acyclic();

export const topologicalOrderCoversTasks = () => {
  if (!acyclic()) return true;
  const graph = edges();
  const order = topologicalOrder(taskIds, graph);
  if (graphOptions.omitFromOrder && graph.length > 1) order.pop();
  return (
    order.length === taskIds.length &&
    taskIds.every((id) => order.includes(id)) &&
    graph.every(
      (edge) => order.indexOf(edge.blockerId) < order.indexOf(edge.blockedId),
    )
  );
};
