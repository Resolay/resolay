import type {
  ChangeTimelineItem,
  CommentId,
  CommentTimelineItem,
  DiscussionComment,
  TimelineItem,
} from "@resolay/schema";

type ProgressComment = Extract<DiscussionComment, { type: "agent_progress" }>;

type Thread = CommentTimelineItem & { replies: DiscussionComment[] };

export type TimelineRow =
  | ChangeTimelineItem
  | Thread
  | { kind: "progress"; comments: [ProgressComment, ...ProgressComment[]] };

export function rowsOf(items: readonly TimelineItem[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const threads = new Map<CommentId, Thread>();
  for (const item of items) {
    if (item.kind === "change") {
      rows.push(item);
      continue;
    }
    const { comment } = item;
    const last = rows.at(-1);
    const answered = comment.parentId && threads.get(comment.parentId);
    if (answered) {
      answered.replies.push(comment);
      threads.set(comment.id, answered);
    } else if (comment.type === "agent_progress" && !comment.parentId) {
      if (last?.kind === "progress") last.comments.push(comment);
      else rows.push({ kind: "progress", comments: [comment] });
    } else {
      const thread: Thread = { ...item, replies: [] };
      threads.set(comment.id, thread);
      rows.push(thread);
    }
  }
  return rows;
}
