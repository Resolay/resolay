import type { ActorId, ChatEventType, EventType } from "@resolay/schema";
import { closedBy } from "../chat/content.ts";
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
  "agent.project_access_changed": ({ subject }) => [subject.id],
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
  "task.assigned": newHolder,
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
