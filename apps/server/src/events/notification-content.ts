import type {
  ActorId,
  Event,
  EventType,
  NotificationType,
  TaskId,
} from "@resolay/schema";
import { inArray } from "drizzle-orm";
import {
  type Content,
  closedBy,
  type LinkedTask,
  type Phrase,
  phrasedContent,
} from "../chat/content.ts";
import type { Queryable } from "../db/client.ts";
import { summaries } from "../db/graph.ts";
import { event as eventTable } from "../db/schema.ts";
import { actorRefs } from "../db/tasks.ts";
import { toEvent } from "./log.ts";

const systemWriter = "Resolay";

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

export type NotificationSource = {
  type: NotificationType;
  taskId: TaskId;
  eventSeq: number;
  actorId: ActorId | null;
  commentDeleted: boolean;
};

export type RenderedNotification =
  | (LinkedTask & { kind: "rendered"; content: Content })
  | {
      kind: "unrendered";
      reason: "task-not-visible" | "event-pruned" | "nothing-to-send";
    };

export async function notificationRenderer(
  db: Queryable,
  publicUrl: URL,
  sources: readonly NotificationSource[],
): Promise<(source: NotificationSource) => RenderedNotification> {
  const [events, tasks, writers] = await Promise.all([
    db
      .select()
      .from(eventTable)
      .where(
        inArray(
          eventTable.seq,
          sources.map(({ eventSeq }) => eventSeq),
        ),
      ),
    summaries(
      db,
      sources.map(({ taskId }) => taskId),
    ),
    actorRefs(
      db,
      sources.map(({ actorId }) => actorId),
    ),
  ]);
  const eventsBySeq = new Map(events.map((row) => [row.seq, toEvent(row)]));
  return ({ type, taskId, eventSeq, actorId, commentDeleted }) => {
    const shown = tasks.get(taskId);
    if (!shown) return { kind: "unrendered", reason: "task-not-visible" };
    const event = eventsBySeq.get(eventSeq);
    if (!event) return { kind: "unrendered", reason: "event-pruned" };
    const linked: LinkedTask = {
      task: { identifier: shown.identifier, title: shown.title },
      taskUrl: new URL(`/tasks/${shown.identifier}`, publicUrl).href,
    };
    const content = notificationContent({
      type,
      event,
      writer: (actorId && writers.get(actorId)?.displayName) ?? systemWriter,
      ...linked,
    });
    if (!content) return { kind: "unrendered", reason: "nothing-to-send" };
    return {
      kind: "rendered",
      ...linked,
      content: commentDeleted ? { ...content, excerpt: null } : content,
    };
  };
}
