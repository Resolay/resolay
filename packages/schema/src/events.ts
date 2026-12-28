import { createRoute, z } from "@hono/zod-openapi";
import { Actor, ActorId, ActorKind, Agent, User } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { CommentResolution } from "./comments.ts";
import { Instant } from "./dates.ts";
import { Label, LabelGroup } from "./labels.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import {
  ProjectId,
  ProjectMember,
  ProjectRole,
  ProjectSnapshot,
} from "./projects.ts";
import { Status } from "./statuses.ts";
import {
  ActorRef,
  ChangeTimelineItem,
  Comment,
  Dependency,
  DiscussionComment,
  GraphNode,
  HandoffComment,
  latestCommentsShown,
  PullRequestDetails,
  PullRequestLink,
  ResolvedOrHiddenTask,
  Task,
  TaskChange,
  TaskId,
} from "./tasks.ts";
import { adminOnlyResponse } from "./users.ts";

export const EventSeq = z.number().int().min(1).openapi("EventSeq");
export type EventSeq = z.infer<typeof EventSeq>;

export const EventId = brandedId("EventId");
export type EventId = z.infer<typeof EventId>;

export const SubjectType = z
  .enum([
    "actor",
    "webhook",
    "project",
    "status",
    "label_group",
    "label",
    "task",
    "comment",
    "dependency",
  ])
  .openapi("SubjectType");
export type SubjectType = z.infer<typeof SubjectType>;

const envelopeFields = {
  id: EventId,
  seq: EventSeq,
  occurredAt: z.iso.datetime(),
  actor: z.object({ id: ActorId, kind: ActorKind }),
  subject: z.object({ type: SubjectType, id: z.uuid() }),
  taskId: z.nullable(TaskId),
  projectId: z.nullable(ProjectId),
  schemaVersion: z.literal(1),
};

export const WebhookId = brandedId("WebhookId");
export type WebhookId = z.infer<typeof WebhookId>;

export const DisabledReason = z
  .enum(["paused", "gone", "failing"])
  .openapi("DisabledReason");
export type DisabledReason = z.infer<typeof DisabledReason>;

export const ActorCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("actor.created"),
    data: z.object({ object: Actor }),
  })
  .openapi("ActorCreatedEvent");

const ActorPrevious = User.omit({ kind: true })
  .extend(Agent.omit({ kind: true }).shape)
  .partial();

export const ActorUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("actor.updated"),
    data: z.object({ object: Actor, previous: ActorPrevious }),
  })
  .openapi("ActorUpdatedEvent");

export const ActorDeactivatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("actor.deactivated"),
    data: z.object({ object: Actor }),
  })
  .openapi("ActorDeactivatedEvent");

export const AgentProjectAccessChangedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("agent.project_access_changed"),
    data: z.object({
      addedProjectIds: z.array(ProjectId),
      removedProjectIds: z.array(ProjectId),
    }),
  })
  .openapi("AgentProjectAccessChangedEvent", {
    description:
      "An agent joined or left projects. Reaches the agent and workspace admins.",
  });

export const WebhookPingEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("webhook.ping"),
    data: z.object({ object: z.object({ id: WebhookId }) }),
  })
  .openapi("WebhookPingEvent");

export const WebhookDisabledEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("webhook.disabled"),
    data: z.object({
      object: z.object({
        id: WebhookId,
        ownerId: ActorId,
        disabledReason: DisabledReason,
      }),
    }),
  })
  .openapi("WebhookDisabledEvent");

export const ProjectCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("project.created"),
    data: z.object({ object: ProjectSnapshot }),
  })
  .openapi("ProjectCreatedEvent");

export const ProjectUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("project.updated"),
    data: z.object({
      object: ProjectSnapshot,
      previous: ProjectSnapshot.partial(),
    }),
  })
  .openapi("ProjectUpdatedEvent");

const projectLifecycleFields = {
  ...envelopeFields,
  actor: envelopeFields.actor.openapi("ProjectLifecycleActor"),
  subject: envelopeFields.subject.openapi("ProjectLifecycleSubject"),
};

const projectLifecycleData = z
  .object({ teamId: ProjectId })
  .openapi("ProjectLifecycleData");

const isProjectLifecycle = (event: {
  subject: { type: SubjectType; id: string };
  taskId: TaskId | null;
  projectId: ProjectId | null;
  data: { teamId: ProjectId };
}) =>
  event.taskId === null &&
  event.subject.type === "project" &&
  event.subject.id === event.projectId &&
  event.data.teamId === event.projectId;

export const ProjectDeletedEvent = z
  .object({
    ...projectLifecycleFields,
    type: z.literal("project.deleted"),
    data: z.object({
      ...projectLifecycleData.shape,
      deletionDeadline: z.iso.datetime(),
    }),
  })
  .refine(isProjectLifecycle)
  .openapi("ProjectDeletedEvent");

export const ProjectRestoredEvent = z
  .object({
    ...projectLifecycleFields,
    type: z.literal("project.restored"),
    data: projectLifecycleData,
  })
  .refine(isProjectLifecycle)
  .openapi("ProjectRestoredEvent");

export const ProjectPurgedEvent = z
  .object({
    ...projectLifecycleFields,
    type: z.literal("project.purged"),
    data: projectLifecycleData,
  })
  .refine(isProjectLifecycle)
  .openapi("ProjectPurgedEvent");

export const ProjectMemberAddedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("project.member_added"),
    data: z.object({ object: ProjectMember }),
  })
  .openapi("ProjectMemberAddedEvent");

export const ProjectMemberUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("project.member_updated"),
    data: z.object({
      object: ProjectMember,
      previous: z.object({ role: ProjectRole }),
    }),
  })
  .openapi("ProjectMemberUpdatedEvent");

export const ProjectMemberRemovedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("project.member_removed"),
    data: z.object({ object: ProjectMember }),
  })
  .openapi("ProjectMemberRemovedEvent", {
    description:
      "Reaches the project's members and the removed actor, who sees no later event of the project.",
  });

export const StatusCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("status.created"),
    data: z.object({ object: Status }),
  })
  .openapi("StatusCreatedEvent");

export const StatusUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("status.updated"),
    data: z.object({ object: Status, previous: Status.partial() }),
  })
  .openapi("StatusUpdatedEvent");

export const StatusDeletedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("status.deleted"),
    data: z.object({ object: Status }),
  })
  .openapi("StatusDeletedEvent");

export const LabelGroupCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("label_group.created"),
    data: z.object({ object: LabelGroup }),
  })
  .openapi("LabelGroupCreatedEvent");

export const LabelGroupUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("label_group.updated"),
    data: z.object({ object: LabelGroup, previous: LabelGroup.partial() }),
  })
  .openapi("LabelGroupUpdatedEvent");

export const LabelCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("label.created"),
    data: z.object({ object: Label }),
  })
  .openapi("LabelCreatedEvent");

export const LabelUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("label.updated"),
    data: z.object({ object: Label, previous: Label.partial() }),
  })
  .openapi("LabelUpdatedEvent");

export const LabelDeletedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("label.deleted"),
    data: z.object({ object: Label }),
  })
  .openapi("LabelDeletedEvent");

const descriptionMentions = z.array(ActorId).optional().openapi({
  description:
    "Actors the description mentions as `@handle` that the description before this write did not mention. Present on `task.created`, and on a `task.updated` that changes the description.",
});

const linkedPullRequests = z
  .array(PullRequestLink.pick({ url: true, title: true }))
  .optional()
  .openapi({
    description:
      "The task's linked pull requests after the write. Present when the write linked or unlinked one, or replaced a title.",
  });

export const TaskCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.created"),
    data: z.object({
      object: Task,
      mentions: descriptionMentions,
      pullRequests: linkedPullRequests,
    }),
  })
  .openapi("TaskCreatedEvent");

export const TaskUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.updated"),
    data: z.object({
      object: Task,
      previous: Task.omit({
        outcomeId: true,
        pullRequestCount: true,
        pullRequestState: true,
        pullRequestDraft: true,
        statusSince: true,
        holderSince: true,
        waitingSince: true,
        isWaiting: true,
      })
        .partial()
        .extend({
          outcomeId: Task.shape.outcomeId.removeDefault().optional(),
          pullRequestCount: Task.shape.pullRequestCount
            .removeDefault()
            .optional(),
        }),
      mentions: descriptionMentions,
      pullRequests: linkedPullRequests,
    }),
  })
  .openapi("TaskUpdatedEvent");

const pullRequestValues = PullRequestDetails.omit({
  title: true,
  readAt: true,
});

export const PullRequestUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("pull_request.updated"),
    data: z.object({
      object: pullRequestValues.extend({ url: z.string() }),
      previous: pullRequestValues.partial(),
    }),
  })
  .openapi("PullRequestUpdatedEvent", {
    description:
      "GitHub reports another state, draft, review or checks value for a pull request that the task links. The subject is the task. `previous` holds the values that changed.",
  });

export const TaskArchivedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.archived"),
    data: z.object({ object: Task }),
  })
  .openapi("TaskArchivedEvent");

export const TaskRestoredEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.restored"),
    data: z.object({ object: Task }),
  })
  .openapi("TaskRestoredEvent");

export const TaskUnblockedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.unblocked"),
    data: z.object({
      object: Task,
      blockers: z.array(ResolvedOrHiddenTask).openapi({
        description:
          "Every blocker of the task, each with its status type. A blocker the reader cannot read is a `HiddenTask`.",
      }),
    }),
  })
  .openapi("TaskUnblockedEvent");

export const DependencyCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("dependency.created"),
    data: z.object({ object: Dependency }),
  })
  .openapi("DependencyCreatedEvent");

export const DependencyDeletedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("dependency.deleted"),
    data: z.object({ object: Dependency }),
  })
  .openapi("DependencyDeletedEvent");

export const TaskChildrenResolvedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.children_resolved"),
    data: z.object({
      object: Task,
      children: z.array(ResolvedOrHiddenTask).openapi({
        description:
          "Every child of the task, each with its status type. A child the reader cannot read is a `HiddenTask`.",
      }),
    }),
  })
  .openapi("TaskChildrenResolvedEvent");

export const ActorMove = z
  .object({
    previous: z.nullable(ActorRef),
    current: z.nullable(ActorRef),
  })
  .openapi("ActorMove");

export const contextCapBytes = 256 * 1024;

export const ContextGraph = z
  .object({
    parent: z.nullable(GraphNode),
    children: z.array(GraphNode),
    blockers: z.array(GraphNode),
    blocking: z.array(GraphNode).openapi({
      description: "The tasks that wait for this task.",
    }),
  })
  .openapi("ContextGraph", {
    description:
      "The task's direct neighbors. A task the reader cannot read is a `HiddenTask`.",
  });
export type ContextGraph = z.infer<typeof ContextGraph>;

export const ContextBundle = z
  .object({
    task: Task,
    relayTrail: z.array(ChangeTimelineItem).openapi({
      description:
        "Every hand-off of the task, oldest first, each with its note.",
    }),
    graph: ContextGraph,
    comments: z.array(DiscussionComment).openapi({
      description: `The latest ${latestCommentsShown} comments that are not hand-off notes, oldest first.`,
    }),
    hasOlderComments: z.boolean().optional().openapi({
      description:
        "True when the task has discussion comments older than those in `comments`.",
    }),
    guidance: z
      .object({
        workspace: z.string().nullable(),
        project: z.string().nullable(),
      })
      .openapi({
        description:
          "The `agentGuidance` Markdown of the workspace and of the task's project.",
      }),
    truncated: z.boolean().openapi({
      description: `True when parts were left out to keep the context under ${contextCapBytes / 1024} KiB: \`agent_progress\` comments first, then other comments, both oldest first, then the end of the task's description, then hand-off notes, oldest first.`,
    }),
  })
  .openapi("ContextBundle", {
    description:
      "What an agent needs to start work on the task, as of right after the write.",
  });
export type ContextBundle = z.infer<typeof ContextBundle>;

const handOffFields = {
  object: Task,
  change: TaskChange,
  handoff: z.nullable(HandoffComment),
  context: ContextBundle.optional(),
};

export const TaskAssignedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.assigned"),
    data: z.object({
      ...handOffFields,
      assignee: ActorMove,
      delegate: z.nullable(ActorRef),
    }),
  })
  .openapi("TaskAssignedEvent");

export const TaskDelegatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("task.delegated"),
    data: z.object({
      ...handOffFields,
      delegate: ActorMove,
      assignee: z.nullable(ActorRef),
    }),
  })
  .openapi("TaskDelegatedEvent");

export const CommentCreatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("comment.created"),
    data: z.object({
      object: Comment,
      mentions: z.array(ActorId).openapi({
        description: "Actors the body mentions as `@handle`.",
      }),
      context: ContextBundle.optional().openapi({
        description: "Present when `mentions` is not empty.",
      }),
    }),
  })
  .openapi("CommentCreatedEvent");

const mentions = z.array(ActorId).openapi({
  description: "Actors the body mentions as `@handle`.",
});

export const CommentUpdatedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("comment.updated"),
    data: z.object({
      object: Comment,
      previous: z.object({
        body: z.string(),
        editedAt: z.iso.datetime().nullable(),
      }),
      mentions,
    }),
  })
  .openapi("CommentUpdatedEvent");

export const CommentDeletedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("comment.deleted"),
    data: z.object({ object: Comment, mentions }),
  })
  .openapi("CommentDeletedEvent");

export const CommentResolutionChangedEvent = z
  .object({
    ...envelopeFields,
    type: z.literal("comment.resolution_changed"),
    data: z.object({
      object: Comment,
      previous: CommentResolution.omit({ id: true }),
      mentions,
    }),
  })
  .openapi("CommentResolutionChangedEvent");

export const Event = z
  .discriminatedUnion("type", [
    ActorCreatedEvent,
    ActorUpdatedEvent,
    ActorDeactivatedEvent,
    AgentProjectAccessChangedEvent,
    WebhookPingEvent,
    WebhookDisabledEvent,
    ProjectCreatedEvent,
    ProjectUpdatedEvent,
    ProjectDeletedEvent,
    ProjectRestoredEvent,
    ProjectPurgedEvent,
    ProjectMemberAddedEvent,
    ProjectMemberUpdatedEvent,
    ProjectMemberRemovedEvent,
    StatusCreatedEvent,
    StatusUpdatedEvent,
    StatusDeletedEvent,
    LabelGroupCreatedEvent,
    LabelGroupUpdatedEvent,
    LabelCreatedEvent,
    LabelUpdatedEvent,
    LabelDeletedEvent,
    TaskCreatedEvent,
    TaskUpdatedEvent,
    PullRequestUpdatedEvent,
    TaskArchivedEvent,
    TaskRestoredEvent,
    TaskUnblockedEvent,
    TaskChildrenResolvedEvent,
    DependencyCreatedEvent,
    DependencyDeletedEvent,
    TaskAssignedEvent,
    TaskDelegatedEvent,
    CommentCreatedEvent,
    CommentUpdatedEvent,
    CommentDeletedEvent,
    CommentResolutionChangedEvent,
  ])
  .openapi("Event");
export type Event = z.infer<typeof Event>;
export type EventType = Event["type"];

export const EventTypePattern = z
  .string()
  .regex(/^(\*|[a-z_]+\.(\*|[a-z_]+))$/, {
    error:
      'Use an event type such as "actor.created", or a glob such as "actor.*" or "*".',
  })
  .openapi("EventTypePattern", { example: "actor.*" });

export const EventsQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  since: Instant.optional().openapi({
    description:
      "Keeps events that occurred at or after this time, given with `Z` or a UTC offset such as `+09:00`. A request with `since` and without `after` is not refused when older events were pruned.",
  }),
  types: z
    .string()
    .optional()
    .transform((value) => (value ? value.split(",") : []))
    .pipe(z.array(EventTypePattern))
    .openapi({
      type: "string",
      description: "Comma-separated event types or globs. Empty means all.",
      example: "actor.*,webhook.disabled",
    }),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  involves: z.literal("me").optional().openapi({
    description:
      "With `me`, keeps only events that involve the caller: mentions, comments by others on tasks the caller holds, hand-offs involving the caller, and status, unblock, child-resolution, pull-request, and team-access events on the caller's tasks.",
  }),
  changesOnly: z.enum(["true", "false"]).default("false").openapi({
    description:
      "With `true`, `data` is empty, `lastSeq` is the log head capped before the first event from the past minute awaiting notification fan-out and floored at `after` when `after` is at or below the head, and `changed` says whether to read again.",
  }),
});

export const EventsPage = z
  .object({
    data: z.array(Event),
    lastSeq: z.number().int().min(0),
    changed: z.boolean().optional().openapi({
      description:
        "Only with `changesOnly=true`: whether something the caller may read changed after `after`, or retention already pruned events.",
    }),
  })
  .openapi("EventsPage");
export type EventsPage = z.infer<typeof EventsPage>;

export const listEventsRoute = createRoute({
  method: "get",
  path: "/api/v1/events",
  operationId: "listEvents",
  security: authenticated,
  request: { query: EventsQuery },
  responses: {
    200: {
      description:
        "Events after `after` that the caller may read, in `seq` order. `lastSeq` is the cursor for the next call.",
      content: { "application/json": { schema: EventsPage } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    410: problemResponse(
      "Retention already pruned events after `after`. The problem's `oldestSeq` is the oldest event kept.",
    ),
  },
});

export const ConnectionEvent = z
  .object({
    id: envelopeFields.id,
    type: z.string().openapi({ example: "task.updated" }),
    occurredAt: envelopeFields.occurredAt,
    actor: envelopeFields.actor,
    subject: envelopeFields.subject,
    taskId: z.union([TaskId, z.null()]),
    connection: z.object({
      grantId: z.uuid(),
      approvedBy: ActorId.openapi({
        description: "The person who approved the connection.",
      }),
      agentId: z.union([ActorId, z.null()]).openapi({
        description:
          "The agent the connection acts as, or `null` when it acts as the person who approved it.",
      }),
      clientId: z.string().openapi({
        description:
          "The app's registered client ID or the URL of its metadata document.",
      }),
      clientName: z.string().openapi({
        description:
          "The app's name that Resolay had on file when the change was made.",
      }),
      active: z.boolean().openapi({
        description: "False once the connection has ended.",
      }),
    }),
  })
  .openapi("ConnectionEvent", {
    description:
      "An event written through an app connection that a person approved in the browser.",
  });
export type ConnectionEvent = z.infer<typeof ConnectionEvent>;

export const listConnectionEventsRoute = createRoute({
  method: "get",
  path: "/api/v1/connection-events",
  operationId: "listConnectionEvents",
  security: authenticated,
  request: {
    query: PageQuery.extend({
      taskId: TaskId.optional().openapi({
        description: "Keeps the events of this task.",
      }),
    }),
  },
  responses: {
    200: {
      description:
        "The events written through app connections in the last `auditRetentionDays` days, a workspace setting, newest first. Older events are left out. A workspace admin who is not an owner gets only the events about tasks they can read.",
      content: { "application/json": { schema: page(ConnectionEvent) } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: adminOnlyResponse,
  },
});
