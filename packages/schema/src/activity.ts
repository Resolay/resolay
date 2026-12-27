import { createRoute, z } from "@hono/zod-openapi";
import { ActorId, ActorKind, ActorSummary } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { Outcome } from "./outcomes.ts";
import { PageQuery, page } from "./pagination.ts";
import { validationResponse } from "./problem.ts";
import { ProjectId } from "./projects.ts";
import { Status } from "./statuses.ts";
import {
  BooleanQuery,
  CommentId,
  CommentType,
  listTasksRoute,
  TaskChanges,
  TaskId,
  TaskIdentifier,
  TaskSpansQuery,
} from "./tasks.ts";
import { SavedView } from "./views.ts";

export const ActivityKind = z
  .enum(["created", "status", "assignment", "comment", "other"])
  .openapi("ActivityKind");
export type ActivityKind = z.infer<typeof ActivityKind>;

const ActivityKinds = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => [
    ...new Set([value].flat().flatMap((part) => part.split(","))),
  ])
  .pipe(z.array(ActivityKind));

export const ActivityQuery = PageQuery.extend({
  cursor: PageQuery.shape.cursor.openapi({
    description: "Continue a page for the same reader and activity filters.",
  }),
  actorId: ActorId.optional().openapi({
    description: "Only entries by this actor.",
  }),
  kind: ActivityKinds.optional().openapi({
    type: "string",
    description:
      "Comma-separated or repeated filters: created, status, assignment, comment, other. An entry matching any selected filter is returned once.",
    example: "status,comment",
  }),
  joined: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description:
      "`true` keeps only the entries on tasks of teams the caller has joined.",
  }),
});
export type ActivityQuery = z.infer<typeof ActivityQuery>;

export const ActivityActor = ActorSummary.pick({ id: true, handle: true })
  .partial({ handle: true })
  .extend({ kind: ActorKind, name: z.string() })
  .openapi("ActivityActor", {
    description:
      "The actor's current display name. The system actor has no handle in the feed.",
  });
export type ActivityActor = z.infer<typeof ActivityActor>;

export const ActivityStatus = Status.pick({
  id: true,
  name: true,
  type: true,
  color: true,
}).openapi("ActivityStatus", {
  description: "A status in a team the caller can read.",
});
export type ActivityStatus = z.infer<typeof ActivityStatus>;

export const activityExcerptLength = 200;
export const Excerpt = z
  .string()
  .refine((text) => [...text].length <= activityExcerptLength)
  .openapi({
    maxLength: activityExcerptLength,
    description:
      "Plain text from Markdown, with whitespace collapsed and an ellipsis if shortened.",
  });

const ActorChange = z
  .object({
    from: ActivityActor.nullable(),
    to: ActivityActor.nullable(),
  })
  .openapi("ActivityActorChange", {
    description:
      "Resolved names for the changed assignment. A missing or inactive actor resolves to null.",
  });

const ActivityBase = z.object({
  id: z.uuid(),
  at: z.iso.datetime().openapi({
    description: "UTC ordering timestamp, with up to six fractional digits.",
  }),
  actor: ActivityActor,
  task: z
    .object({
      id: TaskId,
      identifier: TaskIdentifier,
      title: z.string(),
      projectId: ProjectId,
    })
    .openapi("ActivityTask", {
      description: "The task's current title, identifier, and project.",
    }),
});
export const ActivityTask = ActivityBase.shape.task;

const Handoff = z
  .object({ id: CommentId, excerpt: Excerpt })
  .nullable()
  .openapi({
    description: "A live hand-off note on this entry, or null.",
  });

const CreatedActivity = ActivityBase.extend({
  kind: z.literal("created"),
  handoff: Handoff,
}).openapi("CreatedActivity", {
  description: "The task's creation, identified by its first history entry.",
});

const ResolvedStatus = z.union([ActivityStatus, z.null()]);
const ActivityOutcome = Outcome.pick({ id: true, name: true }).openapi(
  "ActivityOutcome",
  { description: "A shared project the caller can read." },
);
const ResolvedOutcome = z.union([ActivityOutcome, z.null()]);

const ChangedActivity = ActivityBase.extend({
  kind: z.literal("change"),
  changes: TaskChanges,
  handoff: Handoff,
  status: z
    .object({
      from: ResolvedStatus,
      to: ResolvedStatus,
    })
    .optional()
    .openapi({
      description:
        "Present for status changes. An unavailable status or one in a team the caller cannot read is null.",
    }),
  assignee: ActorChange.optional(),
  delegate: ActorChange.optional(),
  outcome: z
    .object({ from: ResolvedOutcome, to: ResolvedOutcome })
    .optional()
    .openapi({
      description:
        "Present for shared project changes. An absent or unreadable side is null.",
    }),
}).openapi("ChangedActivity", {
  description:
    "A task history entry with its hand-off note and resolved fields.",
});

const CommentActivity = ActivityBase.extend({
  kind: z.literal("comment"),
  commentId: CommentId,
  commentType: CommentType.exclude(["handoff"]),
  excerpt: Excerpt,
  parentId: CommentId.nullable(),
}).openapi("CommentActivity", {
  description: "A discussion comment or agent progress update.",
});

export const ActivityEntry = z
  .discriminatedUnion("kind", [
    CreatedActivity,
    ChangedActivity,
    CommentActivity,
  ])
  .openapi("ActivityEntry");
export type ActivityEntry = z.infer<typeof ActivityEntry>;

export const ActivityPage = page(ActivityEntry).openapi("ActivityPage");
export type ActivityPage = z.infer<typeof ActivityPage>;

export const listActivityRoute = createRoute({
  method: "get",
  path: "/api/v1/activity",
  operationId: "listActivity",
  summary: "List workspace activity",
  security: authenticated,
  request: { query: ActivityQuery },
  responses: {
    200: {
      description:
        "Activity on tasks the caller can read now, newest first, with deleted comments omitted.",
      content: { "application/json": { schema: ActivityPage } },
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
  },
});

export const ActivityTasksQuery = z
  .strictObject({
    mode: z.literal("report"),
    since: TaskSpansQuery.shape.since,
    joined: BooleanQuery.default(true).openapi({ default: "true" }),
    view: SavedView.shape.id.optional(),
  })
  .refine((q) => !q.view || !q.joined, {
    path: ["view"],
    message: "Use joined=false with a view.",
  });
export type ActivityTasksQuery = z.infer<typeof ActivityTasksQuery>;

const time = z.iso.datetime();
const elapsed = z.int().nonnegative().nullable();
const summary = z.strictObject({
  task: ActivityTask,
  status: ActivityStatus,
  holder: z.union([ActivityActor, z.null()]),
  holderSince: time.nullable(),
  isBlocked: z.boolean(),
  isWaiting: z.boolean(),
  archivedAt: time.nullable(),
  updatedAt: time,
  outcome: z.enum(["completed", "canceled", "open"]),
  finishedAt: time.nullable(),
  closer: z.union([ActivityActor, z.null()]),
});
const times = { openMs: elapsed, agentMs: elapsed, waitMs: elapsed };
export const taskReportLimit = 5000;
export const TaskReport = z
  .strictObject({
    asOf: time,
    lastSeq: z.int().nonnegative(),
    pruned: z.boolean(),
    view: SavedView.pick({ id: true, name: true, version: true }).optional(),
    quietOpen: z.int().nonnegative(),
    rows: z.array(summary.extend(times)).max(taskReportLimit),
  })
  .openapi("TaskReport");
export type TaskReport = z.infer<typeof TaskReport>;

export const listActivityTasksRoute = createRoute({
  ...listTasksRoute,
  path: "/api/v1/activity/tasks",
  operationId: "listActivityTasks",
  request: { query: ActivityTasksQuery },
  responses: {
    ...listTasksRoute.responses,
    200: {
      description:
        "Tasks closed since the start and open tasks updated since then, started, delegated or waiting for a person. quietOpen counts other open tasks. Unknown durations are null.",
      content: { "application/json": { schema: TaskReport } },
    },
  },
});
