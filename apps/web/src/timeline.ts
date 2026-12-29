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

export const ACTIVITY_FOLD_LIMIT = 40;
export const ACTIVITY_HEAD_COUNT = 3;
export const ACTIVITY_TAIL_COUNT = 30;

export type ActivitySlice =
  | { folded: false; rows: readonly TimelineRow[] }
  | {
      folded: true;
      head: readonly TimelineRow[];
      hidden: readonly TimelineRow[];
      tail: readonly TimelineRow[];
    };

function rowComments(row: TimelineRow) {
  if (row.kind === "comment") return [row.comment, ...row.replies];
  if (row.kind === "progress") return row.comments;
  return row.handoff ? [row.handoff] : [];
}

function rowHasComment(row: TimelineRow, commentId: string): boolean {
  return rowComments(row).some(
    (comment) => comment.deletedAt === null && comment.id === commentId,
  );
}

function rowHasDraft(
  row: TimelineRow,
  drafts: Readonly<Record<string, string>>,
): boolean {
  if (row.kind !== "comment") return false;
  if (drafts[`${row.comment.taskId}/${row.comment.id}`]) return true;
  return rowComments(row).some((comment) =>
    Boolean(drafts[`${comment.taskId}/${comment.id}/edit`]),
  );
}

export function initialHiddenCount(rows: readonly TimelineRow[]): number {
  return rows.length > ACTIVITY_FOLD_LIMIT
    ? rows.length - ACTIVITY_HEAD_COUNT - ACTIVITY_TAIL_COUNT
    : 0;
}

export function sliceActivity(
  rows: readonly TimelineRow[],
  hiddenCount: number,
): ActivitySlice {
  const count = Math.min(
    hiddenCount,
    Math.max(0, rows.length - ACTIVITY_HEAD_COUNT),
  );
  if (count <= 0) return { folded: false, rows };
  const tailStart = ACTIVITY_HEAD_COUNT + count;
  return {
    folded: true,
    head: rows.slice(0, ACTIVITY_HEAD_COUNT),
    hidden: rows.slice(ACTIVITY_HEAD_COUNT, tailStart),
    tail: rows.slice(tailStart),
  };
}

export function hiddenHasTarget(
  hidden: readonly TimelineRow[],
  targetCommentIds: readonly string[],
  drafts: Readonly<Record<string, string>>,
): boolean {
  return hidden.some(
    (row) =>
      targetCommentIds.some((id) => rowHasComment(row, id)) ||
      rowHasDraft(row, drafts),
  );
}
