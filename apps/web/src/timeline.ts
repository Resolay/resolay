import type {
  ChangeTimelineItem,
  CommentId,
  CommentTimelineItem,
  DiscussionComment,
  TimelineItem,
} from "@resolay/schema";

type ProgressComment = Extract<DiscussionComment, { type: "agent_progress" }>;

type Thread = CommentTimelineItem & { replies: DiscussionComment[] };

type Missing = { kind: "missing"; index: number };

export type TimelineRow =
  | Missing
  | ChangeTimelineItem
  | Thread
  | { kind: "progress"; comments: [ProgressComment, ...ProgressComment[]] };

export function rowsOf(
  items: readonly TimelineItem[],
  missing: number[] = [],
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const threads = new Map<CommentId, Thread>();
  const ordered: (TimelineItem | Missing)[] = [...items];
  for (const index of missing)
    ordered.splice(index, 0, { kind: "missing", index });
  for (const item of ordered) {
    if (item.kind !== "comment") {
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
