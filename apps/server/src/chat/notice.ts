import { ChatEventType, type Event } from "@resolay/schema";
import { eq } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { actor, project, task } from "../db/schema.ts";
import { type EventRow, toEvent } from "../events/log.ts";
import type { ChatEvent, ChatNotice } from "./content.ts";

function isChatEvent(event: Event): event is ChatEvent {
  return ChatEventType.safeParse(event.type).success;
}

export async function chatNoticeOf(
  db: Queryable,
  publicUrl: URL,
  row: EventRow,
): Promise<ChatNotice | null> {
  const event = toEvent(row);
  if (!isChatEvent(event) || event.taskId === null) return null;
  const [subject] = await db
    .select({
      key: project.key,
      number: task.number,
      title: task.title,
      writer: actor.displayName,
    })
    .from(task)
    .innerJoin(project, eq(project.id, task.projectId))
    .innerJoin(actor, eq(actor.id, event.actor.id))
    .where(eq(task.id, event.taskId));
  if (!subject) return null;
  const identifier = `${subject.key}-${subject.number}`;
  return {
    event,
    writer: subject.writer,
    task: { identifier, title: subject.title },
    taskUrl: new URL(`/tasks/${identifier}`, publicUrl).toString(),
  };
}
