import {
  ActorId,
  type ActorRef,
  CommentId,
  Handle,
  LabelId,
  ProjectId,
  StatusId,
  StatusType,
  type Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
import fc from "fast-check";
import { expect, test } from "vitest";
import {
  applyTaskPatch,
  type LabelPlacement,
  noGraph,
  type StatusOption,
  type TaskContext,
  type Writer,
} from "../src/domain/tasks.ts";

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const source = ProjectId.parse(uuid("00000001", 1));
const target = ProjectId.parse(uuid("00000001", 2));

const people: ActorRef[] = ["ada", "bo", "cy", "di"].map((handle, i) => ({
  id: ActorId.parse(uuid("00000002", i)),
  kind: "human",
  handle: Handle.parse(handle),
  displayName: handle,
}));
const mover: Writer = { id: people[0]?.id as ActorId, kind: "human" };
const names = ["Backlog", "Todo", "Doing", "Review", "Done", "Dropped"];
const typesThatNeverRunOut = StatusType.options.filter(
  (type) => type !== "triage",
);
const closedTypes: ReadonlySet<StatusType> = new Set(["completed", "canceled"]);

const statusList = (projectId: ProjectId, offset: number) =>
  fc
    .uniqueArray(
      fc.record({
        name: fc.constantFrom(...names),
        type: fc.constantFrom(...StatusType.options),
      }),
      { maxLength: 6, selector: (status) => status.name },
    )
    .map((drafts) => [
      ...drafts,
      ...typesThatNeverRunOut
        .filter((type) => !drafts.some((draft) => draft.type === type))
        .map((type) => ({ name: type, type })),
    ])
    .map((drafts): StatusOption[] =>
      drafts.map((draft, i) => ({
        ...draft,
        id: StatusId.parse(uuid("00000003", offset + i)),
        projectId,
      })),
    );

const placements: [LabelId, LabelPlacement][] = [
  [LabelId.parse(uuid("00000005", 1)), { projectId: null, groupId: null }],
  [LabelId.parse(uuid("00000005", 2)), { projectId: null, groupId: null }],
  [LabelId.parse(uuid("00000005", 3)), { projectId: source, groupId: null }],
  [LabelId.parse(uuid("00000005", 4)), { projectId: source, groupId: null }],
];
const labels = new Map(placements);
const holder = fc.option(fc.constantFrom(...people.map((ref) => ref.id)), {
  nil: null,
});

const scenario = fc
  .record({
    sourceStatuses: statusList(source, 0),
    targetStatuses: statusList(target, 100),
    labelIds: fc.subarray(placements.map(([id]) => id)),
    assigneeId: holder,
    delegateId: holder,
    members: fc.subarray(people.map((ref) => ref.id)),
  })
  .chain((drafted) =>
    fc
      .constantFrom(...drafted.sourceStatuses)
      .map((status) => ({ ...drafted, status })),
  );

const typeRank = (type: StatusType) => StatusType.options.indexOf(type);

test("a move lands the task in the target with a target status chosen by name, then type, then nearest type, among the closed statuses only when the task is closed, or the first triage status for an open task moved by an outsider, keeps only workspace labels and member holders, and writes one history entry", () => {
  fc.assert(
    fc.property(scenario, (drafted) => {
      const delegateId =
        drafted.delegateId === drafted.assigneeId ? null : drafted.delegateId;
      const before: Task = {
        id: TaskId.parse(uuid("00000006", 1)),
        identifier: TaskIdentifier.parse("SRC-4"),
        projectId: source,
        number: 4,
        title: "Moves",
        description: "",
        statusId: drafted.status.id,
        priority: 0,
        assigneeId: drafted.assigneeId,
        delegateId,
        holderId: delegateId ?? drafted.assigneeId,
        creatorId: mover.id,
        parentId: null,
        labelIds: [...drafted.labelIds].sort(),
        dueOn: null,
        isBlocked: false,
        childCounts: {
          triage: 0,
          backlog: 0,
          unstarted: 0,
          started: 0,
          completed: 0,
          canceled: 0,
        },
        version: 3,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        completedAt: null,
        canceledAt: null,
        archivedAt: null,
      };
      const context: TaskContext = {
        statuses: [...drafted.targetStatuses, ...drafted.sourceStatuses],
        labels,
        actors: new Map(people.map((ref) => [ref.id, ref])),
        mentions: [],
        graph: noGraph,
        at: "2026-12-06T00:00:00.000Z",
        ids: {
          change: TaskChangeId.parse(uuid("00000007", 1)),
          comment: CommentId.parse(uuid("00000008", 1)),
        },
      };
      const write = applyTaskPatch(
        {
          kind: "update",
          task: before,
          destination: {
            projectId: target,
            number: 9,
            identifier: TaskIdentifier.parse("DST-9"),
          },
        },
        {},
        mover,
        new Set(drafted.members),
        context,
      );
      if ("problem" in write) throw new Error(write.problem);
      const { task, change } = write;
      expect(task).toMatchObject({
        projectId: target,
        number: 9,
        identifier: "DST-9",
        version: 4,
      });

      const closed = closedTypes.has(drafted.status.type);
      const candidates = closed
        ? drafted.targetStatuses.filter((status) =>
            closedTypes.has(status.type),
          )
        : drafted.targetStatuses;
      const landed = candidates.find((status) => status.id === task.statusId);
      expect(landed).toBeDefined();
      const triage = drafted.targetStatuses.find(
        (status) => status.type === "triage",
      );
      const sameName = candidates.find(
        (status) => status.name === drafted.status.name,
      );
      const distance = (type: StatusType) =>
        Math.abs(typeRank(type) - typeRank(drafted.status.type));
      if (!closed && triage && !drafted.members.includes(mover.id)) {
        expect(landed).toBe(triage);
      } else if (sameName) {
        expect(landed).toBe(sameName);
      } else {
        const nearest = Math.min(
          ...candidates.map((status) => distance(status.type)),
        );
        expect(distance(landed?.type ?? "triage")).toBe(nearest);
        expect(candidates.find((status) => status.type === landed?.type)).toBe(
          landed,
        );
      }

      expect(task.labelIds).toEqual(
        before.labelIds.filter((id) => labels.get(id)?.projectId === null),
      );
      for (const field of ["assigneeId", "delegateId"] as const) {
        const kept = before[field];
        expect(task[field]).toBe(
          kept !== null && drafted.members.includes(kept) ? kept : null,
        );
      }
      expect(task.holderId).toBe(task.delegateId ?? task.assigneeId);
      expect(change?.changes).toMatchObject({
        projectId: { from: source, to: target },
        identifier: { from: "SRC-4", to: "DST-9" },
      });
      expect(change?.relay).toBe(
        task.assigneeId !== before.assigneeId ||
          task.delegateId !== before.delegateId,
      );
      expect(
        write.events.filter((event) => event.projectId !== target),
      ).toEqual([]);
    }),
    { numRuns: 500 },
  );
});
