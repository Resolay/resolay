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
type Kind = "blocking" | "parent" | "mixed";
type Link = { from: Vertex; to: Parent };

type Refusal = { problem: string; cycle?: Vertex[] };
export type DependencyCase =
  | Refusal
  | { from: Vertex; to: Vertex; created: boolean };
export type ParentCase = Refusal | { parent: Parent; change: boolean };
type Result = DependencyCase | ParentCase;
type Request = Link & {
  kind: Kind;
  result: Result | null;
  existing: boolean;
  stagedParent: { parent: Parent; change: boolean; before: Parent } | null;
};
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
  publishRolledBackParent: false,
  omitFromOrder: false,
  ...mutation,
};

let refusalMismatch = false;
let resultMismatch = false;
let kind: Kind | "unselected" = "unselected";
const blocking: Record<Vertex, Vertex[]> = { alpha: [], beta: [], gamma: [] };
const parents: Record<Vertex, Vertex[]> = { alpha: [], beta: [], gamma: [] };
let parentWrite: "changed" | "cleared" | "unchanged" | null = null;
let mixedRollback = false;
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
  if (existingLink) {
    if (graph === "parent") parents.alpha = ["beta"];
    else blocking.alpha = ["beta"];
  }
};

export const requestLink = (
  connection: Connection,
  from: Vertex,
  to: Parent,
) => {
  if (
    kind === "unselected" ||
    pending[connection] ||
    (connection === "second" && pending.first === null)
  )
    return;
  const edit = kind === "mixed" && connection === "second" ? "blocking" : kind;
  if (edit === "blocking" && to === "none") return;
  pending[connection] = {
    from,
    to,
    kind: edit,
    result: null,
    existing: false,
    stagedParent: null,
  };
};

function edges(): Edge[] {
  return vertices.flatMap((from) =>
    blocking[from].map((to) => ({
      blockerId: tasks[from],
      blockedId: tasks[to],
    })),
  );
}

function reaches(
  links: Record<Vertex, Vertex[]>,
  from: Vertex,
  to: Vertex,
): boolean {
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
  const blockers = vertices.filter((vertex) => blocking[vertex].includes(to));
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
  for (let next = to; next !== "none"; next = parents[next][0] ?? "none") {
    if (line.includes(next)) break;
    line.push(next);
  }
  const ancestors =
    graphOptions.immediateParentOnly && line.length === 3
      ? line.slice(0, 2)
      : line;
  const current = parents[from][0] ?? "none";
  const result = realWrites.parent[parentKey(from, to, current, ancestors)];
  if (!result) throw new Error("Missing parent case. Run pnpm formal.");
  if (
    graphOptions.wrongParent &&
    "parent" in result &&
    result.parent !== current
  ) {
    return { ...result, parent: current };
  }
  return result;
}

function checkBlocking(
  from: Vertex,
  to: Vertex,
  request: Request,
): DependencyCase {
  const existing = blocking[from].includes(to);
  const expected =
    from === to
      ? "dependency-on-itself"
      : !existing && reaches(blocking, to, from)
        ? "dependency-cycle"
        : null;
  const result = blockingResult(from, to, existing);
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
            !blocking[vertex].includes(cycle[index + 2] as Vertex),
        );
  } else if (expected === "dependency-cycle") {
    refusalMismatch = true;
  }
  request.existing = existing;
  return result;
}

export const checkLink = (connection: Connection) => {
  const request = pending[connection];
  if (
    !request ||
    request === "finished" ||
    request.result ||
    request.stagedParent !== null
  )
    return;
  const other = pending[connection === "first" ? "second" : "first"];
  const locked =
    request.kind === "blocking"
      ? graphOptions.lockBlockingGraph
      : graphOptions.lockParentGraph;
  if (
    locked &&
    other &&
    other !== "finished" &&
    (other.result || other.stagedParent !== null)
  )
    return;
  const { from, to } = request;
  if (request.kind === "blocking") {
    if (to === "none") throw new Error("Missing dependency endpoint");
    request.result = checkBlocking(from, to, request);
    return;
  }
  const expected =
    to !== "none" && (from === to || reaches(parents, to, from))
      ? "task-tree-cycle"
      : null;
  const result = parentResult(from, to);
  const current = parents[from][0] ?? "none";
  request.existing = to === current;
  refusalMismatch ||=
    ("problem" in result ? result.problem : null) !== expected;
  if ("parent" in result && request.kind === "mixed") {
    resultMismatch ||=
      result.change === request.existing || result.parent !== to;
    request.stagedParent = { ...result, before: current };
  } else {
    request.result = result;
  }
};

export const checkMixedBlocking = (connection: Connection) => {
  const request = pending[connection];
  if (
    !request ||
    request === "finished" ||
    request.kind !== "mixed" ||
    request.stagedParent === null ||
    request.result
  )
    return;
  request.result = checkBlocking("beta", request.from, request);
};

function publishParent(from: Vertex, parent: Parent) {
  parents[from] = parent === "none" ? [] : [parent];
}

export const commitLink = (connection: Connection) => {
  const request = pending[connection];
  if (!request || request === "finished" || !request.result) return;
  const { from, to, existing, stagedParent, result } = request;
  if ("parent" in result) {
    const current = parents[from][0] ?? "none";
    if (result.change) publishParent(from, result.parent);
    parentWrite = result.change
      ? result.parent === "none"
        ? "cleared"
        : "changed"
      : "unchanged";
    resultMismatch ||=
      result.change === existing ||
      result.parent !== to ||
      (parents[from][0] ?? "none") !== (result.change ? to : current);
  }
  if ("created" in result) {
    const blocker = request.kind === "mixed" ? "beta" : from;
    const blocked = request.kind === "mixed" ? from : to;
    if (result.created && !blocking[result.from].includes(result.to)) {
      blocking[result.from] = [...blocking[result.from], result.to].sort();
    }
    resultMismatch ||=
      result.from !== blocker ||
      result.to !== blocked ||
      result.created === existing;
    if (stagedParent) {
      if (stagedParent.change) publishParent(from, stagedParent.parent);
      resultMismatch ||=
        (parents[from][0] ?? "none") !== to || !blocking.beta.includes(from);
    }
  }
  if ("problem" in result && stagedParent !== null) {
    const { before } = stagedParent;
    if (
      graphOptions.publishRolledBackParent &&
      result.problem === "dependency-cycle" &&
      stagedParent.change
    )
      publishParent(from, stagedParent.parent);
    resultMismatch ||=
      (parents[from][0] ?? "none") !== before ||
      blocking.beta.includes(from) !== existing;
    mixedRollback =
      result.problem === "dependency-cycle" &&
      stagedParent.change &&
      stagedParent.parent !== before &&
      (parents[from][0] ?? "none") === before &&
      !blocking.beta.includes(from);
  }
  pending[connection] = "finished";
};

function acyclic(links: Record<Vertex, Vertex[]>): boolean {
  return vertices.every((vertex) => !reaches(links, vertex, vertex));
}

export const blockingGraphAcyclic = () => acyclic(blocking);

export const linkRefusalsMatchGraph = () => !refusalMismatch;

export const linkWritesMatchRequest = () => !resultMismatch;

export const parentGraphAcyclic = () => acyclic(parents);

export const topologicalOrderCoversTasks = () => {
  if (!acyclic(blocking)) return true;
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

function refused(problem: string) {
  return Object.values(pending).some(
    (request) =>
      request &&
      request !== "finished" &&
      request.from !== request.to &&
      request.result &&
      "problem" in request.result &&
      request.result.problem === problem,
  );
}

export const graphCoverage = {
  get blockingCycle() {
    return kind === "blocking" && refused("dependency-cycle");
  },
  get parentCycle() {
    return kind === "parent" && refused("task-tree-cycle");
  },
  get mixedRollback() {
    return mixedRollback;
  },
  get mixedSuccess() {
    return (
      kind === "mixed" &&
      pending.first === "finished" &&
      parents.alpha[0] === "gamma" &&
      blocking.beta.includes("alpha")
    );
  },
  get parentChanged() {
    return parentWrite === "changed";
  },
  get parentCleared() {
    return parentWrite === "cleared";
  },
  get parentUnchanged() {
    return parentWrite === "unchanged";
  },
};
