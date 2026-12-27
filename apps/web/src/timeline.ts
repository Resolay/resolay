import type {
  ActorSummary,
  ChangeTimelineItem,
  CommentId,
  CommentTimelineItem,
  DiscussionComment,
  TimelineItem,
} from "@resolay/schema";
import { mentionPattern } from "./markdown/links.ts";

type ProgressComment = Extract<DiscussionComment, { type: "agent_progress" }>;

type Thread = CommentTimelineItem & { replies: DiscussionComment[] };

export type TimelineRow =
  | ChangeTimelineItem
  | Thread
  | { kind: "progress"; comments: [ProgressComment, ...ProgressComment[]] };

export function rowsOf(
  items: readonly TimelineItem[],
  actors: readonly Pick<ActorSummary, "kind" | "handle">[],
): TimelineRow[] {
  const answers = items.map(
    (it) => it.kind === "comment" && it.comment.parentId,
  );
  const isMessage = ({ id, parentId, body }: DiscussionComment) =>
    parentId !== null ||
    answers.includes(id) ||
    [...body.matchAll(mentionPattern)].some(([, name]) =>
      actors.some(
        ({ kind, handle }) =>
          kind === "human" && handle === name?.toLowerCase(),
      ),
    );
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
    } else if (comment.type === "agent_progress" && !isMessage(comment)) {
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
