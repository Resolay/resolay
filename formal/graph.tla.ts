import type { TaskId } from "@resolay/schema";
import {
  type Edge,
  pathAlong,
  topologicalOrder,
} from "../apps/server/src/domain/graph.ts";

export type Vertex = "alpha" | "beta" | "gamma";
type Connection = "first" | "second";
type Link = { from: Vertex; to: Vertex | "none" };
type Request = Link & { phase: "located" | "accepted" | "refused" };

export const tasks = {
  alpha: "00000000-0000-7000-8000-000000000001" as TaskId,
  beta: "00000000-0000-7000-8000-000000000002" as TaskId,
  gamma: "00000000-0000-7000-8000-000000000003" as TaskId,
};
const taskIds = Object.values(tasks);
type Decisions = {
  dependency: {
    self: boolean;
    existing: boolean;
    cycle: boolean;
    new: boolean;
  };
  parent: { clear: boolean; cycle: boolean; new: boolean };
};

const realDecisions: Decisions | null = null;
const decisions: Decisions = realDecisions ?? {
  dependency: { self: false, existing: true, cycle: false, "new": true },
  parent: { clear: true, cycle: false, "new": true },
};
const vertices = Object.keys(tasks) as Vertex[];

export const graphOptions = { lockBlockingGraph: true };

let refusalMismatch = false;
let kind: "unselected" | "blocking" | "parent" = "unselected";
const links: Record<Vertex, Vertex[]> = { alpha: [], beta: [], gamma: [] };
const pending: Record<Connection, Request | "finished" | null> = {
  first: null,
  second: null,
};

export const chooseGraph = (
  graph: "blocking" | "parent",
  existingLink: boolean,
) => {
  if (kind !== "unselected") return;
  kind = graph;
  if (existingLink) links.alpha = ["beta"];
};

export const requestLink = (
  connection: Connection,
  from: Vertex,
  to: Vertex | "none",
) => {
  if (
    kind === "unselected" ||
    pending[connection] ||
    (connection === "second" && pending.first === null) ||
    (kind === "blocking" && to === "none")
  )
    return;
  pending[connection] = { from, to, phase: "located" };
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

function permitsBlockingLink(from: Vertex, to: Vertex): boolean {
  if (from === to) return decisions.dependency.self;
  if (links[from].includes(to)) return decisions.dependency.existing;
  return pathAlong(edges(), tasks[to], tasks[from]) === null
    ? decisions.dependency.new
    : decisions.dependency.cycle;
}

function permitsParentLink(from: Vertex, to: Vertex | "none"): boolean {
  if (to === "none") return decisions.parent.clear;
  const line: Vertex[] = [];
  for (
    let next: Vertex | undefined = to;
    next !== undefined;
    next = links[next][0]
  ) {
    if (line.includes(next)) break;
    line.push(next);
  }
  return line.includes(from) ? decisions.parent.cycle : decisions.parent.new;
}

export const checkLink = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request === "finished" || request.phase !== "located") return;
  const other = pending[connection === "first" ? "second" : "first"];
  if (
    (kind === "parent" || graphOptions.lockBlockingGraph) &&
    other &&
    other !== "finished" &&
    other.phase !== "located"
  )
    return;
  const { from, to } = request;
  const allowed =
    kind === "parent"
      ? permitsParentLink(from, to)
      : to !== "none" && permitsBlockingLink(from, to);
  const expected =
    kind === "parent"
      ? to === "none" || (from !== to && !reaches(to, from))
      : to !== "none" &&
        from !== to &&
        (links[from].includes(to) || !reaches(to, from));
  refusalMismatch ||= allowed !== expected;
  request.phase = allowed ? "accepted" : "refused";
};

export const commitLink = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request === "finished" || request.phase === "located") return;
  const { from, to } = request;
  if (request.phase === "accepted") {
    if (kind === "parent") {
      links[from] = to === "none" ? [] : [to];
    } else if (to !== "none" && !links[from].includes(to)) {
      links[from] = [...links[from], to].sort();
    }
  }
  pending[connection] = "finished";
};

function acyclic(): boolean {
  return vertices.every((vertex) => !reaches(vertex, vertex));
}

export const blockingGraphAcyclic = () => kind !== "blocking" || acyclic();

export const linkRefusalsMatchGraph = () => !refusalMismatch;

export const parentGraphAcyclic = () => kind !== "parent" || acyclic();

export const topologicalOrderCoversTasks = () => {
  if (!acyclic()) return true;
  const graph = edges();
  const order = topologicalOrder(taskIds, graph);
  return (
    order.length === taskIds.length &&
    taskIds.every((id) => order.includes(id)) &&
    graph.every(
      (edge) => order.indexOf(edge.blockerId) < order.indexOf(edge.blockedId),
    )
  );
};
