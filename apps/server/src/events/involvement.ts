import {
  ActorId,
  type ChatEventType,
  type EventType,
  NotificationType,
  type TaskId,
} from "@resolay/schema";
import { closedBy } from "../chat/content.ts";
import type { NotificationRecipient } from "../db/schema.ts";
import type { NewEvent } from "./log.ts";

type EventOf<Type extends EventType> = Extract<NewEvent, { type: Type }>;

type InvolvedIn<Type extends EventType> = (
  event: EventOf<Type>,
  taskHolderId: ActorId | null,
) => readonly (string | null | undefined)[];

const unlessWriter = (event: NewEvent, id: string | null) =>
  id === event.actor.id ? null : id;

const involvement: { [Type in EventType]?: InvolvedIn<Type> } = {
  "task.assigned": ({ data }) => [
    data.assignee.previous?.id,
    data.assignee.current?.id,
  ],
  "task.delegated": ({ data }) => [
    data.delegate.previous?.id,
    data.delegate.current?.id,
  ],
  "task.unblocked": ({ data }) => [data.object.holderId],
  "task.children_resolved": ({ data }) => [data.object.holderId],
  "task.updated": (event) =>
    "statusId" in event.data.previous
      ? [unlessWriter(event, event.data.object.holderId)]
      : [],
  "comment.created": (event, taskHolderId) => [
    ...event.data.mentions,
    unlessWriter(event, taskHolderId),
  ],
  "comment.updated": ({ data }) => data.mentions,
  "comment.deleted": ({ data }) => data.mentions,
  "comment.resolution_changed": ({ data }) => data.mentions,
  "agent.project_access_changed": ({ subject }) => [subject.id],
  "pull_request.updated": (_, taskHolderId) => [taskHolderId],
};

function actorIds(listed: readonly (string | null | undefined)[]): string[] {
  return [
    ...new Set(listed.filter((id): id is string => typeof id === "string")),
  ];
}

export function involvedActorIds(
  event: NewEvent,
  taskHolderId: ActorId | null,
): string[] {
  const rule = involvement[event.type] as InvolvedIn<EventType> | undefined;
  return actorIds(rule?.(event as never, taskHolderId) ?? []);
}

type PostedToChannel<Type extends EventType> = (
  event: EventOf<Type>,
) => boolean;

const channelPosts: { [Type in ChatEventType]: PostedToChannel<Type> } = {
  "task.created": () => true,
  "task.assigned": () => true,
  "task.delegated": () => true,
  "task.unblocked": () => true,
  "task.children_resolved": () => true,
  "task.updated": (event) => closedBy(event) !== null,
  "comment.created": ({ data }) => data.object.type === "comment",
};

export function notifiesChannel(event: NewEvent): boolean {
  const posts = channelPosts as Partial<
    Record<EventType, PostedToChannel<EventType>>
  >;
  return posts[event.type]?.(event as never) ?? false;
}

type NotifiedBy<Type extends EventType> = (
  event: EventOf<Type>,
) => readonly (string | null)[];

function newHolder(
  event: EventOf<"task.assigned" | "task.delegated">,
): (string | null)[] {
  const { object, change } = event.data;
  const { assigneeId, delegateId } = change.changes;
  const holderBefore =
    (delegateId ? delegateId.from : object.delegateId) ??
    (assigneeId ? assigneeId.from : object.assigneeId);
  return object.holderId === holderBefore
    ? []
    : [unlessWriter(event, object.holderId)];
}

const notified: { [Type in EventType]?: NotifiedBy<Type> } = {
  "task.assigned": (event) =>
    event.data.change.changes.delegateId?.to ? [] : newHolder(event),
  "task.delegated": newHolder,
  "comment.created": (event) =>
    event.data.mentions.map((id) => unlessWriter(event, id)),
};

function changeIdOf(event: NewEvent): string | null {
  switch (event.type) {
    case "task.assigned":
    case "task.delegated":
      return event.data.change.id;
    case "comment.created":
      return event.data.object.changeId;
    default:
      return null;
  }
}

type Drafted = { userId: string | null | undefined; type: NotificationType };

type InboxRule<Type extends EventType> = (
  event: EventOf<Type>,
  subscribers: readonly ActorId[],
  taskHolderId: ActorId | null,
) => readonly Drafted[];

const each =
  (type: NotificationType) =>
  (ids: readonly (string | null | undefined)[]): Drafted[] =>
    ids.map((userId) => ({ userId, type }));

const inboxRules: { [Type in EventType]?: InboxRule<Type> } = {
  "task.assigned": ({ data }) => [
    { userId: data.assignee.current?.id, type: "taskAssignedToYou" },
    { userId: data.assignee.previous?.id, type: "taskUnassignedFromYou" },
  ],
  "task.delegated": ({ data: { delegate, object } }) =>
    delegate.current
      ? [{ userId: delegate.current.id, type: "taskDelegatedToYou" }]
      : object.holderId !== null && object.holderId === object.assigneeId
        ? [{ userId: object.assigneeId, type: "taskReturnedToYou" }]
        : [],
  "task.created": ({ data }) => each("taskMention")(data.mentions ?? []),
  "task.updated": (event, subscribers) => [
    ...each("taskMention")(event.data.mentions ?? []),
    ...(closedBy(event) ? each("taskStatusChanged")(subscribers) : []),
    ...("priority" in event.data.previous && event.data.object.priority === 1
      ? each("taskPriorityUrgent")(subscribers)
      : []),
  ],
  "comment.created": ({ data }, subscribers) => [
    ...each("taskCommentMention")(data.mentions),
    ...(data.object.type === "comment"
      ? each("taskNewComment")(subscribers)
      : []),
  ],
  "task.unblocked": (_, subscribers) => each("taskUnblocked")(subscribers),
  "pull_request.updated": (
    { data: { object, previous } },
    subscribers,
    holder,
  ) => [
    ...("state" in previous && object.state === "merged"
      ? each("pullRequestMerged")(subscribers)
      : []),
    ...("state" in previous && object.state === "closed"
      ? each("pullRequestClosed")(subscribers)
      : []),
    ...("checks" in previous &&
    object.checks === "failing" &&
    object.state === "open"
      ? [{ userId: holder, type: "pullRequestChecksFailed" as const }]
      : []),
    ...("review" in previous && object.review === "changesRequested"
      ? each("pullRequestChangesRequested")(subscribers)
      : []),
    ...("review" in previous && object.review === "approved"
      ? each("pullRequestApproved")(subscribers)
      : []),
  ],
};

const precedence = (type: NotificationType) =>
  NotificationType.options.indexOf(type);

export function notificationsPerEvent(
  events: readonly NewEvent[],
  subscribersOf: ReadonlyMap<string, readonly ActorId[]>,
  holdersOf: ReadonlyMap<TaskId | null, ActorId | null> = new Map(),
): NotificationRecipient[][] {
  const chosen = new Map<string, NotificationRecipient & { index: number }>();
  events.forEach((event, index) => {
    const rule = inboxRules[event.type] as InboxRule<EventType> | undefined;
    if (!rule || event.taskId === null) return;
    const subscribers = subscribersOf.get(event.taskId) ?? [];
    const holder = holdersOf.get(event.taskId) ?? null;
    for (const { userId, type } of rule(event as never, subscribers, holder)) {
      const recipient = unlessWriter(event, userId ?? null);
      if (recipient === null) continue;
      const key = `${event.taskId} ${recipient}`;
      const held = chosen.get(key);
      if (held && precedence(held.type) <= precedence(type)) continue;
      chosen.set(key, { userId: ActorId.parse(recipient), type, index });
    }
  });
  const perEvent = events.map((): NotificationRecipient[] => []);
  for (const { index, userId, type } of chosen.values()) {
    const event = events[index];
    const handoff = event?.type === "task.delegated" && event.data.handoff;
    perEvent[index]?.push({
      userId,
      type,
      ...(handoff && { commentId: handoff.id }),
    });
  }
  return perEvent;
}

const subscribing: {
  [Type in EventType]?: (
    event: EventOf<Type>,
  ) => readonly (string | null | undefined)[];
} = {
  "task.created": ({ data }) => [
    data.object.creatorId,
    ...(data.mentions ?? []),
  ],
  "task.updated": ({ data }) => data.mentions ?? [],
  "task.assigned": ({ data }) => [data.assignee.current?.id],
  "task.delegated": ({ data }) => [data.delegate.current?.id],
  "comment.created": ({ actor, data }) => [actor.id, ...data.mentions],
};

export function subscriptionsOf(
  events: readonly NewEvent[],
): { taskId: TaskId; userId: ActorId }[] {
  return events.flatMap((event) => {
    const rule = subscribing[event.type] as
      | ((event: NewEvent) => readonly (string | null | undefined)[])
      | undefined;
    const { taskId } = event;
    if (!rule || taskId === null) return [];
    return actorIds(rule(event)).map((id) => ({
      taskId,
      userId: ActorId.parse(id),
    }));
  });
}

export function notifiedActorIdsPerEvent(
  events: readonly NewEvent[],
): string[][] {
  const notifiedByChange = new Map<string, Set<string>>();
  return events.map((event) => {
    const rule = notified[event.type] as NotifiedBy<EventType> | undefined;
    const listed = actorIds(rule?.(event as never) ?? []);
    const changeId = changeIdOf(event);
    if (changeId === null) return listed;
    const earlier = notifiedByChange.get(changeId) ?? new Set<string>();
    const fresh = listed.filter((id) => !earlier.has(id));
    notifiedByChange.set(changeId, new Set([...earlier, ...fresh]));
    return fresh;
  });
}
