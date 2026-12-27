import type {
  ActorId,
  CommentId,
  Handle,
  ProjectId,
  StatusId,
  Task,
  TaskChangeId,
  TaskId,
  TaskIdentifier,
} from "@resolay/schema";
export type PatchName =
  | "assign-ada"
  | "assign-bob"
  | "clear-assignee"
  | "delegate-ada"
  | "delegate-bob"
  | "clear-delegate"
  | "hand-back"
  | "delegate-with-note"
  | "assign-and-delegate";
export type Actor = 0 | 1 | 2;
export type Departure = "left" | "deactivated" | "closed";
export type Operation = PatchName | Departure;
export type Assignment = { assignee: Actor; delegate: Actor; holder: Actor };
export const actorIds = [
  null,
  "00000000-0000-7000-8000-000000000011" as ActorId,
  "00000000-0000-7000-8000-000000000012" as ActorId,
] as const;
export const human = { id: actorIds[1], kind: "human" } as const;
export const system = {
  id: "00000000-0000-7000-8000-000000000013" as ActorId,
  kind: "system",
} as const;
export const people = [
  null,
  { ...human, handle: "ada" as Handle, displayName: "Ada" },
  {
    id: actorIds[2],
    kind: "human",
    handle: "bob" as Handle,
    displayName: "Bob",
  },
] as const;
export const projectId = "00000000-0000-7000-8000-000000000014" as ProjectId;
export const statusId = "00000000-0000-7000-8000-000000000015" as StatusId;
export const changeId = "00000000-0000-7000-8000-000000000016" as TaskChangeId;
export const commentId = "00000000-0000-7000-8000-000000000017" as CommentId;
export const at = "2026-01-01T00:00:00.000Z";
export const taskFixture: Task = {
  id: "00000000-0000-7000-8000-000000000001" as TaskId,
  identifier: "MODEL-1" as TaskIdentifier,
  projectId,
  outcomeId: null,
  number: 1,
  creatorId: human.id,
  title: "Model task",
  description: "",
  statusId,
  priority: 0,
  assigneeId: null,
  delegateId: null,
  holderId: null,
  parentId: null,
  labelIds: [],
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
  pullRequestCount: 0,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
  createdAt: "2025-12-01T00:00:00.000Z",
  updatedAt: "2025-12-15T00:00:00.000Z",
  version: 1,
};

export const standingFixture = {
  statusType: "backlog",
  statusSince: at,
  holderSince: null,
  awaitsHolder: false,
  handedBack: false,
} as const;

export const targets: Record<PatchName, number> = {
  "assign-ada": 1,
  "assign-bob": 2,
  "clear-assignee": 0,
  "delegate-ada": 1,
  "delegate-bob": 2,
  "clear-delegate": 0,
  "hand-back": 0,
  "delegate-with-note": 2,
  "assign-and-delegate": 3,
};

export function isDeparture(name: Operation): name is Departure {
  return name === "left" || name === "deactivated" || name === "closed";
}

export function desiredNote(name: Operation): string | null {
  if (name === "hand-back") return "Back to you.";
  if (name === "delegate-with-note") return "Please take this, @bob.";
  if (name === "assign-and-delegate") return "Please pair on this.";
  if (name === "left")
    return "@bob left the team, so the task returns to its assignee.";
  if (name === "deactivated")
    return "@bob was deactivated, so the task returns to its assignee.";
  if (name === "closed")
    return "@bob has not joined the team, which is now private, so the task returns to its assignee.";
  return null;
}

export function expectedAssignment(
  name: Operation,
  before: Assignment,
): Assignment {
  const assignee =
    name === "assign-ada" || name === "assign-and-delegate"
      ? 1
      : name === "assign-bob"
        ? 2
        : name === "clear-assignee"
          ? 0
          : before.assignee;
  const nominated =
    name === "delegate-ada"
      ? 1
      : name === "delegate-bob" ||
          name === "delegate-with-note" ||
          name === "assign-and-delegate"
        ? 2
        : name === "hand-back" || name === "clear-delegate" || isDeparture(name)
          ? 0
          : before.delegate;
  const delegate = nominated === assignee ? 0 : nominated;
  return { assignee, delegate, holder: delegate || assignee };
}

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  if (value === null || typeof value !== "object") return value;
  return Object.keys(value)
    .sort()
    .map((key) => [key, comparable((value as Record<string, unknown>)[key])]);
}

export function payloadKey(payload: unknown): string {
  return JSON.stringify(comparable(payload));
}

export function expectedPayload(
  name: Operation,
  before: Assignment,
  after: Assignment,
  body: string | null,
) {
  const assigned = before.assignee !== after.assignee;
  const delegated = before.delegate !== after.delegate;
  if (!assigned && !delegated)
    return {
      updatedAt: taskFixture.updatedAt,
      change: null,
      handoff: null,
      events: [],
    };
  const by = isDeparture(name) ? system : human;
  const task = {
    ...taskFixture,
    assigneeId: actorIds[after.assignee],
    delegateId: actorIds[after.delegate],
    holderId: actorIds[after.holder],
    updatedAt: at,
    version: 2,
  };
  const change = {
    id: changeId,
    taskId: task.id,
    actorId: by.id,
    createdAt: at,
    relay: true,
    changes: {
      ...(assigned && {
        assigneeId: { from: actorIds[before.assignee], to: task.assigneeId },
      }),
      ...(delegated && {
        delegateId: { from: actorIds[before.delegate], to: task.delegateId },
      }),
    },
  };
  const handoff =
    body === null
      ? null
      : {
          id: commentId,
          taskId: task.id,
          authorId: by.id,
          parentId: null,
          body,
          createdAt: at,
          editedAt: null,
          deletedAt: null,
          type: "handoff",
          changeId,
          resolvedById: null,
          resolvedAt: null,
        };
  const envelope = {
    actor: by,
    taskId: task.id,
    projectId,
    subject: { type: "task", id: task.id },
  };
  const handoffData = { object: task, change, handoff };
  const events = [
    {
      ...envelope,
      type: "task.updated",
      data: {
        object: task,
        previous: {
          ...(assigned && { assigneeId: actorIds[before.assignee] }),
          ...(delegated && { delegateId: actorIds[before.delegate] }),
          ...(before.holder !== after.holder && {
            holderId: actorIds[before.holder],
          }),
        },
      },
    },
    ...(assigned
      ? [
          {
            ...envelope,
            type: "task.assigned",
            data: {
              ...handoffData,
              assignee: {
                previous: people[before.assignee],
                current: people[after.assignee],
              },
              delegate: people[after.delegate],
            },
          },
        ]
      : []),
    ...(delegated
      ? [
          {
            ...envelope,
            type: "task.delegated",
            data: {
              ...handoffData,
              delegate: {
                previous: people[before.delegate],
                current: people[after.delegate],
              },
              assignee: people[after.assignee],
            },
          },
        ]
      : []),
    ...(handoff
      ? [
          {
            ...envelope,
            type: "comment.created",
            subject: { type: "comment", id: handoff.id },
            data: {
              object: handoff,
              mentions:
                isDeparture(name) || name === "delegate-with-note"
                  ? [actorIds[2]]
                  : [],
            },
          },
        ]
      : []),
  ];
  return { updatedAt: at, change, handoff, events };
}
