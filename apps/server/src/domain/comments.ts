import type {
  ActorId,
  Comment,
  CommentId,
  CreateComment,
  ProjectId,
  TaskId,
} from "@resolay/schema";
import { type NewEvent, newEvent } from "../events/log.ts";
import type { Writer } from "./tasks.ts";

export type CommentRefusal =
  | { problem: "handoff-needs-change" }
  | { problem: "agent-progress-agents-only" }
  | { problem: "comment-parent-not-on-task" };

export type CommentChangeRefusal =
  | { problem: "forbidden" }
  | { problem: "comment-deleted" };

export type CommentResolutionRefusal = {
  problem: "comment-deleted" | "comment-not-thread";
};

export type StaleComment = { problem: "precondition-failed"; comment: Comment };

export type CommentWrite = { comment: Comment; events: NewEvent[] };

export type CommentTask = { id: TaskId; projectId: ProjectId };

export type CommentDraft = {
  id: CommentId;
  at: string;
  mentions: readonly ActorId[];
};

const unresolved = { resolvedById: null, resolvedAt: null };

export const lastWrittenAt = ({ createdAt, editedAt }: Comment) =>
  editedAt ?? createdAt;

export function shownComment(comment: Comment): Comment {
  return comment.deletedAt === null
    ? comment
    : { ...comment, body: "", reactions: [] };
}

export function postComment(
  request: CreateComment,
  task: CommentTask,
  parent: { taskId: TaskId } | null,
  by: Writer,
  { id, at, mentions }: CommentDraft,
): CommentWrite | CommentRefusal {
  const { type } = request;
  if (type === "handoff") return { problem: "handoff-needs-change" };
  if (type === "agent_progress" && by.kind !== "agent") {
    return { problem: "agent-progress-agents-only" };
  }
  if (request.parentId !== null && parent?.taskId !== task.id) {
    return { problem: "comment-parent-not-on-task" };
  }
  const comment: Comment = {
    id,
    taskId: task.id,
    authorId: by.id,
    parentId: request.parentId,
    body: request.body,
    createdAt: at,
    editedAt: null,
    deletedAt: null,
    type,
    changeId: null,
    reactions: [],
    ...unresolved,
  };
  return {
    comment,
    events: [
      newEvent(
        "comment.created",
        by,
        { type: "comment", id },
        { object: comment, mentions: [...mentions] },
        task.projectId,
        task.id,
      ),
    ],
  };
}

export function editComment(
  stored: Comment,
  projectId: ProjectId,
  by: Writer,
  body: string,
  expected: string | null,
  { at, mentions }: Omit<CommentDraft, "id">,
): CommentWrite | CommentChangeRefusal | StaleComment {
  if (stored.authorId !== by.id) return { problem: "forbidden" };
  if (stored.deletedAt !== null) return { problem: "comment-deleted" };
  if (stored.body === body) return { comment: stored, events: [] };
  const before = lastWrittenAt(stored);
  if (expected !== null && expected !== before)
    return { problem: "precondition-failed", comment: stored };
  const later = Math.max(Date.parse(at), Date.parse(before) + 1);
  const editedAt = new Date(later).toISOString();
  const comment: Comment = { ...stored, body, editedAt };
  return {
    comment,
    events: [
      newEvent(
        "comment.updated",
        by,
        { type: "comment", id: comment.id },
        {
          object: comment,
          previous: { body: stored.body, editedAt: stored.editedAt },
          mentions: [...mentions],
        },
        projectId,
        comment.taskId,
      ),
    ],
  };
}

export function deleteComment(
  stored: Comment,
  projectId: ProjectId,
  by: Writer,
  { at, mentions }: Omit<CommentDraft, "id">,
): CommentWrite | Extract<CommentChangeRefusal, { problem: "forbidden" }> {
  if (stored.authorId !== by.id) return { problem: "forbidden" };
  if (stored.deletedAt !== null) {
    return { comment: shownComment(stored), events: [] };
  }
  const comment = shownComment({ ...stored, deletedAt: at, ...unresolved });
  return {
    comment,
    events: [
      newEvent(
        "comment.deleted",
        by,
        { type: "comment", id: comment.id },
        { object: comment, mentions: [...mentions] },
        projectId,
        comment.taskId,
      ),
    ],
  };
}

export function setCommentResolved(
  stored: Comment,
  projectId: ProjectId,
  by: Writer,
  resolved: boolean,
  { at, mentions }: Omit<CommentDraft, "id">,
): CommentWrite | CommentResolutionRefusal {
  if (stored.type === "handoff" || stored.parentId !== null)
    return { problem: "comment-not-thread" };
  if (stored.deletedAt !== null) return { problem: "comment-deleted" };
  if (resolved === (stored.resolvedAt !== null))
    return { comment: stored, events: [] };
  const next = resolved ? { resolvedById: by.id, resolvedAt: at } : unresolved;
  const comment: Comment = { ...stored, ...next };
  const previous = {
    resolvedById: stored.resolvedById,
    resolvedAt: stored.resolvedAt,
  };
  const data = { object: comment, previous, mentions: [...mentions] };
  const subject = { type: "comment" as const, id: stored.id };
  const type = "comment.resolution_changed";
  return {
    comment,
    events: [newEvent(type, by, subject, data, projectId, stored.taskId)],
  };
}
