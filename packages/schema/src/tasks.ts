import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorSummary } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { fromYearOne, Instant } from "./dates.ts";
import { LabelId } from "./labels.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey } from "./projects.ts";
import { ReactionSummary } from "./reactions.ts";
import { StatusId } from "./status-id.ts";
import { StatusType } from "./statuses.ts";
import { teamAlias } from "./team-input.ts";
import { ViewId } from "./view-id.ts";

export const TaskId = brandedId("TaskId");
export type TaskId = z.infer<typeof TaskId>;

export const taskIdentifierPattern = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]{0,8})$/;

export const TaskIdentifier = z
  .string()
  .regex(taskIdentifierPattern, {
    error:
      "Use the project key, a hyphen, and the task number, such as ENG-42.",
  })
  .brand<"TaskIdentifier">()
  .openapi("TaskIdentifier", { example: "ENG-42" });
export type TaskIdentifier = z.infer<typeof TaskIdentifier>;

export const TaskRef = z.union([TaskId, TaskIdentifier]).openapi("TaskRef", {
  description:
    "A task's UUID or its identifier, such as ENG-42. Every identifier the task had before a move or a project key change keeps resolving to it, and responses carry the current one.",
});
export type TaskRef = z.infer<typeof TaskRef>;

export const TaskChangeId = brandedId("TaskChangeId");
export type TaskChangeId = z.infer<typeof TaskChangeId>;

export const CommentId = brandedId("CommentId");
export type CommentId = z.infer<typeof CommentId>;

export const DependencyId = brandedId("DependencyId");
export type DependencyId = z.infer<typeof DependencyId>;

export const Priority = z.int().min(0).max(4).openapi("Priority", {
  description: "0 none, 1 urgent, 2 high, 3 medium, 4 low.",
});
export type Priority = z.infer<typeof Priority>;

export const DueOn = fromYearOne(z.iso.date()).openapi("DueOn", {
  example: "2026-12-31",
});

export const ActorRef = ActorSummary.pick({
  id: true,
  kind: true,
  handle: true,
  displayName: true,
}).openapi("ActorRef");
export type ActorRef = z.infer<typeof ActorRef>;

const nullableOutcomeId = z.union([OutcomeId, z.null()]);

export const pullRequestUrlPattern =
  /^https:\/\/github\.com\/([A-Za-z0-9_](?:[A-Za-z0-9_-]{0,37}[A-Za-z0-9_])?)\/(?!\.{1,2}\/|[^/]*\.[Gg][Ii][Tt]\/)([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})(?:[/?#].*)?$/;

export const PullRequestUrl = z
  .string()
  .regex(pullRequestUrlPattern, {
    error:
      "Use the full address of a GitHub pull request, such as https://github.com/acme/web/pull/128.",
  })
  .openapi("PullRequestUrl", {
    description:
      "The full `https` address of a pull request on github.com. It is stored and answered in lower case, without anything after the number.",
    example: "https://github.com/acme/web/pull/128",
  });

export const pullRequestsPerTask = 20;

export const PullRequestDetails = z
  .object({
    title: z.string(),
    state: z.enum(["open", "closed", "merged"]),
    draft: z.boolean(),
    review: z.enum(["none", "requested", "approved", "changesRequested"]),
    checks: z.enum(["none", "pending", "passing", "failing"]),
    readAt: z.iso.datetime(),
  })
  .openapi("PullRequestDetails");
export type PullRequestDetails = z.infer<typeof PullRequestDetails>;

export const PullRequestLinkKind = z.enum(["closes", "contributes", "relates"]);
export type PullRequestLinkKind = z.infer<typeof PullRequestLinkKind>;

export const PullRequestLink = z
  .object({
    url: z.string(),
    repository: z.string().openapi({ example: "acme/web" }),
    number: z.int().min(1),
    title: z.nullable(z.string()),
    addedById: ActorId,
    addedAt: z.iso.datetime(),
    details: z.nullable(PullRequestDetails).optional().openapi({
      description:
        "`null` unless the connected GitHub App is installed on the repository and listed it in the last 10 minutes.",
    }),
    automatic: z.boolean().optional().openapi({
      description:
        "`true` when the server added the link because the pull request names the task.",
    }),
    kind: PullRequestLinkKind.optional().openapi({
      description:
        "How the pull request named the task when the link was added. A link that someone added answers `closes`.",
    }),
  })
  .openapi("PullRequestLink", {
    description:
      "A pull request linked to the task. `title` is the one typed for this link.",
  });
export type PullRequestLink = z.infer<typeof PullRequestLink>;

const taskFields = {
  title: z.string(),
  description: z.string().openapi({ description: "Markdown." }),
  statusId: StatusId,
  priority: Priority,
  assigneeId: z.nullable(ActorId).openapi({
    description: "The accountable actor, human or agent.",
  }),
  delegateId: z.nullable(ActorId).openapi({
    description:
      "The actor who holds the ball now. Null means the assignee holds it. Never equal to `assigneeId`.",
  }),
  parentId: z.nullable(TaskId).openapi({
    description: "The parent task, or null for a top-level task.",
  }),
  labelIds: z.array(LabelId),
  dueOn: z.nullable(DueOn),
  outcomeId: nullableOutcomeId.default(null),
};

export const TaskField = z
  .enum([
    "title",
    "description",
    "statusId",
    "priority",
    "assigneeId",
    "delegateId",
    "parentId",
    "labelIds",
    "dueOn",
    "outcomeId",
  ])
  .openapi("TaskField", {
    description: "A field a client can write on a task.",
  });
export type TaskField = z.infer<typeof TaskField>;

const childCount = z.int().min(0);

export const ChildCounts = z
  .object({
    triage: childCount,
    backlog: childCount,
    unstarted: childCount,
    started: childCount,
    completed: childCount,
    canceled: childCount,
  })
  .openapi("ChildCounts", {
    description:
      "The task's direct children by status type, including archived ones. An answer counts those that the caller can read, and an event those in the task's own Team.",
  });
export type ChildCounts = z.infer<typeof ChildCounts>;

export const Task = z
  .object({
    id: TaskId,
    identifier: TaskIdentifier,
    projectId: ProjectId,
    number: z.int().min(1),
    ...taskFields,
    holderId: z.nullable(ActorId).openapi({
      description: "`delegateId ?? assigneeId`, the actor who holds the ball.",
    }),
    creatorId: ActorId,
    isBlocked: z.boolean().openapi({
      description:
        "True while the task is open and one of its blockers is neither `completed` nor `canceled`.",
    }),
    childCounts: ChildCounts,
    pullRequestCount: z.int().min(0).default(0).openapi({
      description: "The number of pull requests linked to the task.",
    }),
    pullRequestState: z
      .nullable(PullRequestDetails.shape.state)
      .optional()
      .openapi({
        description:
          "`open` while one of the linked pull requests is open, else `merged` when one is merged, else `closed`. `null` when no link shows `details`. Events leave it out.",
      }),
    pullRequestDraft: z.boolean().optional().openapi({
      description:
        "True when `pullRequestState` is `open` and every open linked pull request is a draft, and absent otherwise. Events leave it out.",
    }),
    statusSince: z.iso.datetime().optional().openapi({
      description:
        "Since when the task has its status. A move to another project starts it again, because the status is a new one. Events leave it out.",
    }),
    holderSince: z.iso.datetime().nullable().optional().openapi({
      description:
        "Since when `holderId` holds the task, or since it was reopened when that was later. `null` without a holder. Events leave it out.",
    }),
    waitingSince: z.iso.datetime().optional().openapi({
      description:
        "Since when the task waits for its holder. Omitted while the task does not wait. Events leave it out.",
    }),
    isWaiting: z.boolean().optional().openapi({
      description:
        "True while the task waits for its holder: it is `unstarted` or `started`, or in any open status when an agent that held it gave it to the holder. It is neither blocked nor archived, another actor or the server gave it to the holder or reopened it, and the holder has not changed its status since. Events leave it out.",
    }),
    version: z.int().min(1).openapi({
      description: "Bumped on every write. The `ETag` carries it.",
    }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    completedAt: z.iso.datetime().nullable(),
    canceledAt: z.iso.datetime().nullable(),
    archivedAt: z.iso.datetime().nullable(),
  })
  .openapi("Task");
export type Task = z.infer<typeof Task>;

export const ResolvedStatusType = StatusType.extract([
  "completed",
  "canceled",
]).openapi("ResolvedStatusType");
export type ResolvedStatusType = z.infer<typeof ResolvedStatusType>;

export const HiddenTask = z
  .object({ id: TaskId, hidden: z.literal(true) })
  .openapi("HiddenTask", {
    description:
      "A task the caller cannot read, named by its ID only: no identifier, title, or status. It stands wherever a readable task would be named: graph nodes, the `blockers` and `children` of events, and the path of a `dependency-cycle` problem.",
  });
export type HiddenTask = z.infer<typeof HiddenTask>;

export const ResolvedTask = z
  .object({
    id: TaskId,
    identifier: TaskIdentifier,
    projectId: ProjectId,
    outcomeId: taskFields.outcomeId,
    statusType: ResolvedStatusType,
  })
  .openapi("ResolvedTask", {
    description: "A task in a `completed` or `canceled` status.",
  });
export type ResolvedTask = z.infer<typeof ResolvedTask>;

export const ResolvedOrHiddenTask = z
  .union([ResolvedTask, HiddenTask])
  .openapi("ResolvedOrHiddenTask");
export type ResolvedOrHiddenTask = z.infer<typeof ResolvedOrHiddenTask>;

export const Dependency = z
  .object({
    id: DependencyId,
    blockerId: TaskId,
    blockedId: TaskId,
    createdById: ActorId,
    createdAt: z.iso.datetime(),
  })
  .openapi("Dependency", {
    description:
      "A `blocks` edge: the task `blockedId` waits for the task `blockerId`.",
  });
export type Dependency = z.infer<typeof Dependency>;

export const CreateDependency = z
  .strictObject({
    blockerId: TaskRef.openapi({
      description:
        "The UUID or identifier of the task that blocks this one. It may be in another project the caller can read.",
    }),
  })
  .openapi("CreateDependency");
export type CreateDependency = z.infer<typeof CreateDependency>;

function fieldChange<Value extends z.ZodType>(value: Value) {
  return z.object({ from: z.nullable(value), to: value }).optional();
}

export const TaskChanges = z
  .object({
    title: fieldChange(taskFields.title),
    description: fieldChange(taskFields.description),
    statusId: fieldChange(taskFields.statusId),
    priority: fieldChange(taskFields.priority),
    assigneeId: fieldChange(taskFields.assigneeId),
    delegateId: fieldChange(taskFields.delegateId),
    parentId: fieldChange(taskFields.parentId),
    labelIds: fieldChange(taskFields.labelIds),
    dueOn: fieldChange(taskFields.dueOn),
    outcomeId: fieldChange(nullableOutcomeId)
      .unwrap()
      .extend({
        fromHidden: HiddenTask.pick({ hidden: true }).optional(),
        toHidden: HiddenTask.pick({ hidden: true }).optional(),
      })
      .optional(),
    projectId: fieldChange(ProjectId).openapi({
      description: "Set when the task moved to another project.",
    }),
    identifier: fieldChange(TaskIdentifier).openapi({
      description:
        "Set when the task moved to another project. The earlier identifier keeps resolving to the task.",
    }),
    archivedAt: fieldChange(z.iso.datetime().nullable()).openapi({
      description: "Set by an archive, and cleared by a restore.",
    }),
    blockerIds: fieldChange(z.array(TaskId)).openapi({
      description:
        "The tasks this task waits for, before and after a dependency was added or removed.",
    }),
    blockingIds: fieldChange(z.array(TaskId)).openapi({
      description:
        "The tasks that wait for this task, before and after a dependency was added or removed.",
    }),
    pullRequest: z
      .object({
        from: z.nullable(z.string()),
        to: z.nullable(z.string()),
        stage: z.enum(["draft", "opened", "review", "merged"]).optional(),
      })
      .optional()
      .openapi({
        description:
          "The address of a pull request that was linked, as `to`, or unlinked, as `from`, with null as the other side. Both sides hold the address when the pull request changed the status, and `stage` is where the pull request then stood.",
      }),
  })
  .openapi("TaskChanges", {
    description:
      "The changed fields only. `from` is null for every field of a new task. A task another reader cannot read is named by its ID only.",
  });
export type TaskChanges = z.infer<typeof TaskChanges>;

export const TaskChange = z
  .object({
    id: TaskChangeId,
    taskId: TaskId,
    actorId: ActorId,
    createdAt: z.iso.datetime(),
    changes: TaskChanges,
    byServer: z.boolean().optional().openapi({
      description:
        "True in a task's history when the server made the change itself, and absent otherwise.",
    }),
    relay: z.boolean().openapi({
      description:
        "True when the write changed `assigneeId` or `delegateId`, which makes it an entry of the relay trail.",
    }),
  })
  .openapi("TaskChange");
export type TaskChange = z.infer<typeof TaskChange>;

export const CommentType = z
  .enum(["comment", "handoff", "agent_progress"])
  .openapi("CommentType");
export type CommentType = z.infer<typeof CommentType>;

const commentFields = {
  id: CommentId,
  taskId: TaskId,
  authorId: ActorId,
  parentId: z.nullable(CommentId).openapi({
    description: "The comment this one answers, on the same task.",
  }),
  body: z.string().openapi({
    description: "Markdown. Empty once the comment is deleted.",
  }),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable(),
  deletedAt: z.iso.datetime().nullable(),
  reactions: z.array(ReactionSummary).optional(),
};

export const HandoffComment = z
  .object({
    ...commentFields,
    type: z.literal("handoff"),
    changeId: TaskChangeId,
    resolvedById: z.null().default(null),
    resolvedAt: z.null().default(null),
  })
  .openapi("HandoffComment", {
    description: "The note on one hand-off, linked to its change.",
  });
export type HandoffComment = z.infer<typeof HandoffComment>;

const PlainComment = z.object({
  ...commentFields,
  type: z.literal("comment"),
  changeId: z.null(),
  resolvedById: z.union([ActorId, z.null()]).default(null),
  resolvedAt: z.iso.datetime().nullable().default(null),
});

const AgentProgressComment = z.object({
  ...commentFields,
  type: z.literal("agent_progress"),
  changeId: z.null(),
  resolvedById: z.union([ActorId, z.null()]).default(null),
  resolvedAt: z.iso.datetime().nullable().default(null),
});

export const Comment = z
  .discriminatedUnion("type", [
    PlainComment,
    HandoffComment,
    AgentProgressComment,
  ])
  .openapi("Comment");
export type Comment = z.infer<typeof Comment>;

export const DiscussionComment = z
  .discriminatedUnion("type", [PlainComment, AgentProgressComment])
  .openapi("DiscussionComment", {
    description: "A comment that is not a hand-off note.",
  });
export type DiscussionComment = z.infer<typeof DiscussionComment>;

export const ChangeTimelineItem = z
  .object({
    kind: z.literal("change"),
    change: TaskChange,
    handoff: z.nullable(HandoffComment).openapi({
      description:
        "The write's hand-off note. A deleted note keeps its place with an empty body and `deletedAt` set.",
    }),
  })
  .openapi("ChangeTimelineItem");
export type ChangeTimelineItem = z.infer<typeof ChangeTimelineItem>;

export const CommentTimelineItem = z
  .object({ kind: z.literal("comment"), comment: DiscussionComment })
  .openapi("CommentTimelineItem");
export type CommentTimelineItem = z.infer<typeof CommentTimelineItem>;

export const TimelineItem = z
  .discriminatedUnion("kind", [ChangeTimelineItem, CommentTimelineItem])
  .openapi("TimelineItem");
export type TimelineItem = z.infer<typeof TimelineItem>;

export const TaskTitle = z.string().trim().min(1).max(500);

export const HandoffNote = z.string().trim().min(1).max(20_000).openapi({
  description:
    "Markdown, stored as a `handoff` comment linked to this write's change. Only a write that changes `assigneeId` or `delegateId` may carry one.",
});

const writableFields = {
  title: TaskTitle,
  description: z.string().max(100_000).openapi({ description: "Markdown." }),
  statusId: StatusId,
  priority: Priority,
  assigneeId: z.nullable(ActorId).openapi({
    description:
      "An active member of the task's project, an active person when the project is public, or null.",
  }),
  delegateId: z.nullable(ActorId).openapi({
    description:
      "An active member of the task's project, an active person when the project is public, or null to hand the task back to its assignee. The assignee itself is stored as null.",
  }),
  parentId: z.nullable(TaskRef).openapi({
    description:
      "The parent task's UUID or identifier, or null to detach the task. The parent may be in another project the caller can read, and may not be the task itself or one of its descendants.",
  }),
  labelIds: z.array(LabelId).max(50).openapi({
    description:
      "Workspace-wide labels or labels of the task's project, at most one per group. Replaces the task's labels.",
  }),
  dueOn: z.nullable(DueOn),
  outcomeId: nullableOutcomeId.openapi({
    description:
      "The shared project, or null to unlink the task. The task's team must take part. When moving the task, this is checked against the target team.",
  }),
  handoffNote: HandoffNote,
};

const taskRefs = (description: string) =>
  z.array(TaskRef).max(50).openapi({ description });

const removalsFirst = "Removals apply before additions.";

const dependencyRemovals = {
  removeBlocks: taskRefs(
    `Tasks this task stops blocking, by UUID or identifier. ${removalsFirst}`,
  ),
  removeBlockedBy: taskRefs(
    `Tasks to remove as blockers of this task, by UUID or identifier. ${removalsFirst}`,
  ),
};

const appendOnly =
  "by UUID or identifier, in any project the caller can read. Append-only: existing dependencies are never removed.";

const dependencyAdditions = {
  blocks: taskRefs(`Tasks this task blocks, ${appendOnly}`),
  blockedBy: taskRefs(`Tasks that block this task, ${appendOnly}`),
};

const pullRequestEdits = {
  pullRequests: z
    .array(
      z.strictObject({
        url: PullRequestUrl,
        title: z.string().trim().min(1).max(256).optional(),
      }),
    )
    .max(pullRequestsPerTask)
    .openapi({
      description: `Pull requests to link, each with an optional title. Linking a linked address again changes nothing without a title and replaces the title with one. More than ${pullRequestsPerTask} in one request answer \`400\`, and a write that would leave more than ${pullRequestsPerTask} on the task answers \`422 too-many-pull-requests\`.`,
    }),
  removePullRequests: z
    .array(PullRequestUrl)
    .max(pullRequestsPerTask)
    .openapi({
      description: `Pull requests to unlink, by address. ${removalsFirst} An address that is linked again afterwards is a new link without the earlier title.`,
    }),
};

const relatedEdits = {
  related: z.array(TaskRef).max(100).openapi({
    description:
      "Tasks to relate to this task, by UUID or identifier, in any project the caller can read. Symmetric and idempotent.",
  }),
  removeRelated: z
    .array(TaskRef)
    .max(100)
    .openapi({
      description: `Related tasks to unlink, by UUID or identifier. ${removalsFirst}`,
    }),
};

export const UpdateTask = z
  .strictObject({
    projectId: ProjectId.openapi({
      description:
        "Moves the task to this project, which the caller must be able to read. The task gets the project's next number and a new identifier, and the old identifier keeps resolving to it. Unless the request names them, the status becomes the project's status of the same name, else its first status of the same type, else its first status of the nearest type; labels of the old project are dropped; and an assignee or delegate who is not an active member of the project is cleared. When the request names no `statusId`, a completed or canceled task gets a completed or canceled status, and a caller who is not a member of the project moves an open task into its first `triage` status, when it has one. The parent and the dependencies stay. The sub-tasks move along when every sub-task that is not archived is in the task's project, and each moved sub-task applies the same rule to its own sub-tasks. A moved sub-task changes as if it moved alone, so the other fields of the request apply only to this task. This task takes the first new number, then its sub-tasks take the next ones, level by level in ID order. The answer is this task.",
    }),
    ...writableFields,
    duplicateOf: z.union([TaskRef, z.null()]).openapi({
      description:
        "Send alone to mark this task as a duplicate and cancel it. Send null to remove the link and restore the prior status.",
    }),
    ...dependencyRemovals,
    ...dependencyAdditions,
    ...relatedEdits,
    ...pullRequestEdits,
  })
  .partial()
  .refine(
    (fields) =>
      fields.duplicateOf === undefined ||
      Object.values(fields).filter((value) => value !== undefined).length === 1,
    {
      path: ["duplicateOf"],
      message: "Send duplicateOf on its own.",
    },
  )
  .openapi("UpdateTask", { description: "The fields to change." });
export type UpdateTask = z.infer<typeof UpdateTask>;

export const CreateTask = z
  .strictObject({
    projectId: ProjectId,
    ...writableFields,
    ...dependencyAdditions,
    pullRequests: pullRequestEdits.pullRequests,
  })
  .partial()
  .required({ projectId: true, title: true })
  .openapi("CreateTask", {
    description:
      "Without `statusId`, the task gets the project's first `triage` status, or its first `backlog` status when it has no triage.",
  });
export type CreateTask = z.infer<typeof CreateTask>;

export const CreateTaskRequest = teamAlias(CreateTask, "projectId", "teamId");
export const UpdateTaskRequest = teamAlias(UpdateTask, "projectId", "teamId");

export const TaskWriteResult = z
  .object({
    task: Task,
    change: z.nullable(ChangeTimelineItem).openapi({
      description:
        "The write's history entry for the task's fields, with its handoff comment, or null when no field changed. Each dependency that the write adds or removes records its own history entries on both of its tasks, so a write that only edits dependencies answers null. Each pull request that the write links or unlinks records its own history entry too.",
    }),
  })
  .openapi("TaskWriteResult");
export type TaskWriteResult = z.infer<typeof TaskWriteResult>;

export const SetTaskArchiveState = z
  .strictObject({
    archived: z.boolean().openapi({
      description: "`true` archives the task, and `false` restores it.",
    }),
  })
  .openapi("SetTaskArchiveState");
export type SetTaskArchiveState = z.infer<typeof SetTaskArchiveState>;

export const TaskArchiveState = z
  .object({
    task: Task,
    changed: z.boolean().openapi({
      description:
        "Whether this request archived or restored the task. `false` when the task was in that state already.",
    }),
  })
  .openapi("TaskArchiveState");
export type TaskArchiveState = z.infer<typeof TaskArchiveState>;

export const BooleanQuery = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

export const ActorFilter = z.union([z.literal("me"), ActorId]).openapi({
  description: "An actor ID, or `me` for the caller.",
});

export const taskSorts = [
  "updatedAt",
  "-updatedAt",
  "createdAt",
  "-createdAt",
  "priority",
  "-priority",
  "priorityDueOn",
  "manual",
  "myActivityAt",
  "-myActivityAt",
  "statusSince",
  "-statusSince",
  "holderSince",
  "-holderSince",
  "statusHolderSince",
  "finishedAt",
  "-finishedAt",
] as const;

export const TaskSort = z
  .enum(taskSorts, {
    error: (issue) =>
      issue.input === "-manual"
        ? "Use manual without a leading minus sign."
        : undefined,
  })
  .openapi("TaskSort", {
    description:
      "A leading `-` sorts descending. `manual` uses the team's shared order, and needs one team from `team`, `project` or `view`. `priority` puts urgent first and no priority last. `priorityDueOn` orders ties within a priority by earliest `dueOn`, with tasks without a due date last. `myActivityAt` needs `activity`. `statusSince` and `holderSince` put the longest first, and `holderSince` needs `waiting=true` or `holder`. `statusHolderSince` needs the same filter and sorts started tasks first, then unstarted, then all other statuses, with the longest held first within each group. `finishedAt` orders by `completedAt ?? canceledAt` with unfinished tasks last. Ties break by task ID in the same direction.",
  });
export type TaskSort = z.infer<typeof TaskSort>;

const joinedTasksDescription =
  "With true, keep only tasks of teams the caller has joined.";

export const JoinedTasks = z
  .boolean()
  .optional()
  .describe(joinedTasksDescription);

export const TaskListQuery = PageQuery.extend({
  joined: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description: joinedTasksDescription,
  }),
  view: ViewId.optional().openapi({
    description:
      "Keeps the tasks of this saved view. Other filters narrow them further. The order is that of `sort`, also when the view shows another one. Check that `view` in the answer names the view, because an older server ignores this parameter.",
  }),
  outcome: z
    .union([OutcomeId, z.literal("none")])
    .optional()
    .openapi({
      description:
        "A visible shared project's ID, or `none` for unlinked tasks.",
    }),
  project: ProjectKey.optional(),
  status: StatusId.optional(),
  statusType: z
    .union([StatusType, z.array(StatusType).min(1)])
    .transform((value) => (Array.isArray(value) ? value : [value]))
    .optional()
    .openapi({
      description:
        "Keeps tasks with this status type, or repeat to match any of several status types.",
    }),
  open: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` keeps tasks whose status type is neither `completed` nor `canceled`, and `false` keeps the others.",
  }),
  assignee: ActorFilter.optional(),
  delegate: ActorFilter.optional(),
  holder: ActorFilter.optional().openapi({
    description:
      "An actor ID, or `me`. `holder=me&open=true` lists the open tasks that are with the caller now.",
  }),
  subscriber: ActorFilter.optional().openapi({
    description:
      "An actor ID, or `me`. `subscriber=me` lists the tasks the caller is subscribed to.",
  }),
  creator: ActorFilter.optional().openapi({
    description: "An actor ID, or `me`. Keeps the tasks that actor created.",
  }),
  activity: z.literal("me").optional().openapi({
    description:
      "`me` keeps the tasks the caller created, changed or commented on, and the tasks the caller is the assignee or the delegate of whose status anyone changed. The task list then adds `myActivityAt` to each task.",
  }),
  label: LabelId.optional(),
  parent: TaskRef.optional().openapi({
    description: "Keeps the direct children of this task.",
  }),
  ancestor: TaskRef.optional().openapi({
    description:
      "Keeps every descendant of this task: its children, their children, and so on.",
  }),
  blocks: TaskRef.optional().openapi({
    description: "Keeps the tasks that block this task.",
  }),
  blockedBy: TaskRef.optional().openapi({
    description: "Keeps the tasks that this task blocks.",
  }),
  blocked: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description: "Keeps the tasks whose `isBlocked` matches.",
  }),
  waiting: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "Keeps the tasks whose `isWaiting` matches. An older server ignores this parameter, but answers `400` when `sort` is `holderSince` or `statusSince`.",
  }),
  pullRequest: PullRequestUrl.optional().openapi({
    param: {
      description:
        "Keeps the tasks linked to the pull request at this address. Letter case in the owner and repository, and anything after the number, make no difference.",
    },
  }),
  pullRequestState: PullRequestDetails.shape.state.optional().openapi({
    description: "Keeps the tasks whose `pullRequestState` has this value.",
  }),
  priority: z.coerce.number().int().min(0).max(4).optional(),
  updatedAfter: Instant.optional().openapi({
    description:
      "Keeps the tasks updated after this time, given with `Z` or a UTC offset such as `+09:00`. Percent-encode the offset sign in the query string, as in `%2B09:00`.",
  }),
  q: z.string().trim().min(1).max(200).optional().openapi({
    description:
      "Searches the title and the description, without regard to case. A query of up to 8 terms finds the tasks that contain every term, also inside a word. A longer query, a quoted phrase, `-word`, and `OR` compare whole words. A task identifier such as `ENG-42` also finds the task it names, current or from before a move or a key change. The full address of a GitHub pull request also finds the tasks linked to it.",
  }),
  archived: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` lists archived tasks only. Archived tasks are hidden otherwise.",
  }),
  rowContext: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "With true, add `parentIdentifier`, the current identifier of the readable parent (null without one).",
  }),
  holderActivity: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "With true, add `holderActedAt` to the open tasks that an agent holds. Needs a `limit` of at most 50. An older server ignores this parameter.",
  }),
  handoffLine: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description: "With true, include lastHandoff, statusName, and statusType.",
  }),
  comments: BooleanQuery.optional().openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "With `true` and `q`, also search live discussion comments and hand-off notes from two characters, or one Han character, except queries that only exclude words. Title matches come first, then description matches, then comment matches. Tasks matched only in a comment include `matchedComment`. An older server ignores this parameter.",
  }),
  sort: TaskSort.default("-updatedAt"),
});
export type TaskListQuery = z.infer<typeof TaskListQuery>;

export const TaskListInput = TaskListQuery.omit({ joined: true }).extend({
  team: ProjectKey.optional(),
  statusType: z
    .union([StatusType, z.array(StatusType).min(1)])
    .optional()
    .describe(
      "One status type, or an array of status types to match any of them.",
    ),
  comments: z
    .boolean()
    .optional()
    .describe(
      "With q, also search live discussion comments and hand-off notes from two characters, or one Han character, except queries that only exclude words. Title matches come first, then description matches, then comment matches, and comment matches include matchedComment.",
    ),
  handoffLine: z
    .boolean()
    .optional()
    .describe(
      "Include the latest hand-off and current status name and type in each row.",
    ),
  rowContext: z
    .boolean()
    .optional()
    .describe("Include parentIdentifier in full and compact rows."),
  holderActivity: z
    .boolean()
    .optional()
    .describe(
      "Include holderActedAt in full and compact rows of open tasks that an agent holds. Needs a limit of at most 50.",
    ),
});

export const ListedTask = Task.extend({
  duplicateOf: z.union([TaskIdentifier, z.null()]).optional(),
  lastHandoff: z
    .object({
      at: z.iso.datetime(),
      actorId: ActorId,
      text: z.string().nullable(),
    })
    .nullable()
    .optional(),
  statusName: z.string().optional(),
  statusType: StatusType.optional(),
  parentIdentifier: z.union([TaskIdentifier, z.null()]).optional(),
  myActivityAt: z.iso.datetime().optional().openapi({
    description:
      "Present with `activity` only: the time of the latest action that `activity` keeps the task for.",
  }),
  holderActedAt: z.iso.datetime().nullable().optional().openapi({
    description:
      "Present with `holderActivity` only, on open tasks that an agent holds: when that agent last changed the task, or wrote or edited a comment on it, since `holderSince`. `null` when it has not.",
  }),
  matchedComment: z
    .object({
      id: CommentId,
      excerpt: z.string(),
    })
    .optional()
    .openapi({
      description:
        "Present when `comments=true` matched the task only in a comment or hand-off note. Holds the comment ID and a plain-text excerpt around the match.",
    }),
});
export type ListedTask = z.infer<typeof ListedTask>;

export const TaskListPage = page(ListedTask).extend({
  view: z
    .object({ id: ViewId, version: z.int().positive() })
    .optional()
    .openapi({
      description:
        "Present with `view` only: the view and the version whose filter this page used.",
    }),
});
export type TaskListPage = z.infer<typeof TaskListPage>;

export const TaskSummary = z
  .object({
    id: TaskId,
    identifier: TaskIdentifier,
    projectId: ProjectId,
    outcomeId: taskFields.outcomeId,
    title: z.string(),
    statusType: StatusType,
    dueOn: taskFields.dueOn.optional(),
    assigneeId: z.nullable(ActorId),
    delegateId: z.nullable(ActorId),
    holderId: z.nullable(ActorId),
    isBlocked: z.boolean(),
    parentId: z.nullable(TaskId),
  })
  .openapi("TaskSummary");
export type TaskSummary = z.infer<typeof TaskSummary>;

export const GraphEdgeKind = z
  .enum(["parent", "blocks"])
  .openapi("GraphEdgeKind");
export type GraphEdgeKind = z.infer<typeof GraphEdgeKind>;

export const GraphEdge = z
  .object({ from: TaskId, to: TaskId, kind: GraphEdgeKind })
  .openapi("GraphEdge", {
    description:
      "A `parent` edge runs from a parent to its child. A `blocks` edge runs from a blocker to the task that waits for it.",
  });
export type GraphEdge = z.infer<typeof GraphEdge>;

export const graphNodeCap = 500;

export const GraphNode = z
  .union([TaskSummary, HiddenTask])
  .openapi("GraphNode");
export type GraphNode = z.infer<typeof GraphNode>;

export const TaskGraph = z
  .object({
    nodes: z.array(GraphNode).openapi({
      description:
        "The tasks the walk reached. A neighbor the caller cannot read is a `HiddenTask`, and the walk does not go past it.",
    }),
    edges: z.array(GraphEdge).openapi({
      description: "Every edge of the requested kinds between two nodes.",
    }),
    truncated: z.boolean().openapi({
      description: `True when the ${graphNodeCap}-node cap left out tasks the walk reached.`,
    }),
  })
  .openapi("TaskGraph");
export type TaskGraph = z.infer<typeof TaskGraph>;

export const GraphDirection = z
  .enum(["up", "down", "both"])
  .openapi("GraphDirection");
export type GraphDirection = z.infer<typeof GraphDirection>;

export const TaskGraphQuery = z.object({
  direction: GraphDirection.default("both").openapi({
    description:
      "`up` walks to parents and blockers, `down` to children and the tasks it blocks, and `both` does each walk.",
  }),
  depth: z.coerce.number().int().min(1).max(graphNodeCap).optional().openapi({
    description:
      "How many edges away from the task the walk goes. Without it, the walk goes as far as the node cap allows.",
  }),
  edges: z
    .string()
    .optional()
    .transform((value) =>
      value ? [...new Set(value.split(","))] : GraphEdgeKind.options,
    )
    .pipe(z.array(GraphEdgeKind).min(1))
    .openapi({
      type: "string",
      description: "Comma-separated edge kinds to follow. Both by default.",
      example: "parent,blocks",
    }),
  order: z.literal("topological").optional().openapi({
    description:
      "Sorts the nodes so that every blocker comes before the tasks it blocks. Without it, nodes come in the order the walk reached them, the task first.",
  }),
});
export type TaskGraphQuery = z.infer<typeof TaskGraphQuery>;

export const TaskInclude = z
  .enum(["relay", "graph", "comments", "pullRequests"])
  .openapi("TaskInclude");
export type TaskInclude = z.infer<typeof TaskInclude>;

export const latestCommentsShown = 20;

export const TaskReadQuery = z.object({
  include: z
    .string()
    .optional()
    .transform((value) =>
      value ? [...new Set(value.split(",").map((s) => s.trim()))] : [],
    )
    .pipe(z.array(TaskInclude))
    .openapi({
      type: "string",
      description:
        "Comma-separated parts to embed: `relay`, `graph`, `comments`, and `pullRequests`.",
      example: "relay,graph,comments",
    }),
});

export const TaskDetail = Task.extend({
  duplicateOf: z.union([TaskIdentifier, z.null()]).optional(),
  duplicates: z.array(TaskIdentifier).optional(),
  related: z.array(TaskSummary).optional().openapi({
    description: "Tasks related to this task that the caller can read.",
  }),
  relay: z.array(ChangeTimelineItem).optional().openapi({
    description:
      "With `include=relay`: the relay trail, oldest first, each hand-off with its note.",
  }),
  graph: TaskGraph.optional().openapi({
    description:
      "With `include=graph`: the parent, the children, the blockers, and the tasks this one blocks.",
  }),
  comments: z
    .array(DiscussionComment)
    .optional()
    .openapi({
      description: `With \`include=comments\`: the latest ${latestCommentsShown} comments that are not hand-off notes, oldest first.`,
    }),
  hasOlderComments: z.boolean().optional().openapi({
    description:
      "With `include=comments`: true when the task has discussion comments older than those in `comments`.",
  }),
  currentHandoff: z
    .object({ actorId: ActorId, at: z.iso.datetime(), body: z.string() })
    .optional()
    .openapi({
      description:
        "Who handed the open, unarchived task to the caller, when, and the note in Markdown. A note still appears while blocked. The holder changing the status or handing the task on clears it here.",
    }),
  sentHandoffId: CommentId.optional().openapi({
    description:
      "With `include=comments`: the ID of the caller's live note from the hand-off to the current holder.",
  }),
  pullRequests: z.array(PullRequestLink).optional().openapi({
    description:
      "With `include=pullRequests`: the linked pull requests, in the order they were linked. Links added in one write are ordered by address.",
  }),
}).openapi("TaskDetail");
export type TaskDetail = z.infer<typeof TaskDetail>;

export const Timeline = z
  .object({
    data: z.array(TimelineItem),
    lastSeq: z.number().int().min(0).optional().openapi({
      description:
        "The newest event sequence number of this task read before the entries. Every event of the task up to this number is reflected in `data`.",
    }),
  })
  .openapi("Timeline");
export type Timeline = z.infer<typeof Timeline>;

export const TimelineQuery = z.object({
  relay: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` returns the relay trail only: the changes of the assignee or the delegate, each with its note.",
  }),
});

export const IfMatch = z
  .string()
  .regex(/^(\*|"[0-9]+")$/, {
    error: 'Use the task\'s ETag, such as "3", or *.',
  })
  .openapi({
    description:
      "The `ETag` the client last saw. A task whose version moved answers 412.",
  });

export const IdempotencyKey = z.string().min(1).max(255).openapi({
  description:
    "Makes a retry safe for 24 hours. The same key with the same request replays the stored answer with `Idempotency-Replayed: true`.",
});

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const etagHeader = {
  ETag: {
    description: 'The task\'s version, such as "3".',
    schema: { type: "string" as const },
  },
};

const taskParams = z.object({ ref: TaskRef });
const writeHeaders = z.object({ "idempotency-key": IdempotencyKey.optional() });

const taskNotFound = problemResponse("No such task is visible to the caller.");
const writeForbidden = problemResponse(
  "The credentials lack the `tasks:write` scope, or the origin does not match.",
);
const keyStillRunning = problemResponse(
  "A request with the same `Idempotency-Key` is still running.",
);
const keyInUseRefusal =
  "`idempotency-key-in-use`: a request with the same `Idempotency-Key` is still running.";
const dependencyCycle =
  "`dependency-cycle`: the blocker of a dependency named in `blocks` or `blockedBy` already waits on the task it would block, directly or through other tasks. The problem's `cycle` lists the tasks around the cycle, starting and ending with that blocker: an identifier for each task the caller can read, and a `HiddenTask` for each other one.";
const taskWriteConflict = problemResponse(
  `\`task-tree-cycle\`: the parent is the task itself or one of its descendants. ${dependencyCycle} ${keyInUseRefusal}`,
);
const fieldRefusals =
  "`actor-not-member`: an assignee or delegate is not an active member of the project, nor an active person while it is public. `handoff-without-change`: a `handoffNote` on a write that changes neither the assignee nor the delegate; the problem carries the current `assigneeId` and `delegateId`. `status-not-in-project`, `label-not-in-project`, or `labels-share-group`. `team-not-in-outcome`: the outcome is unknown or the task's team does not take part. `outcome-archived`: the requested outcome is archived and cannot accept a new link. `too-many-pull-requests`: the task would link more than 20 pull requests.";
const keyReusedRefusal =
  "`idempotency-key-reused`: the key came with a different request.";
const writeRefused = problemResponse(`${fieldRefusals} ${keyReusedRefusal}`);
const updateRefused = problemResponse(
  `${fieldRefusals} \`invalid-duplicate\`: choose a different, unarchived original that is not canceled. Restore an archived copy and remove any other visible mark first. \`task-archived\`: neither task may be archived when adding a related link. \`dependency-on-itself\`: \`blocks\` or \`blockedBy\` names the task itself. ${keyReusedRefusal}`,
);

export const listTasksRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks",
  operationId: "listTasks",
  security: authenticated,
  request: { query: TaskListQuery },
  responses: {
    200: {
      description:
        "The tasks that the caller can read with these credentials, filtered and sorted.",
      ...json(TaskListPage),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: problemResponse(
      "No such team, outcome, view, or task named by a filter is visible to the caller.",
    ),
    422: problemResponse(
      "`view-filter-unsupported`: the view's filter has a condition that this server does not know.",
    ),
  },
});

export const getAgentTaskCountsRoute = createRoute({
  method: "get",
  path: "/api/v1/agent-task-counts",
  operationId: "getAgentTaskCounts",
  security: authenticated,
  responses: {
    200: {
      description: "Counts of visible open and blocked tasks held by agents.",
      ...json(
        z.object({
          open: z.int().nonnegative(),
          blocked: z.int().nonnegative(),
        }),
      ),
    },
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});

export const AgentTasksQuery = TaskListQuery.pick({
  blocked: true,
  view: true,
}).extend({
  after: ActorId.optional(),
});
export type AgentTasksQuery = z.infer<typeof AgentTasksQuery>;

export const AgentTasksPage = TaskListPage.pick({ view: true })
  .extend({
    data: z.array(
      TaskListPage.omit({ view: true }).extend({ agentId: ActorId }),
    ),
    nextAgent: ActorId.nullable(),
  })
  .openapi("AgentTasksPage");
export type AgentTasksPage = z.infer<typeof AgentTasksPage>;

export const listAgentTasksRoute = createRoute({
  method: "get",
  path: "/api/v1/agent-tasks",
  operationId: "listAgentTasks",
  security: authenticated,
  request: { query: AgentTasksQuery },
  responses: {
    ...listTasksRoute.responses,
    200: {
      description:
        "Up to 2,000 visible tasks in complete agent entries ordered by agent ID. Each entry starts with up to 50 open, unarchived tasks in statusHolderSince order. Pass nextAgent as after for more agents. For more tasks from an entry, pass nextCursor as cursor to GET /tasks with holder, open=true, sort=statusHolderSince, limit=50, rowContext=true and holderActivity=true. Keep the same blocked and view filters on either continuation.",
      ...json(AgentTasksPage),
    },
  },
});

export const taskSpanDays = 90;

const maxSpannedTasks = 50;

export const TaskSpansQuery = TaskListQuery.omit({
  joined: true,
  rowContext: true,
  holderActivity: true,
  handoffLine: true,
  comments: true,
}).extend({
  limit: z.coerce.number().int().min(1).max(maxSpannedTasks).default(50),
  ids: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(TaskId).max(maxSpannedTasks))
    .optional()
    .openapi({
      type: "string",
      description: `Comma-separated task IDs, at most ${maxSpannedTasks}, to answer these tasks, archived ones too, on one page. Only \`since\` goes with it. The answer leaves out every ID that is not a task the caller can read.`,
    }),
  since: Instant.openapi({
    description: `The start of the time to answer, at most ${taskSpanDays} days ago, given with \`Z\` or a UTC offset such as \`+09:00\`. Percent-encode the offset sign in the query string, as in \`%2B09:00\`.`,
  }),
});
export type TaskSpansQuery = z.infer<typeof TaskSpansQuery>;

export const TaskSpan = z
  .object({
    from: z.iso.datetime(),
    to: z.iso.datetime().nullable().openapi({
      description: "Null for the last span, which still runs.",
    }),
    statusId: StatusId,
    statusType: StatusType.nullable().openapi({
      description:
        "Null when the status was deleted or belongs to a team that the caller cannot read.",
    }),
    holderId: ActorId.nullable(),
    waiting: z.boolean().openapi({
      description:
        "Whether the task waited for its holder. The last span answers the task's `isWaiting`. Earlier spans leave out whether the task was blocked.",
    }),
  })
  .openapi("TaskSpan");
export type TaskSpan = z.infer<typeof TaskSpan>;

export const TaskSpansPage = TaskListPage.extend({
  data: z.array(z.object({ taskId: TaskId, spans: z.array(TaskSpan).min(1) })),
});

export const listTaskSpansRoute = createRoute({
  ...listTasksRoute,
  path: "/api/v1/task-spans",
  operationId: "listTaskSpans",
  request: { query: TaskSpansQuery },
  responses: {
    ...listTasksRoute.responses,
    200: {
      description:
        "For each task that `GET /api/v1/tasks` answers to the same filters, or that `ids` names, which status and holder it had since `since`, oldest first.",
      ...json(TaskSpansPage),
    },
  },
});

export const createTaskRoute = createRoute({
  method: "post",
  path: "/api/v1/tasks",
  operationId: "createTask",
  security: authenticated,
  request: {
    headers: writeHeaders,
    body: { required: true, ...json(CreateTask) },
  },
  responses: {
    201: {
      description:
        "The task and its first history entry. Setting `assigneeId` or `delegateId` here is a hand-off.",
      headers: etagHeader,
      ...json(TaskWriteResult),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: writeForbidden,
    404: problemResponse(
      "No such project, parent task, blocker, or blocked task is visible to the caller.",
    ),
    409: problemResponse(`${dependencyCycle} ${keyInUseRefusal}`),
    422: writeRefused,
  },
});

export const getTaskRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks/{ref}",
  operationId: "getTask",
  security: authenticated,
  request: { params: taskParams, query: TaskReadQuery },
  responses: {
    200: {
      description: "The task, with the parts named in `include`.",
      headers: etagHeader,
      ...json(TaskDetail),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
  },
});

export const ReorderTask = z
  .union(
    [
      z.strictObject({ taskId: TaskId, before: z.union([TaskId, z.null()]) }),
      z.strictObject({ taskId: TaskId, after: TaskId }),
    ],
    { error: "Supply exactly one of before or after." },
  )
  .refine(
    (move) => move.taskId !== ("before" in move ? move.before : move.after),
    "Choose a different task as the destination.",
  );
export type ReorderTask = z.infer<typeof ReorderTask>;

export const reorderTaskRoute = createRoute({
  method: "patch",
  path: "/api/v1/teams/{key}/task-order",
  operationId: "reorderTask",
  security: authenticated,
  request: {
    params: z.object({ key: ProjectKey }),
    body: { required: true, ...json(ReorderTask) },
  },
  responses: {
    200: {
      description:
        "Whether the team's manual order changed. Use before: null to put the task last.",
      ...json(z.object({ changed: z.boolean() })),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "Requires tasks:write and permission to change shared views.",
    ),
    404: problemResponse(
      "The team or an unarchived task in it is unavailable.",
    ),
  },
});

export const updateTaskRoute = createRoute({
  method: "patch",
  path: "/api/v1/tasks/{ref}",
  operationId: "updateTask",
  security: authenticated,
  request: {
    params: taskParams,
    headers: writeHeaders.extend({ "if-match": IfMatch.optional() }),
    body: { required: true, ...json(UpdateTask) },
  },
  responses: {
    200: {
      description:
        "The task and the write's history entry, or `change: null` when no field changed. Changing `assigneeId` or `delegateId` is a hand-off.",
      headers: etagHeader,
      ...json(TaskWriteResult),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: writeForbidden,
    404: problemResponse(
      "No such task, parent task, target project, blocker, or blocked task is visible to the caller.",
    ),
    409: taskWriteConflict,
    412: problemResponse(
      "`If-Match` named another version. The problem carries the current `version`.",
    ),
    422: updateRefused,
  },
});

function archiveRoute(action: "archive" | "restore") {
  return createRoute({
    method: "post",
    path: `/api/v1/tasks/{ref}/${action}`,
    operationId: `${action}Task`,
    security: authenticated,
    request: { params: taskParams, headers: writeHeaders },
    responses: {
      200: {
        description:
          action === "archive"
            ? "The archived task. `GET /api/v1/tasks` hides it unless `archived=true`."
            : "The restored task.",
        headers: etagHeader,
        ...json(Task),
      },
      400: validationResponse,
      401: unauthenticatedResponse,
      403: writeForbidden,
      404: taskNotFound,
      409: keyStillRunning,
      422: problemResponse(
        "`idempotency-key-reused`: the key came with a different request.",
      ),
    },
  });
}

export const archiveTaskRoute = archiveRoute("archive");
export const restoreTaskRoute = archiveRoute("restore");

export const setTaskArchiveStateRoute = createRoute({
  method: "post",
  path: "/api/v1/tasks/{ref}/archive-state",
  operationId: "setTaskArchiveState",
  security: authenticated,
  request: {
    params: taskParams,
    headers: z.object({
      "idempotency-key": IdempotencyKey,
      "if-match": z
        .string()
        .regex(/^"[0-9]+"$/, { error: 'Use the task\'s ETag, such as "3".' })
        .openapi({
          description:
            "The `ETag` the client last saw. A task whose version moved answers 412, even when it is in the requested state.",
        }),
    }),
    body: { required: true, ...json(SetTaskArchiveState) },
  },
  responses: {
    200: {
      description:
        "The task, and whether this request changed it. Only a change raises the version.",
      headers: etagHeader,
      ...json(TaskArchiveState),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: writeForbidden,
    404: taskNotFound,
    409: keyStillRunning,
    412: problemResponse(
      "`If-Match` named another version. The problem carries the current `version`.",
    ),
    422: problemResponse(keyReusedRefusal),
  },
});

const keyReused = problemResponse(keyReusedRefusal);

export const getTaskTimelineRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks/{ref}/timeline",
  operationId: "getTaskTimeline",
  security: authenticated,
  request: { params: taskParams, query: TimelineQuery },
  responses: {
    200: {
      description:
        "The task's history entries and comments in time order. Each hand-off note rides on its change and never appears as a comment item.",
      ...json(Timeline),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
  },
});

export const getTaskGraphRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks/{ref}/graph",
  operationId: "getTaskGraph",
  security: authenticated,
  request: { params: taskParams, query: TaskGraphQuery },
  responses: {
    200: {
      description:
        "The tasks around this one, with the edges between them. A neighbor the caller cannot read appears as a `HiddenTask`, and the walk does not pass through it.",
      ...json(TaskGraph),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
  },
});

export const createDependencyRoute = createRoute({
  method: "post",
  path: "/api/v1/tasks/{ref}/dependencies",
  operationId: "createDependency",
  security: authenticated,
  request: {
    params: taskParams,
    headers: writeHeaders,
    body: { required: true, ...json(CreateDependency) },
  },
  responses: {
    200: {
      description: "The edge already existed. Nothing was written.",
      ...json(Dependency),
    },
    201: {
      description:
        "The new edge. The task now waits for the blocker, and `dependency.created` is appended.",
      ...json(Dependency),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: writeForbidden,
    404: problemResponse(
      "No such task, or no such blocker, is visible to the caller.",
    ),
    409: problemResponse(
      "`dependency-cycle`: the blocker already waits on this task, directly or through other tasks. The problem's `cycle` lists the tasks around the cycle, starting and ending with the blocker: an identifier for each task the caller can read, and a `HiddenTask` for each other one. `idempotency-key-in-use`: a request with the same `Idempotency-Key` is still running.",
    ),
    422: problemResponse(
      "`dependency-on-itself`: the blocker is the task itself. `idempotency-key-reused`: the key came with a different request.",
    ),
  },
});

export const deleteDependencyRoute = createRoute({
  method: "delete",
  path: "/api/v1/tasks/{ref}/dependencies/{blockerRef}",
  operationId: "deleteDependency",
  security: authenticated,
  request: {
    params: taskParams.extend({ blockerRef: TaskRef }),
    headers: writeHeaders,
  },
  responses: {
    204: {
      description:
        "The task no longer waits for the blocker, whether or not it did before.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: writeForbidden,
    404: problemResponse(
      "No such task, or no such blocker, is visible to the caller.",
    ),
    409: keyStillRunning,
    422: keyReused,
  },
});
