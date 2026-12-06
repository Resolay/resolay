import type {
  ChangeTimelineItem,
  CommentTimelineItem,
  DiscussionComment,
  TimelineItem,
} from "@resolay/schema";

type ProgressComment = Extract<DiscussionComment, { type: "agent_progress" }>;

export type TimelineRow =
  | ChangeTimelineItem
  | CommentTimelineItem
  | { kind: "progress"; comments: [ProgressComment, ...ProgressComment[]] };

export function rowsOf(items: readonly TimelineItem[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const item of items) {
    const last = rows.at(-1);
    if (item.kind === "comment" && item.comment.type === "agent_progress") {
      if (last?.kind === "progress") last.comments.push(item.comment);
      else rows.push({ kind: "progress", comments: [item.comment] });
    } else {
      rows.push(item);
    }
  }
  return rows;
}
