import {
  type ChangeTimelineItem,
  type CommentTimelineItem,
  DiscussionComment,
  HandoffComment,
  latestCommentsShown,
  TaskChange,
  type TaskDetail,
  type TaskId,
  type TimelineItem,
} from "@resolay/schema";
import { and, asc, desc, eq, isNull, ne, or } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import type { Queryable } from "./client.ts";
import { shownRow } from "./comments.ts";
import { outcomeVisibility, showChangeOutcome } from "./outcome-visibility.ts";
import type { TeamReader } from "./projects.ts";
import { reactionsForComments } from "./reactions.ts";
import { actor, comment, status, task, taskChange } from "./schema.ts";
import { holdsHandoff, visibleTo } from "./tasks.ts";

const viewerOf = (reader?: TeamReader) =>
  reader && "actor" in reader ? reader.actor.id : undefined;

export async function changeItemsOf(
  db: Queryable,
  taskId: TaskId,
  relayOnly: boolean,
): Promise<ChangeTimelineItem[]>;
export async function changeItemsOf(
  db: Queryable,
  taskId: TaskId,
  relayOnly: boolean,
  reader: TeamReader,
): Promise<ChangeTimelineItem[] | null>;
export async function changeItemsOf(
  db: Queryable,
  taskId: TaskId,
  relayOnly: boolean,
  reader?: TeamReader,
): Promise<ChangeTimelineItem[] | null> {
  const rows = await db
    .select({ change: taskChange, handoff: comment, by: actor.kind })
    .from(task)
    .leftJoin(
      taskChange,
      and(
        eq(taskChange.taskId, task.id),
        relayOnly ? eq(taskChange.relay, true) : undefined,
      ),
    )
    .leftJoin(actor, eq(actor.id, taskChange.actorId))
    .leftJoin(comment, eq(comment.changeId, taskChange.id))
    .where(and(eq(task.id, taskId), reader && visibleTo(reader)))
    .orderBy(asc(taskChange.createdAt), asc(taskChange.id));
  if (reader && rows.length === 0) return null;
  const changes = rows.flatMap(({ change, handoff, by }) =>
    change ? [{ change, handoff, by }] : [],
  );
  const visible =
    reader && changes.some(({ change }) => change.changes.outcomeId)
      ? await outcomeVisibility(db, reader)
      : undefined;
  const handoffIds = changes.flatMap(({ handoff }) =>
    handoff && handoff.deletedAt === null ? [handoff.id] : [],
  );
  const reactions = await reactionsForComments(
    db,
    handoffIds,
    viewerOf(reader),
  );
  return changes.map(({ change, handoff, by }) => {
    const stored = TaskChange.parse({
      ...change,
      createdAt: change.createdAt.toISOString(),
      ...(by === "system" && { byServer: true }),
    });
    return {
      kind: "change",
      change: visible ? showChangeOutcome(stored, visible) : stored,
      handoff:
        handoff &&
        HandoffComment.parse(
          shownRow(handoff, reactions.get(handoff.id) ?? []),
        ),
    };
  });
}

function discussionRows(db: Queryable, taskId: TaskId, reader?: TeamReader) {
  return db
    .select({ comment })
    .from(task)
    .leftJoin(
      comment,
      and(eq(comment.taskId, task.id), ne(comment.type, "handoff")),
    )
    .where(and(eq(task.id, taskId), reader && visibleTo(reader)));
}

export type LatestDiscussion = {
  comments: DiscussionComment[];
  hasOlderComments: boolean;
};

export async function latestDiscussion(
  db: Queryable,
  taskId: TaskId,
): Promise<LatestDiscussion>;
export async function latestDiscussion(
  db: Queryable,
  taskId: TaskId,
  reader: TeamReader,
): Promise<LatestDiscussion | null>;
export async function latestDiscussion(
  db: Queryable,
  taskId: TaskId,
  reader?: TeamReader,
): Promise<LatestDiscussion | null> {
  const rows = await discussionRows(db, taskId, reader)
    .orderBy(desc(comment.createdAt), desc(comment.id))
    .limit(latestCommentsShown + 1);
  if (reader && rows.length === 0) return null;
  const comments = rows.flatMap(({ comment: row }) => (row ? [row] : []));
  const shown = comments.slice(0, latestCommentsShown).reverse();
  const reactions = await reactionsForComments(
    db,
    shown.filter((row) => row.deletedAt === null).map((row) => row.id),
    viewerOf(reader),
  );
  return {
    comments: shown.map((row) =>
      DiscussionComment.parse(shownRow(row, reactions.get(row.id) ?? [])),
    ),
    hasOlderComments: comments.length > latestCommentsShown,
  };
}

export async function currentHandoffOf(
  db: Queryable,
  taskId: TaskId,
  reader: Reader,
): Promise<Pick<TaskDetail, "currentHandoff" | "sentHandoffId">> {
  const me = reader.actor.id;
  const sent = and(ne(task.holderId, me), eq(taskChange.actorId, me));
  const rows = await db
    .select({
      change: taskChange,
      body: comment.body,
      noteId: comment.id,
      holderId: task.holderId,
    })
    .from(task)
    .innerJoin(status, eq(status.id, task.statusId))
    .innerJoin(
      taskChange,
      and(
        eq(taskChange.taskId, task.id),
        taskChange.relay,
        eq(taskChange.createdAt, task.holderSince),
      ),
    )
    .leftJoin(
      comment,
      and(eq(comment.changeId, taskChange.id), isNull(comment.deletedAt)),
    )
    .where(
      and(eq(task.id, taskId), or(holdsHandoff(me), sent), visibleTo(reader)),
    );
  const [handoff, ...others] = rows.filter(({ holderId, change }) => {
    if (holderId !== me) return true;
    const { assigneeId, delegateId } = change.changes;
    const before = delegateId?.from ?? assigneeId?.from;
    return before !== me && (delegateId || assigneeId?.to === me);
  });
  if (!handoff?.body || !handoff.noteId || others.length > 0) return {};
  if (handoff.holderId !== me) return { sentHandoffId: handoff.noteId };
  const { actorId, createdAt } = handoff.change;
  const at = createdAt.toISOString();
  return { currentHandoff: { actorId, at, body: handoff.body } };
}

function timeOf(item: TimelineItem): string {
  const { createdAt, id } = item.kind === "change" ? item.change : item.comment;
  return `${createdAt} ${id}`;
}

export async function timelineOf(
  db: Queryable,
  taskId: TaskId,
  reader: TeamReader,
): Promise<TimelineItem[] | null> {
  const changes = await changeItemsOf(db, taskId, false, reader);
  if (!changes) return null;
  const commentRows = await discussionRows(db, taskId, reader);
  if (commentRows.length === 0) return null;
  const rows = commentRows.flatMap(({ comment: row }) => (row ? [row] : []));
  const reactions = await reactionsForComments(
    db,
    rows.filter((row) => row.deletedAt === null).map((row) => row.id),
    viewerOf(reader),
  );
  const comments: CommentTimelineItem[] = rows.map((row) => ({
    kind: "comment",
    comment: DiscussionComment.parse(
      shownRow(row, reactions.get(row.id) ?? []),
    ),
  }));
  return [...changes, ...comments].sort((a, b) =>
    timeOf(a) < timeOf(b) ? -1 : 1,
  );
}
