import { createRoute, z } from "@hono/zod-openapi";
import { ActivityStatus, Excerpt } from "./activity.ts";
import { ActorSummary } from "./actors.ts";
import {
  authenticated,
  humansOnlyResponse,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { Instant } from "./dates.ts";
import { OutcomeHealth, OutcomeId, OutcomeUpdateId } from "./outcomes.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  bodyTooLargeResponse,
  problemResponse,
  validationResponse,
} from "./problem.ts";
import {
  ActorFilter,
  ActorRef,
  BooleanQuery,
  CommentId,
  PullRequestLink,
  TaskRef,
  TaskSummary,
} from "./tasks.ts";

export const NotificationId = brandedId("NotificationId");
export type NotificationId = z.infer<typeof NotificationId>;

export const NotificationType = z
  .enum([
    "taskAssignedToYou",
    "taskDelegatedToYou",
    "taskReturnedToYou",
    "taskUnassignedFromYou",
    "taskMention",
    "taskCommentMention",
    "taskNewComment",
    "taskStatusChanged",
    "taskPriorityUrgent",
    "taskUnblocked",
    "pullRequestMerged",
    "pullRequestClosed",
    "pullRequestChecksFailed",
    "pullRequestChangesRequested",
    "pullRequestApproved",
  ])
  .openapi("NotificationType");
export type NotificationType = z.infer<typeof NotificationType>;

export const NotificationCategory = z
  .enum([
    "assignments",
    "mentions",
    "commentsAndReplies",
    "statusChanges",
    "pullRequests",
  ])
  .openapi("NotificationCategory");
export type NotificationCategory = z.infer<typeof NotificationCategory>;

export const NotificationChannel = z
  .enum(["desktop", "mobile", "email"])
  .openapi("NotificationChannel");
export type NotificationChannel = z.infer<typeof NotificationChannel>;

export const notificationCategoryOf: Record<
  NotificationType,
  NotificationCategory
> = {
  taskAssignedToYou: "assignments",
  taskDelegatedToYou: "assignments",
  taskReturnedToYou: "assignments",
  taskUnassignedFromYou: "assignments",
  taskMention: "mentions",
  taskCommentMention: "mentions",
  taskNewComment: "commentsAndReplies",
  taskStatusChanged: "statusChanges",
  taskPriorityUrgent: "statusChanges",
  taskUnblocked: "statusChanges",
  pullRequestMerged: "pullRequests",
  pullRequestClosed: "pullRequests",
  pullRequestChecksFailed: "pullRequests",
  pullRequestChangesRequested: "pullRequests",
  pullRequestApproved: "pullRequests",
};

export const InboxTab = z.enum(["priority", "other"]).openapi("InboxTab", {
  description:
    "`priority` while the group holds an assignment, a delegation, a hand-back, a mention, a change to Urgent, or failed pull request checks, read or not. Every other group is `other`.",
});
export type InboxTab = z.infer<typeof InboxTab>;

export const inboxTabOf: Record<NotificationType, InboxTab> = {
  taskAssignedToYou: "priority",
  taskDelegatedToYou: "priority",
  taskReturnedToYou: "priority",
  taskMention: "priority",
  taskCommentMention: "priority",
  taskPriorityUrgent: "priority",
  pullRequestChecksFailed: "priority",
  taskUnassignedFromYou: "other",
  taskNewComment: "other",
  taskStatusChanged: "other",
  taskUnblocked: "other",
  pullRequestMerged: "other",
  pullRequestClosed: "other",
  pullRequestChangesRequested: "other",
  pullRequestApproved: "other",
};

export const commentExcerptLength = 500;

export const Notification = z
  .object({
    id: NotificationId,
    type: NotificationType,
    category: NotificationCategory,
    inboxTab: InboxTab.optional(),
    createdAt: z.iso.datetime(),
    readAt: z.iso.datetime().nullable().openapi({
      description: "Null while the group has an unread notification.",
    }),
    unreadMention: z.boolean().optional().openapi({
      description:
        "`true` while the group has an unread notification of a mention.",
    }),
    unreadMentionCommentId: CommentId.nullable().optional().openapi({
      description:
        "The comment of the group's oldest unread mention. `null` when no comment that still exists holds one.",
    }),
    mentionPreview: z
      .object({
        actor: ActorRef.nullable(),
        commentId: CommentId,
        text: Excerpt,
      })
      .optional()
      .openapi({
        description:
          "The group's newest unread mention in a comment the caller can read, with its author and one-line text. Omitted when there is none.",
      }),
    holderMention: z
      .object({
        commentId: CommentId,
        at: z.iso.datetime(),
        text: Excerpt,
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "The group's oldest unread mention in a comment by the agent that holds the task now, with the time of the mention and the comment's text on one line. `null` when there is none, when a person or nobody holds the task, and once the comment is deleted.",
      }),
    snoozedUntilAt: z.iso.datetime().nullable().openapi({
      description:
        "Set while every notification of the group is snoozed. The group shows again at this time, or sooner with new activity.",
    }),
    archivedAt: z.iso.datetime().nullable(),
    emailedAt: z.iso.datetime().nullable(),
    actor: z.nullable(ActorRef).openapi({
      description: "The writer. Null when the server made the change.",
    }),
    task: TaskSummary.openapi({ description: "The task as it is now." }),
    waitingForYou: z.boolean().optional().openapi({
      description:
        "Whether the task currently waits for the reader, omitted by older servers.",
    }),
    comment: z
      .object({
        id: CommentId,
        excerpt: z.string().openapi({
          description: `The comment's Markdown, cut to ${commentExcerptLength} characters. Empty once the comment is deleted.`,
        }),
        text: Excerpt.optional().openapi({
          description:
            "The comment's text on one line, without Markdown marks and with an ellipsis if shortened. Empty once the comment is deleted.",
        }),
      })
      .nullable(),
    pullRequest: PullRequestLink.pick({
      url: true,
      repository: true,
      number: true,
    })
      .nullable()
      .optional()
      .openapi({
        description:
          "The linked pull request for a pull request notification, the pull request that changed the status for a status notification, or `null`.",
      }),
    status: ActivityStatus.nullable().optional().openapi({
      description:
        "The status that `pullRequest` moved the task to. `null` for any other notification, when the caller cannot read the status, and once the event is past the event retention.",
    }),
  })
  .openapi("Notification", {
    description:
      "The newest notification of one group: the caller's notifications about one task that are not archived. Read and snooze describe the whole group.",
  });
export type Notification = z.infer<typeof Notification>;

export const NotificationListQuery = PageQuery.extend({
  unreadOnly: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description: "`true` keeps unread groups only.",
  }),
  includeSnoozed: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description: "`true` also lists snoozed groups.",
  }),
  holderMentionOnly: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description: "`true` keeps groups with a `holderMention` only.",
  }),
});
export type NotificationListQuery = z.infer<typeof NotificationListQuery>;

export const UpdateNotification = z
  .object({
    read: z.boolean().optional(),
    snoozedUntilAt: Instant.nullable().optional().openapi({
      description:
        "Snoozes the group until this time, given with `Z` or a UTC offset such as `+09:00`. `null` unsnoozes it.",
    }),
  })
  .openapi("UpdateNotification");
export type UpdateNotification = z.infer<typeof UpdateNotification>;

export const ReadTaskNotifications = z
  .object({
    upToEventSeq: z.number().int().min(0).openapi({
      description:
        "The newest event sequence number the client has loaded for the task. Notifications with a higher sequence number stay unread.",
    }),
  })
  .openapi("ReadTaskNotifications");
export type ReadTaskNotifications = z.infer<typeof ReadTaskNotifications>;

export const NotificationsUpTo = z
  .object({
    upToId: NotificationId.openapi({
      description:
        "The newest notification the client shows. Notifications that arrived after it stay as they are.",
    }),
    inboxTab: InboxTab.optional().openapi({
      description:
        "Limits the action to the groups of this tab. A group that a notification after `upToId` moved from `other` to `priority` stays as it is. Without this field, the action applies to both tabs.",
    }),
  })
  .openapi("NotificationsUpTo");
export type NotificationsUpTo = z.infer<typeof NotificationsUpTo>;

export const NotificationChannelPreferences = z
  .object({ desktop: z.boolean(), mobile: z.boolean(), email: z.boolean() })
  .openapi("NotificationChannelPreferences");
export type NotificationChannelPreferences = z.infer<
  typeof NotificationChannelPreferences
>;

export const NotificationSettings = z
  .object({
    notificationCategoryPreferences: z
      .object({
        assignments: NotificationChannelPreferences,
        mentions: NotificationChannelPreferences,
        commentsAndReplies: NotificationChannelPreferences,
        statusChanges: NotificationChannelPreferences,
        pullRequests: NotificationChannelPreferences,
      })
      .openapi({
        description:
          "Per category, the channels it uses. A notification goes to a channel only when its category and the channel are both on. The Inbox gets every notification.",
      }),
    notificationChannelPreferences: NotificationChannelPreferences.openapi({
      description:
        "Turns each channel on or off. `email` is off while the server has no email configured.",
    }),
  })
  .openapi("NotificationSettings");
export type NotificationSettings = z.infer<typeof NotificationSettings>;

const ChannelPreferencesChange = NotificationChannelPreferences.partial();

export const UpdateNotificationSettings = z
  .object({
    notificationCategoryPreferences: z
      .object({
        assignments: ChannelPreferencesChange,
        mentions: ChannelPreferencesChange,
        commentsAndReplies: ChannelPreferencesChange,
        statusChanges: ChannelPreferencesChange,
        pullRequests: ChannelPreferencesChange,
      })
      .partial()
      .optional(),
    notificationChannelPreferences: ChannelPreferencesChange.optional(),
  })
  .openapi("UpdateNotificationSettings", {
    description: "Merged into the stored preferences.",
  });
export type UpdateNotificationSettings = z.infer<
  typeof UpdateNotificationSettings
>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const notificationParams = z.object({ id: NotificationId });
const notificationNotFound = problemResponse(
  "No such notification is the caller's and not archived, on a task the caller can read.",
);
const upToNotFound = problemResponse(
  "No notification with the ID `upToId` is the caller's.",
);
const taskNotFound = problemResponse("No such task is visible to the caller.");
const subscriberParams = z.object({ ref: TaskRef, userId: ActorFilter });

export const listNotificationsRoute = createRoute({
  method: "get",
  path: "/api/v1/notifications",
  operationId: "listNotifications",
  security: authenticated,
  request: { query: NotificationListQuery },
  responses: {
    200: {
      description:
        "The caller's inbox: one notification per task group, newest first. Archived notifications, snoozed groups, and tasks the caller cannot read are left out.",
      ...json(page(Notification)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const updateNotificationRoute = createRoute({
  method: "patch",
  path: "/api/v1/notifications/{id}",
  operationId: "updateNotification",
  security: authenticated,
  request: {
    params: notificationParams,
    body: { required: true, ...json(UpdateNotification) },
  },
  responses: {
    200: {
      description:
        "Read or snooze changed on the group's notifications up to this one, the ones not archived. The answer is the group as the inbox shows it now.",
      ...json(Notification),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: notificationNotFound,
  },
});

export const archiveNotificationRoute = createRoute({
  method: "post",
  path: "/api/v1/notifications/{id}/archive",
  operationId: "archiveNotification",
  security: authenticated,
  request: { params: notificationParams },
  responses: {
    204: {
      description:
        "The group's notifications up to this one are archived. A newer one stays in the inbox. Archiving again changes nothing.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: problemResponse(
      "No such notification is the caller's, on a task the caller can read.",
    ),
  },
});

export const restoreNotificationRoute = createRoute({
  method: "post",
  path: "/api/v1/notifications/{id}/restore",
  operationId: "restoreNotification",
  security: authenticated,
  request: {
    params: notificationParams,
    query: z.object({ archivedTogether: z.enum(["true", "false"]).optional() }),
  },
  responses: {
    ...archiveNotificationRoute.responses,
    204: {
      description:
        "The notifications of this task that were archived together with this one are back in the inbox. With archivedTogether=true, restores the same archive across all of the caller's tasks. Each one is read or unread, and snoozed until the same time, as it was when it was archived. Nothing changes if this one is not archived.",
    },
  },
});

export const readAllNotificationsRoute = createRoute({
  method: "post",
  path: "/api/v1/notifications/read-all",
  operationId: "readAllNotifications",
  security: authenticated,
  request: { body: { required: true, ...json(NotificationsUpTo) } },
  responses: {
    204: {
      description:
        "Every notification up to `upToId` that the inbox shows is read. With `inboxTab`, only the notifications of the groups in that tab.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: upToNotFound,
  },
});

export const readTaskNotificationsRoute = createRoute({
  method: "post",
  path: "/api/v1/tasks/{ref}/notifications/read",
  operationId: "readTaskNotifications",
  security: authenticated,
  request: {
    params: z.object({ ref: TaskRef }),
    body: { required: true, ...json(ReadTaskNotifications) },
  },
  responses: {
    ...readAllNotificationsRoute.responses,
    204: {
      description:
        "Every unread notification of the caller on this task up to `upToEventSeq` that is not archived or snoozed is read, except mentions by the agent that currently holds the task. Repeating with the same `upToEventSeq` changes nothing.",
    },
    404: taskNotFound,
  },
});

const archiveReadQuery = z.object({ returnId: z.literal("true").optional() });
export const archiveReadNotificationsRoute = createRoute({
  method: "post",
  path: "/api/v1/notifications/archive-read",
  operationId: "archiveReadNotifications",
  security: authenticated,
  request: { ...readAllNotificationsRoute.request, query: archiveReadQuery },
  responses: {
    200: { description: "An ID from this archive.", ...json(NotificationId) },
    204: {
      description:
        "Every group whose notifications up to `upToId` are all read and not snoozed has those notifications archived. With `inboxTab`, only the groups in that tab.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: upToNotFound,
  },
});

export const listTaskSubscribersRoute = createRoute({
  method: "get",
  path: "/api/v1/tasks/{ref}/subscribers",
  operationId: "listTaskSubscribers",
  security: authenticated,
  request: { params: z.object({ ref: TaskRef }), query: PageQuery },
  responses: {
    200: {
      description:
        "The people subscribed to the task who can read it, by actor ID.",
      ...json(page(ActorSummary)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
  },
});

export const subscribeToTaskRoute = createRoute({
  method: "put",
  path: "/api/v1/tasks/{ref}/subscribers/{userId}",
  operationId: "subscribeToTask",
  security: authenticated,
  request: { params: subscriberParams },
  responses: {
    204: {
      description:
        "The person is subscribed. Subscribing a subscriber changes nothing.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: taskNotFound,
    422: problemResponse(
      "`actor-not-eligible`: the actor does not exist, is deactivated, or is not a person. `actor-not-member`: the task's project is private, and the person is neither a member of it nor a workspace owner.",
    ),
  },
});

export const unsubscribeFromTaskRoute = createRoute({
  method: "delete",
  path: "/api/v1/tasks/{ref}/subscribers/{userId}",
  operationId: "unsubscribeFromTask",
  security: authenticated,
  request: { params: subscriberParams },
  responses: {
    204: {
      description:
        "The caller is not subscribed. A later assignment or mention subscribes them again.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "`forbidden`: `userId` names someone other than the caller, or the credentials lack the `tasks:write` scope.",
    ),
    404: taskNotFound,
  },
});

export const getNotificationSettingsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/notification-settings",
  operationId: "getNotificationSettings",
  security: authenticated,
  responses: {
    200: {
      description:
        "The caller's preferences. Every category and channel starts on.",
      ...json(NotificationSettings),
    },
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const unsubscribeFromEmailRoute = createRoute({
  method: "post",
  path: "/api/v1/email-unsubscribe",
  operationId: "unsubscribeFromEmail",
  description:
    "Turns off email notifications for the person the token names. It needs no sign-in, because the token authorizes the change. A mail client's one-click unsubscribe (RFC 8058) posts here with the form body `List-Unsubscribe=One-Click`, which the server ignores.",
  request: {
    query: z.object({
      token: z.string().min(1).openapi({
        description:
          "The token from the `List-Unsubscribe` header or the unsubscribe link of a notification email.",
      }),
    }),
  },
  responses: {
    204: {
      description:
        "The email channel is off. Every other preference is unchanged.",
    },
    400: validationResponse,
    403: problemResponse("`forbidden`: the token is not valid."),
    413: bodyTooLargeResponse,
  },
});

export const updateNotificationSettingsRoute = createRoute({
  method: "patch",
  path: "/api/v1/me/notification-settings",
  operationId: "updateNotificationSettings",
  security: authenticated,
  request: { body: { required: true, ...json(UpdateNotificationSettings) } },
  responses: {
    200: {
      description: "The preferences after the merge.",
      ...json(NotificationSettings),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
  },
});

export const OutcomeNoticeId = brandedId("OutcomeNoticeId");
export type OutcomeNoticeId = z.infer<typeof OutcomeNoticeId>;
export const OutcomeNoticeKind = z.enum(["mention", "posted"]);
export type OutcomeNoticeKind = z.infer<typeof OutcomeNoticeKind>;
export const outcomeNoticeCategory: Record<
  OutcomeNoticeKind,
  NotificationCategory
> = { mention: "mentions", posted: "statusChanges" };
export const OutcomeNotice = z
  .object({
    id: OutcomeNoticeId,
    kind: OutcomeNoticeKind,
    createdAt: z.iso.datetime(),
    readAt: z.iso.datetime().nullable(),
    archivedAt: z.iso.datetime().nullable(),
    outcome: z.object({ id: OutcomeId, name: z.string() }),
    update: z.object({
      id: OutcomeUpdateId,
      health: OutcomeHealth,
      author: z.nullable(ActorRef),
      excerpt: z.string(),
      text: Excerpt,
    }),
  })
  .openapi("OutcomeNotice");

const noticePath = "/api/v1/outcome-notices";
const patchNotice = z.strictObject({
  read: z.boolean().optional(),
  archived: z.boolean().optional(),
});
const throughNotice = z.strictObject({ through: OutcomeNoticeId });
export const listOutcomeNoticesRoute = createRoute({
  method: "get",
  path: noticePath,
  operationId: "listOutcomeNotices",
  security: authenticated,
  responses: {
    ...listNotificationsRoute.responses,
    200: {
      description: "Project update notices.",
      ...json(z.object({ data: z.array(OutcomeNotice) })),
    },
  },
});
export const updateOutcomeNoticeRoute = createRoute({
  method: "patch",
  path: `${noticePath}/{id}`,
  operationId: "updateOutcomeNotice",
  security: authenticated,
  request: {
    params: z.object({ id: OutcomeNoticeId }),
    body: { required: true, ...json(patchNotice) },
  },
  responses: {
    ...updateNotificationRoute.responses,
    200: { description: "Updated notice.", ...json(OutcomeNotice) },
  },
});
export const readAllOutcomeNoticesRoute = createRoute({
  method: "post",
  path: `${noticePath}/read-all`,
  operationId: "readAllOutcomeNotices",
  security: authenticated,
  request: { body: { required: true, ...json(throughNotice) } },
  responses: readAllNotificationsRoute.responses,
});
