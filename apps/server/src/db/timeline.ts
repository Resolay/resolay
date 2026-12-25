import {
  type ChangeTimelineItem,
  type CommentTimelineItem,
  DiscussionComment,
  HandoffComment,
  latestCommentsShown,
  TaskChange,
  type TaskId,
  type TimelineItem,
} from "@resolay/schema";
import { and, asc, desc, eq, ne } from "drizzle-orm";
import type { Queryable } from "./client.ts";
import { shownRow } from "./comments.ts";
import { outcomeVisibility, showChangeOutcome } from "./outcome-visibility.ts";
import type { TeamReader } from "./projects.ts";
import { comment, taskChange } from "./schema.ts";

export async function changeItemsOf(
  db: Queryable,
  taskId: TaskId,
  relayOnly: boolean,
  reader?: TeamReader,
): Promise<ChangeTimelineItem[]> {
  const rows = await db
    .select({ change: taskChange, handoff: comment })
    .from(taskChange)
    .leftJoin(comment, eq(comment.changeId, taskChange.id))
    .where(
      and(
        eq(taskChange.taskId, taskId),
        relayOnly ? eq(taskChange.relay, true) : undefined,
      ),
    )
    .orderBy(asc(taskChange.createdAt), asc(taskChange.id));
  const visible =
    reader && rows.some(({ change }) => change.changes.outcomeId)
      ? await outcomeVisibility(db, reader)
      : undefined;
  return rows.map(({ change, handoff }) => {
    const stored = TaskChange.parse({
      ...change,
      createdAt: change.createdAt.toISOString(),
    });
    return {
      kind: "change",
      change: visible ? showChangeOutcome(stored, visible) : stored,
      handoff: handoff && HandoffComment.parse(shownRow(handoff)),
    };
  });
}

function discussionRows(db: Queryable, taskId: TaskId) {
  return db
    .select()
    .from(comment)
    .where(and(eq(comment.taskId, taskId), ne(comment.type, "handoff")));
}

export async function latestDiscussion(
  db: Queryable,
  taskId: TaskId,
): Promise<DiscussionComment[]> {
  const rows = await discussionRows(db, taskId)
    .orderBy(desc(comment.createdAt), desc(comment.id))
    .limit(latestCommentsShown);
  return rows.reverse().map((row) => DiscussionComment.parse(shownRow(row)));
}

function timeOf(item: TimelineItem): string {
  const { createdAt, id } = item.kind === "change" ? item.change : item.comment;
  return `${createdAt} ${id}`;
}

export async function timelineOf(
  db: Queryable,
  taskId: TaskId,
  reader: TeamReader,
): Promise<TimelineItem[]> {
  const changes = await changeItemsOf(db, taskId, false, reader);
  const comments: CommentTimelineItem[] = (
    await discussionRows(db, taskId)
  ).map((row) => ({
    kind: "comment",
    comment: DiscussionComment.parse(shownRow(row)),
  }));
  return [...changes, ...comments].sort((a, b) =>
    timeOf(a) < timeOf(b) ? -1 : 1,
  );
}
