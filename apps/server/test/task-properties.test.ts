import {
  ActorId,
  type ActorRef,
  CommentId,
  Handle,
  LabelGroupId,
  LabelId,
  ProjectId,
  StatusId,
  type StatusType,
  type Task,
  type TaskChange,
  TaskChangeId,
  TaskField,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { Standing } from "../src/domain/task-since.ts";
import {
  applyTaskPatch,
  departurePatch,
  type LabelPlacement,
  noGraph,
  type StatusOption,
  type TaskContext,
  type TaskPatch,
  type TaskWrite,
  type Writer,
} from "../src/domain/tasks.ts";

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const projectId = ProjectId.parse(uuid("00000001", 1));
const elsewhere = ProjectId.parse(uuid("00000001", 2));

const humans = ["ada", "bo", "cy"].map((handle, i) =>
  actorRef(handle, "human", i),
);
const agents = ["coder", "reviewer"].map((handle, i) =>
  actorRef(handle, "agent", 10 + i),
);
const workers = [...humans, ...agents];
const system: Writer = {
  id: ActorId.parse(uuid("00000002", 99)),
  kind: "system",
};
const actors = new Map(workers.map((ref) => [ref.id, ref]));

function actorRef(
  handle: string,
  kind: "human" | "agent",
  n: number,
): ActorRef {
  return {
    id: ActorId.parse(uuid("00000002", n)),
    kind,
    handle: Handle.parse(handle),
    displayName: handle,
  };
}

const statusTypes: StatusType[] = [
  "backlog",
  "unstarted",
  "started",
  "completed",
  "completed",
  "canceled",
];
const statuses: StatusOption[] = statusTypes.map((type, i) => ({
  id: StatusId.parse(uuid("00000003", i)),
  projectId,
  name: `${type} ${i}`,
  type,
}));
const foreignStatus = StatusId.parse(uuid("00000003", 99));

const size = LabelGroupId.parse(uuid("00000004", 1));
const labelPlacements: [string, LabelPlacement][] = [
  ["small", { projectId, groupId: size }],
  ["large", { projectId: null, groupId: size }],
  ["bug", { projectId: null, groupId: null }],
  ["chore", { projectId, groupId: null }],
  ["foreign", { projectId: elsewhere, groupId: null }],
];
const labelIds = labelPlacements.map((_, i) =>
  LabelId.parse(uuid("00000005", i)),
);
const labels = new Map(
  labelPlacements.map(([, placement], i) => [
    labelIds[i] as LabelId,
    placement,
  ]),
);

const writer = fc.constantFrom<Writer>(
  ...workers.map((ref) => ({ id: ref.id, kind: ref.kind })),
);
const someone = fc.constantFrom(...workers.map((ref) => ref.id));
const holderValue = fc.option(someone, { nil: null });
const note = fc.constantFrom("Over to you.", "@coder please review.", "Back.");

const [small, , bug, chore] = labelIds as [LabelId, LabelId, LabelId, LabelId];

const fieldPatch = fc.record(
  {
    title: fc.constantFrom("Ship it", "Ship it now"),
    description: fc.constantFrom("", "Spec in the doc."),
    statusId: fc.constantFrom(...statuses.map((s) => s.id), foreignStatus),
    priority: fc.integer({ min: 0, max: 4 }),
    assigneeId: holderValue,
    delegateId: holderValue,
    labelIds: fc.oneof(
      { weight: 4, arbitrary: fc.subarray([small, bug, chore]) },
      { weight: 1, arbitrary: fc.subarray(labelIds, { maxLength: 3 }) },
    ),
    dueOn: fc.constantFrom(null, "2026-12-31"),
    handoffNote: note,
  },
  { requiredKeys: [] },
);

const memberSet = fc.subarray(
  workers.map((ref) => ref.id),
  { minLength: 3 },
);

type Step =
  | { kind: "write"; by: Writer; members: ActorId[]; patch: TaskPatch }
  | {
      kind: "restate";
      by: Writer;
      fields: TaskField[];
      handoffNote: string | undefined;
    }
  | { kind: "departure"; leaver: ActorId };

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constant("write" as const),
      by: writer,
      members: memberSet,
      patch: fieldPatch,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("restate" as const),
      by: writer,
      fields: fc.subarray(TaskField.options, { minLength: 1 }),
      handoffNote: fc.option(note, { nil: undefined }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("departure" as const),
      leaver: someone,
    }),
  },
);

const creation = fc.record({
  by: writer,
  patch: fc
    .record(
      {
        description: fc.constantFrom("", "Spec in the doc."),
        statusId: fc.constantFrom(...statuses.map((s) => s.id)),
        priority: fc.integer({ min: 0, max: 4 }),
        assigneeId: holderValue,
        delegateId: holderValue,
        labelIds: fc.subarray([small, bug, chore]),
        dueOn: fc.constantFrom(null, "2026-12-31"),
      },
      { requiredKeys: [] },
    )
    .chain((patch) =>
      (patch.assigneeId ?? patch.delegateId ?? null) === null
        ? fc.constant(patch)
        : fc
            .option(note, { nil: undefined })
            .map((handoffNote) =>
              handoffNote === undefined ? patch : { ...patch, handoffNote },
            ),
    )
    .map((patch): TaskPatch => ({ ...patch, title: "Ship it" })),
});

type Tally = {
  writes: number;
  changes: number;
  relays: number;
  notes: number;
  noOps: number;
  departures: number;
  refusals: Map<string, number>;
};

const tally: Tally = {
  writes: 0,
  changes: 0,
  relays: 0,
  notes: 0,
  noOps: 0,
  departures: 0,
  refusals: new Map(),
};

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function changedFields(before: Task | null, after: Task): TaskField[] {
  return TaskField.options.filter((field) =>
    before === null
      ? !sameValue(
          after[field],
          { description: "", priority: 0, labelIds: [] }[field as string] ??
            null,
        )
      : !sameValue(before[field], after[field]),
  );
}

function replayTrail(history: readonly TaskChange[]) {
  let held = {
    assigneeId: null as string | null,
    delegateId: null as string | null,
  };
  for (const { relay, changes } of history) {
    if (!relay) continue;
    held = {
      assigneeId: changes.assigneeId ? changes.assigneeId.to : held.assigneeId,
      delegateId: changes.delegateId ? changes.delegateId.to : held.delegateId,
    };
  }
  return held;
}

function checkInvariants(task: Task, history: readonly TaskChange[]): void {
  expect(task.delegateId === null || task.delegateId !== task.assigneeId).toBe(
    true,
  );
  expect(task.holderId).toBe(task.delegateId ?? task.assigneeId);
  expect(replayTrail(history)).toEqual({
    assigneeId: task.assigneeId,
    delegateId: task.delegateId,
  });
  const type = statuses.find((s) => s.id === task.statusId)?.type;
  expect(task.completedAt !== null).toBe(type === "completed");
  expect(task.canceledAt !== null).toBe(type === "canceled");
}

type Attempt = {
  by: Writer;
  members: ReadonlySet<ActorId>;
  patch: TaskPatch;
};

function attemptOf(next: Step, task: Task): Attempt | null {
  if (next.kind === "write") return { ...next, members: new Set(next.members) };
  if (next.kind === "restate") {
    const restated = Object.fromEntries(
      next.fields.map((field) => [field, task[field]]),
    );
    return {
      by: next.by,
      members: new Set(),
      patch:
        next.handoffNote === undefined
          ? restated
          : { ...restated, handoffNote: next.handoffNote },
    };
  }
  if (task.delegateId !== next.leaver) return null;
  tally.departures += 1;
  return {
    by: system,
    members: new Set(),
    patch: departurePatch("left", actors.get(next.leaver)?.handle ?? "x"),
  };
}

function run(
  first: { by: Writer; patch: TaskPatch },
  steps: readonly Step[],
): void {
  let serial = 0;
  const contextAt = (): TaskContext => {
    serial += 1;
    return {
      statuses,
      labels,
      actors,
      outcome: null,
      handoffMentions: [],
      newDescriptionMentions: [],
      graph: noGraph,
      at: new Date(Date.UTC(2026, 11, 1, 0, 0, serial)).toISOString(),
      ids: {
        change: TaskChangeId.parse(uuid("00000006", serial)),
        comment: CommentId.parse(uuid("00000007", serial)),
      },
    };
  };
  let task: Task | null = null;
  let standing: Standing | null = null;
  const history: TaskChange[] = [];
  const pending = [...steps];
  let attempt: Attempt | null = {
    ...first,
    members: new Set(workers.map((ref) => ref.id)),
  };
  while (attempt) {
    const { by, members, patch } = attempt;
    const before: Task | null = task;
    const outcome = applyTaskPatch(
      before === null
        ? {
            kind: "create",
            seed: {
              id: TaskId.parse(uuid("00000008", 1)),
              identifier: TaskIdentifier.parse("ENG-1"),
              projectId,
              number: 1,
              creatorId: by.id,
            },
          }
        : { kind: "update", task: before, standing: standing as Standing },
      patch,
      by,
      members,
      contextAt(),
    );
    tally.writes += 1;
    if ("problem" in outcome) {
      expect(before).not.toBeNull();
      tally.refusals.set(
        outcome.problem,
        (tally.refusals.get(outcome.problem) ?? 0) + 1,
      );
    }
    const written: TaskWrite =
      "problem" in outcome
        ? {
            task: before as Task,
            standing: standing as Standing,
            change: null,
            handoff: null,
            events: [],
          }
        : outcome;
    const { task: after, change, handoff, events } = written;
    const changed = changedFields(before, after);

    for (const field of ["assigneeId", "delegateId"] as const) {
      const id = after[field];
      if (id !== null && id !== (before?.[field] ?? null)) {
        expect(members.has(id)).toBe(true);
      }
    }

    if (changed.length === 0) {
      expect(change).toBeNull();
      expect(handoff).toBeNull();
      expect(events).toEqual([]);
      expect(after).toBe(before);
      if (!("problem" in outcome)) {
        tally.noOps += 1;
        expect(patch.handoffNote).toBeUndefined();
      }
    } else {
      expect(change).not.toBeNull();
      if (!change) throw new Error("A changed task always has a change");
      tally.changes += 1;
      if (change.relay) tally.relays += 1;
      if (handoff) tally.notes += 1;
      expect(Object.keys(change.changes).sort()).toEqual([...changed].sort());
      expect(change.relay).toBe(
        changed.includes("assigneeId") || changed.includes("delegateId"),
      );
      expect(after.version).toBe((before?.version ?? 0) + 1);
      history.push(change);
      expect(handoff !== null).toBe(patch.handoffNote !== undefined);
      if (handoff) {
        expect(change.relay).toBe(true);
        expect(handoff.changeId).toBe(change.id);
        expect(handoff.taskId).toBe(after.id);
      }
      expect(events.map((event) => event.type)).toEqual([
        before === null ? "task.created" : "task.updated",
        ...(change.changes.assigneeId ? ["task.assigned"] : []),
        ...(change.changes.delegateId ? ["task.delegated"] : []),
        ...(handoff ? ["comment.created"] : []),
      ]);
    }
    task = after;
    standing = written.standing;
    checkInvariants(after, history);
    attempt = null;
    while (!attempt && pending.length > 0) {
      const next = pending.shift();
      attempt = next ? attemptOf(next, after) : null;
    }
  }
}

describe("applyTaskPatch properties", () => {
  test("random writes by random actors keep the delegate apart from the assignee, both active members, the holder derived, one change per write, and handoff comments tied to their change, and the relay trail replays to the stored assignee and delegate", {
    timeout: 60_000,
  }, () => {
    fc.assert(fc.property(creation, fc.array(step, { maxLength: 20 }), run), {
      numRuns: 10_000,
    });
    expect(tally.changes).toBeGreaterThan(25_000);
    expect(tally.relays).toBeGreaterThan(20_000);
    expect(tally.notes).toBeGreaterThan(15_000);
    expect(tally.noOps).toBeGreaterThan(300);
    expect(tally.departures).toBeGreaterThan(200);
    expect([...tally.refusals.keys()].sort()).toEqual([
      "actor-not-member",
      "handoff-without-change",
      "label-not-in-project",
      "labels-share-group",
      "status-not-in-project",
    ]);
  });

  test("a refused write names its rule truthfully", () => {
    fc.assert(
      fc.property(
        creation,
        fc.subarray(workers.map((ref) => ref.id)),
        fieldPatch,
        ({ by, patch: setup }, members, patch) => {
          const base = applyTaskPatch(
            {
              kind: "create",
              seed: {
                id: TaskId.parse(uuid("00000008", 2)),
                identifier: TaskIdentifier.parse("ENG-2"),
                projectId,
                number: 2,
                creatorId: by.id,
              },
            },
            setup,
            by,
            new Set(workers.map((ref) => ref.id)),
            {
              statuses,
              labels,
              actors,
              outcome: null,
              handoffMentions: [],
              newDescriptionMentions: [],
              graph: noGraph,
              at: "2026-12-01T00:00:00.000Z",
              ids: {
                change: TaskChangeId.parse(uuid("00000006", 1)),
                comment: CommentId.parse(uuid("00000007", 1)),
              },
            },
          );
          if ("problem" in base) throw new Error(base.problem);
          const outcome = applyTaskPatch(
            { kind: "update", task: base.task, standing: base.standing },
            patch,
            by,
            new Set(members),
            {
              statuses,
              labels,
              actors,
              outcome: null,
              handoffMentions: [],
              newDescriptionMentions: [],
              graph: noGraph,
              at: "2026-12-01T00:00:01.000Z",
              ids: {
                change: TaskChangeId.parse(uuid("00000006", 2)),
                comment: CommentId.parse(uuid("00000007", 2)),
              },
            },
          );
          if (!("problem" in outcome)) return;
          switch (outcome.problem) {
            case "status-not-in-project":
              expect(patch.statusId).toBe(foreignStatus);
              break;
            case "label-not-in-project":
            case "labels-share-group":
              expect(patch.labelIds?.length).toBeGreaterThan(0);
              break;
            case "actor-not-member":
              expect(outcome.actorIds.length).toBeGreaterThan(0);
              for (const id of outcome.actorIds) {
                expect(members.includes(id)).toBe(false);
                expect([patch.assigneeId, patch.delegateId]).toContain(id);
              }
              break;
            case "handoff-without-change":
              expect(patch.handoffNote).toBeDefined();
              expect(outcome).toMatchObject({
                assigneeId: base.task.assigneeId,
                delegateId: base.task.delegateId,
              });
              break;
          }
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
