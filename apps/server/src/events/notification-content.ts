import type { Event, EventType, NotificationType } from "@resolay/schema";
import {
  type Content,
  closedBy,
  type LinkedTask,
  type Phrase,
  phrasedContent,
} from "../chat/content.ts";

export const systemWriter = "Resolay";

type NotificationNotice = LinkedTask & {
  type: NotificationType;
  event: Event;
  writer: string;
};

type EventOf<Type extends EventType> = Extract<Event, { type: Type }>;

type NotificationPhrasing = (event: Event, writer: string) => Phrase | null;

function from<Type extends EventType>(
  types: readonly Type[],
  phrase: (event: EventOf<Type>, writer: string) => Phrase | null,
): NotificationPhrasing {
  return (event, writer) =>
    (types as readonly EventType[]).includes(event.type)
      ? phrase(event as EventOf<Type>, writer)
      : null;
}

const handoffNote = ({
  data,
}: EventOf<"task.assigned" | "task.delegated">): string | null =>
  data.handoff?.body ?? null;

const notificationPhrasings: Record<NotificationType, NotificationPhrasing> = {
  taskAssignedToYou: from(["task.assigned"], (event, writer) => ({
    around: [`${writer} assigned`, " to you"],
    body: handoffNote(event),
  })),
  taskDelegatedToYou: from(["task.delegated"], (event, writer) => ({
    around: [`${writer} delegated`, " to you"],
    body: handoffNote(event),
  })),
  taskReturnedToYou: from(["task.delegated"], (event, writer) => ({
    around: [`${writer} handed`, " back to you"],
    body: handoffNote(event),
  })),
  taskUnassignedFromYou: from(["task.assigned"], (event, writer) => ({
    around: [`${writer} unassigned you from`, ""],
    body: handoffNote(event),
  })),
  taskMention: from(["task.created", "task.updated"], (_, writer) => ({
    around: [`${writer} mentioned you in`, ""],
    body: null,
  })),
  taskCommentMention: from(["comment.created"], ({ data }, writer) => ({
    around: [`${writer} mentioned you in a comment on`, ""],
    body: data.object.body,
  })),
  taskNewComment: from(["comment.created"], ({ data }, writer) => ({
    around: [`${writer} commented on`, ""],
    body: data.object.body,
  })),
  taskStatusChanged: from(["task.updated"], (event, writer) => {
    const closing = closedBy(event);
    return closing === null
      ? null
      : { around: [`${writer} ${closing}`, ""], body: null };
  }),
  taskPriorityUrgent: from(["task.updated"], (_, writer) => ({
    around: [`${writer} set the priority of`, " to Urgent"],
    body: null,
  })),
  taskUnblocked: from(["task.unblocked"], () => ({
    around: ["", " is unblocked"],
    body: null,
  })),
};

export function notificationContent({
  type,
  event,
  writer,
  ...linked
}: NotificationNotice): Content | null {
  const phrase = notificationPhrasings[type](event, writer);
  return phrase && phrasedContent(phrase, linked);
}
