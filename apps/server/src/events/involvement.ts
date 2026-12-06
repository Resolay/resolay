import type { ActorId, EventType } from "@resolay/schema";
import type { NewEvent } from "./log.ts";

type InvolvedIn<Type extends EventType> = (
  event: Extract<NewEvent, { type: Type }>,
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

export function involvedActorIds(
  event: NewEvent,
  taskHolderId: ActorId | null,
): string[] {
  const rule = involvement[event.type] as InvolvedIn<EventType> | undefined;
  const listed = rule?.(event as never, taskHolderId) ?? [];
  return [
    ...new Set(listed.filter((id): id is string => typeof id === "string")),
  ];
}
