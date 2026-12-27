import {
  ActorId,
  CommentId,
  type Dependency,
  DependencyId,
  ProjectId,
  StatusId,
  type StatusType,
  type Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { addDependency, removeDependency } from "../src/domain/dependencies.ts";
import {
  countChildren,
  type Dependent,
  type Edge,
  type GraphNode,
  isResolved,
  pathAlong,
} from "../src/domain/graph.ts";
import {
  applyTaskPatch,
  noGraph,
  type StatusOption,
  type TaskContext,
  type TaskGraphContext,
  type TaskPatch,
  type Writer,
} from "../src/domain/tasks.ts";
import type { NewEvent } from "../src/events/log.ts";

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const projectId = ProjectId.parse(uuid("00000001", 1));
const writer: Writer = {
  id: ActorId.parse(uuid("00000002", 1)),
  kind: "human",
};
const statusTypes: StatusType[] = [
  "backlog",
  "started",
  "completed",
  "canceled",
];
const statuses: StatusOption[] = statusTypes.map((type, i) => ({
  id: StatusId.parse(uuid("00000003", i)),
  projectId,
  name: type,
  type,
}));

const size = 6;
const ids = Array.from({ length: size }, (_, i) =>
  TaskId.parse(uuid("00000004", i)),
);

function idAt(index: number): TaskId {
  const id = ids[index];
  if (!id) throw new Error(`No task at ${index}`);
  return id;
}

function statusOf(type: StatusType): StatusId {
  const found = statuses.find((status) => status.type === type);
  if (!found) throw new Error(`No ${type} status`);
  return found.id;
}

function typeOfStatus(id: StatusId): StatusType {
  const found = statuses.find((status) => status.id === id);
  if (!found) throw new Error(`No status ${id}`);
  return found.type;
}

type Op =
  | {
      kind: "status";
      task: number;
      type: StatusType;
      parent: number | null | undefined;
    }
  | { kind: "parent"; task: number; parent: number | null }
  | { kind: "link" | "unlink"; blocker: number; blocked: number };

const task = fc.integer({ min: 0, max: size - 1 });
const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("status" as const),
      task,
      type: fc.constantFrom<StatusType>(
        "backlog",
        "started",
        "started",
        "completed",
        "canceled",
      ),
      parent: fc.option(fc.option(task, { nil: null }), {
        nil: undefined,
        freq: 4,
      }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("parent" as const),
      task,
      parent: fc.option(task, { nil: null }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("link" as const),
      blocker: task,
      blocked: task,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("unlink" as const),
      blocker: task,
      blocked: task,
    }),
  },
);

class Model {
  readonly tasks = new Map<TaskId, Task>();
  edges: Edge[] = [];
  serial = 0;

  constructor() {
    for (const [i, id] of ids.entries()) {
      const created = applyTaskPatch(
        {
          kind: "create",
          seed: {
            id,
            identifier: TaskIdentifier.parse(`GRA-${i + 1}`),
            projectId,
            number: i + 1,
            creatorId: writer.id,
          },
        },
        { title: `Task ${i + 1}`, statusId: statusOf("backlog") },
        writer,
        new Set(),
        this.context(noGraph),
      );
      if ("problem" in created) throw new Error(created.problem);
      this.tasks.set(id, created.task);
    }
  }

  context(graph: TaskGraphContext): TaskContext {
    this.serial += 1;
    return {
      statuses,
      outcome: null,
      labels: new Map(),
      actors: new Map(),
      handoffMentions: [],
      newDescriptionMentions: [],
      graph,
      at: new Date(Date.UTC(2026, 11, 2, 0, 0, this.serial)).toISOString(),
      ids: {
        change: TaskChangeId.parse(uuid("00000005", this.serial)),
        comment: CommentId.parse(uuid("00000006", this.serial)),
      },
    };
  }

  task(id: TaskId): Task {
    const found = this.tasks.get(id);
    if (!found) throw new Error(`No task ${id}`);
    return found;
  }

  type(id: TaskId): StatusType {
    return typeOfStatus(this.task(id).statusId);
  }

  resolved(id: TaskId): boolean {
    return isResolved(this.type(id));
  }

  node(id: TaskId): GraphNode {
    return {
      id,
      identifier: this.task(id).identifier,
      projectId,
      outcomeId: null,
      statusType: this.type(id),
    };
  }

  blockers(id: TaskId): TaskId[] {
    return this.edges
      .filter((edge) => edge.blockedId === id)
      .map((edge) => edge.blockerId);
  }

  dependents(id: TaskId): TaskId[] {
    return this.edges
      .filter((edge) => edge.blockerId === id)
      .map((edge) => edge.blockedId);
  }

  children(id: TaskId): TaskId[] {
    return ids.filter((child) => this.task(child).parentId === id);
  }

  blocked(id: TaskId): boolean {
    return (
      !this.resolved(id) &&
      this.blockers(id).some((blocker) => !this.resolved(blocker))
    );
  }

  read(id: TaskId): Task {
    return {
      ...this.task(id),
      isBlocked: this.blocked(id),
      childCounts: countChildren(this.children(id).map((c) => this.node(c))),
    };
  }

  dependent(id: TaskId): Dependent {
    return {
      task: this.read(id),
      statusType: this.type(id),
      blockers: this.blockers(id).map((blocker) => this.node(blocker)),
    };
  }

  lineOf(id: TaskId): TaskId[] {
    const line: TaskId[] = [];
    for (let at: TaskId | null = id; at !== null && !line.includes(at); ) {
      line.push(at);
      at = this.task(at).parentId;
    }
    return line;
  }

  edge(blocker: TaskId, blocked: TaskId): Dependency | null {
    return this.edges.some(
      (edge) => edge.blockerId === blocker && edge.blockedId === blocked,
    )
      ? {
          id: DependencyId.parse(uuid("00000007", 0)),
          blockerId: blocker,
          blockedId: blocked,
          createdById: writer.id,
          createdAt: "2026-12-01T00:00:00.000Z",
        }
      : null;
  }
}

type Step = {
  events: NewEvent[];
  refused: string | null;
  unblocks: Set<TaskId>;
  childrenResolve: Set<TaskId>;
};

const nothingOwed = {
  unblocks: new Set<TaskId>(),
  childrenResolve: new Set<TaskId>(),
};

function unlink(model: Model, blocker: TaskId, blocked: TaskId): Step {
  const existing = model.edge(blocker, blocked);
  const owed =
    existing !== null &&
    !model.resolved(blocked) &&
    !model.resolved(blocker) &&
    model
      .blockers(blocked)
      .every((other) => other === blocker || model.resolved(other));
  const events = removeDependency(
    existing,
    model.node(blocker),
    model.dependent(blocked),
    writer,
  );
  model.edges = model.edges.filter(
    (edge) => !(edge.blockerId === blocker && edge.blockedId === blocked),
  );
  return {
    events,
    refused: null,
    unblocks: new Set(owed ? [blocked] : []),
    childrenResolve: new Set(),
  };
}

function link(model: Model, blocker: TaskId, blocked: TaskId): Step {
  const existing = model.edge(blocker, blocked);
  const path = pathAlong(model.edges, blocked, blocker);
  const valid = blocker !== blocked && !existing && !path;
  const outcome = addDependency(
    model.node(blocker),
    model.dependent(blocked),
    existing,
    blocker === blocked || existing || !path
      ? null
      : [blocker, ...path].map((id) => model.task(id).identifier),
    {
      id: DependencyId.parse(uuid("00000008", model.serial)),
      at: "2026-12-02T00:00:00.000Z",
    },
    writer,
  );
  if ("problem" in outcome) {
    expect(valid).toBe(false);
    return { events: [], refused: outcome.problem, ...nothingOwed };
  }
  expect(outcome.created).toBe(valid);
  if (outcome.created)
    model.edges.push({ blockerId: blocker, blockedId: blocked });
  return { events: outcome.events, refused: null, ...nothingOwed };
}

function write(model: Model, id: TaskId, patch: TaskPatch): Step {
  const before = model.read(id);
  const typeBefore = model.type(id);
  const statusMoves = patch.statusId !== undefined;
  const outcome = applyTaskPatch(
    {
      kind: "update",
      task: before,
      standing: {
        statusType: typeBefore,
        statusSince: before.createdAt,
        holderSince: null,
        awaitsHolder: false,
        handedBack: false,
      },
    },
    patch,
    writer,
    new Set(),
    model.context({
      waitsOnBlocker: model.blockers(id).some((b) => !model.resolved(b)),
      parentLine: patch.parentId ? model.lineOf(patch.parentId) : [],
      parent:
        statusMoves && before.parentId
          ? {
              task: model.read(before.parentId),
              children: model
                .children(before.parentId)
                .map((child) => model.node(child)),
            }
          : null,
      dependents: statusMoves
        ? model.dependents(id).map((dependent) => model.dependent(dependent))
        : [],
    }),
  );
  const closesTreeCycle =
    patch.parentId !== undefined &&
    patch.parentId !== null &&
    model.lineOf(patch.parentId).includes(id);
  if ("problem" in outcome) {
    expect([outcome.problem, closesTreeCycle]).toEqual([
      "task-tree-cycle",
      true,
    ]);
    return { events: [], refused: outcome.problem, ...nothingOwed };
  }
  expect(closesTreeCycle).toBe(false);

  const resolves =
    !isResolved(typeBefore) && isResolved(typeOfStatus(outcome.task.statusId));
  const unblocks = new Set(
    resolves
      ? model
          .dependents(id)
          .filter(
            (dependent) =>
              !model.resolved(dependent) &&
              model
                .blockers(dependent)
                .every((other) => other === id || model.resolved(other)),
          )
      : [],
  );
  model.tasks.set(id, outcome.task);
  const keptParent =
    before.parentId !== null && before.parentId === outcome.task.parentId
      ? before.parentId
      : null;
  const childrenResolve = new Set(
    resolves &&
      keptParent &&
      model.children(keptParent).every((child) => model.resolved(child))
      ? [keptParent]
      : [],
  );
  expect(outcome.task).toEqual(model.read(id));
  return { events: outcome.events, refused: null, unblocks, childrenResolve };
}

function play(model: Model, next: Op): Step {
  switch (next.kind) {
    case "link":
      return link(model, idAt(next.blocker), idAt(next.blocked));
    case "unlink":
      return unlink(model, idAt(next.blocker), idAt(next.blocked));
    case "parent":
      return write(model, idAt(next.task), {
        parentId: next.parent === null ? null : idAt(next.parent),
      });
    case "status":
      return write(model, idAt(next.task), {
        statusId: statusOf(next.type),
        ...(next.parent === undefined
          ? {}
          : { parentId: next.parent === null ? null : idAt(next.parent) }),
      });
  }
}

function sentFor(
  events: readonly NewEvent[],
  type: NewEvent["type"],
): Set<TaskId> {
  return new Set(
    events.flatMap((event) =>
      event.type === type && event.taskId ? [event.taskId] : [],
    ),
  );
}

describe("graph rule properties", () => {
  test("random status, parent, and edge writes keep parent links a forest and blocks edges acyclic, and send task.unblocked and task.children_resolved exactly when the formal model says, with no missed and no false unblock", {
    timeout: 120_000,
  }, () => {
    const tally = new Map<string, number>();
    const count = (key: string, by = 1) =>
      tally.set(key, (tally.get(key) ?? 0) + by);
    fc.assert(
      fc.property(fc.array(op, { minLength: 1, maxLength: 40 }), (ops) => {
        const model = new Model();
        const owed = new Map(ids.map((id) => [id, false]));
        for (const next of ops) {
          const step = play(model, next);
          if (step.refused) count(step.refused);
          const unblocked = sentFor(step.events, "task.unblocked");
          expect(unblocked).toEqual(step.unblocks);
          expect(sentFor(step.events, "task.children_resolved")).toEqual(
            step.childrenResolve,
          );
          count("task.unblocked", unblocked.size);
          count("task.children_resolved", step.childrenResolve.size);
          for (const event of step.events) {
            if (
              event.type === "task.unblocked" ||
              event.type === "task.children_resolved"
            ) {
              expect(event.data.object).toEqual(
                model.read(event.data.object.id),
              );
            }
          }

          for (const id of ids) {
            if (unblocked.has(id)) {
              expect(owed.get(id) && !model.blocked(id)).toBe(true);
            }
            owed.set(
              id,
              unblocked.has(id)
                ? false
                : model.blocked(id) ||
                    (!model.resolved(id) && owed.get(id) === true),
            );
            expect(!owed.get(id) || model.blocked(id)).toBe(true);
          }
          expect(
            ids.filter((id) => {
              const parent = model.task(id).parentId;
              return parent !== null && model.lineOf(parent).includes(id);
            }),
          ).toEqual([]);
          expect(
            model.edges.filter(
              (edge) =>
                pathAlong(model.edges, edge.blockedId, edge.blockerId) !== null,
            ),
          ).toEqual([]);
        }
      }),
      { numRuns: 4_000 },
    );
    expect(tally.get("task.unblocked")).toBeGreaterThan(150);
    expect(tally.get("task.children_resolved")).toBeGreaterThan(60);
    expect(tally.get("task-tree-cycle")).toBeGreaterThan(800);
    expect(tally.get("dependency-cycle")).toBeGreaterThan(100);
    expect(tally.get("dependency-on-itself")).toBeGreaterThan(500);
  });
});
