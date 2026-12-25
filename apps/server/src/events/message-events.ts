import type { Event } from "@resolay/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { comment, event } from "../db/schema.ts";
import type { EventRow } from "./log.ts";
import { type VisibleEvent, visibleColumns } from "./matching.ts";

export type MessageEvent = VisibleEvent & {
  row: EventRow;
  currentText: string | null;
};

const commentId = sql`coalesce((${event.data} -> 'handoff' ->> 'id')::uuid, ${event.subjectId})`;

export async function messageEventsOf(
  db: Queryable,
  seqs: readonly number[],
): Promise<Map<number, MessageEvent>> {
  const rows = await db
    .select({ ...visibleColumns, row: event, currentText: comment.body })
    .from(event)
    .leftJoin(
      comment,
      and(eq(comment.id, commentId), isNull(comment.deletedAt)),
    )
    .where(inArray(event.seq, [...new Set(seqs)]));
  return new Map(rows.map((found) => [found.seq, found]));
}

function commentIn(event: Event): { body: string } | null {
  switch (event.type) {
    case "task.assigned":
    case "task.delegated":
      return event.data.handoff;
    case "comment.created":
      return event.data.object;
    default:
      return null;
  }
}

export function withCurrentText<Told extends Event>(
  event: Told,
  currentText: string | null,
  taskMoved = false,
): Told {
  const written = commentIn(event);
  if (written && written.body !== currentText) {
    written.body = taskMoved ? "" : (currentText ?? "");
  }
  return event;
}
