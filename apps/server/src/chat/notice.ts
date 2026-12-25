import { ChatEventType, type Event } from "@resolay/schema";
import { and, eq, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { readsTeam, type TeamReader } from "../db/projects.ts";
import { actor, project, task } from "../db/schema.ts";
import { toEvent } from "../events/log.ts";
import {
  type MessageEvent,
  withCurrentText,
} from "../events/message-events.ts";
import type { ChatEvent, ChatNotice } from "./content.ts";

type NamedTask = { projectId: string; identifier: string; title: string };

function isChatEvent(event: Event): event is ChatEvent {
  return ChatEventType.safeParse(event.type).success;
}

function snapshotOf(event: ChatEvent): NamedTask | null {
  return event.type === "comment.created"
    ? (event.data.context?.task ?? null)
    : event.data.object;
}

function nameInEventProject(
  event: ChatEvent,
  current: NamedTask,
): NamedTask | null {
  return (
    [current, snapshotOf(event)].find(
      (named) => named !== null && named.projectId === event.projectId,
    ) ?? null
  );
}

export type ChatNoticeResult = ChatNotice | "not-visible" | null;

export async function chatNoticeOf(
  db: Queryable,
  publicUrl: URL,
  { row, currentText }: MessageEvent,
  reader?: TeamReader,
): Promise<ChatNoticeResult> {
  const event = toEvent(row);
  if (!isChatEvent(event) || event.taskId === null || event.projectId === null)
    return null;
  const [subject] = await db
    .select({
      projectId: task.projectId,
      key: project.key,
      number: task.number,
      title: task.title,
      writer: actor.displayName,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(actor, eq(actor.id, event.actor.id))
    .where(
      and(
        eq(task.id, event.taskId),
        reader && readsTeam(reader, sql`${event.projectId}::uuid`),
      ),
    );
  if (!subject) return reader ? "not-visible" : null;
  const named = nameInEventProject(event, {
    projectId: subject.projectId,
    identifier: `${subject.key}-${subject.number}`,
    title: subject.title,
  });
  if (!named) return null;
  return {
    event: withCurrentText(
      event,
      currentText,
      subject.projectId !== event.projectId,
    ),
    writer: subject.writer,
    task: { identifier: named.identifier, title: named.title },
    taskUrl: new URL(`/tasks/${named.identifier}`, publicUrl).toString(),
  };
}
