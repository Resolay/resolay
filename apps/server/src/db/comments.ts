import {
  Comment,
  CommentId,
  type CommentListQuery,
  type CreateComment,
  type ProjectId,
  type ReactionSummary,
  type SetReaction,
  type TaskRef,
} from "@resolay/schema";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import {
  type CommentChangeRefusal,
  type CommentRefusal,
  type CommentResolutionRefusal,
  type CommentWrite,
  deleteComment,
  editComment,
  lastWrittenAt,
  postComment,
  type StaleComment,
  setCommentResolved,
  shownComment,
} from "../domain/comments.ts";
import type { Refusable } from "../events/log.ts";
import { one, type Queryable, type Transaction } from "./client.ts";
import { holdTask } from "./held-teams.ts";
import { readAnsweredMentions } from "./notifications.ts";
import { reactionsForComments, toggleReaction } from "./reactions.ts";
import { comment, reaction, task } from "./schema.ts";
import { locateTask, resolveMentions, visibleTo } from "./tasks.ts";

type NotFound = { problem: "not-found" };

type CommentRow = typeof comment.$inferSelect;

const isoOrNull = (date: Date | null) => date?.toISOString() ?? null;

export function toComment(row: CommentRow): Comment {
  return Comment.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    editedAt: isoOrNull(row.editedAt),
    deletedAt: isoOrNull(row.deletedAt),
    resolvedAt: isoOrNull(row.resolvedAt),
  });
}

const CommentDraft = z.object({
  id: CommentId,
  at: z.coerce.number().transform((ms) => new Date(ms).toISOString()),
});

async function draftComment(tx: Transaction) {
  const { rows } = await tx.execute(
    sql`SELECT uuidv7() AS id, (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint AS at`,
  );
  return CommentDraft.parse(rows[0]);
}

export async function commentsAfter(
  db: Queryable,
  reader: Reader,
  ref: TaskRef,
  { type, limit }: Pick<CommentListQuery, "type" | "limit">,
  after: string | null,
): Promise<CommentRow[] | null> {
  const located = await locateTask(db, reader, ref);
  if (!located) return null;
  const rows = await db
    .select({ comment })
    .from(task)
    .leftJoin(
      comment,
      and(
        eq(comment.taskId, task.id),
        type === undefined ? undefined : eq(comment.type, type),
        after === null ? undefined : gt(comment.id, CommentId.parse(after)),
      ),
    )
    .where(and(eq(task.id, located.id), visibleTo(reader)))
    .orderBy(asc(comment.id))
    .limit(limit + 1);
  if (rows.length === 0) return null;
  return rows.flatMap((row) => (row.comment ? [row.comment] : []));
}

export function shownRow(
  row: CommentRow,
  reactions: ReactionSummary[] = [],
): Comment {
  return shownComment({ ...toComment(row), reactions });
}

export async function addComment(
  tx: Transaction,
  caller: Reader,
  ref: TaskRef,
  request: CreateComment,
): Promise<Refusable<CommentWrite, CommentRefusal | NotFound>> {
  const by = caller.actor;
  const mentions = [...(await resolveMentions(tx, request.body)).values()];
  const held = await holdTask(tx, caller, ref, mentions);
  if (!held) return { refusal: { problem: "not-found" } };
  const [parent] =
    request.parentId === null
      ? []
      : await tx
          .select({ taskId: comment.taskId })
          .from(comment)
          .where(eq(comment.id, request.parentId));
  const { id, at } = await draftComment(tx);
  const written = postComment(request, held, parent ?? null, by, {
    id,
    at,
    mentions,
  });
  if ("problem" in written) return { refusal: written };
  const { comment: created } = written;
  await tx.insert(comment).values({
    id: created.id,
    taskId: created.taskId,
    authorId: created.authorId,
    authorKind: by.kind,
    type: created.type,
    parentId: created.parentId,
    body: created.body,
    createdAt: new Date(created.createdAt),
  });
  await readAnsweredMentions(tx, [
    { id: created.id, beforeSeq: Number.MAX_SAFE_INTEGER, resolver: null },
  ]);
  return { result: written, events: written.events };
}

async function lockVisibleComment(
  tx: Transaction,
  reader: Reader,
  id: CommentId,
): Promise<{ stored: Comment; projectId: ProjectId } | null> {
  const [found] = await tx
    .select({ taskId: comment.taskId })
    .from(comment)
    .where(eq(comment.id, id));
  const held = found && (await holdTask(tx, reader, found.taskId));
  if (!held) return null;
  const stored = one(
    await tx.select().from(comment).where(eq(comment.id, id)).for("update"),
  );
  return { stored: toComment(stored), projectId: held.projectId };
}

export async function reviseComment(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
  body: string,
  expected: string | null,
): Promise<
  Refusable<CommentWrite, CommentChangeRefusal | StaleComment | NotFound>
> {
  const by = caller.actor;
  const found = await lockVisibleComment(tx, caller, id);
  if (!found) return { refusal: { problem: "not-found" } };
  const { at } = await draftComment(tx);
  const written = editComment(
    found.stored,
    found.projectId,
    by,
    body,
    expected,
    { at, mentions: [...(await resolveMentions(tx, body)).values()] },
  );
  if ("problem" in written) {
    if (written.problem === "precondition-failed") {
      const reactions =
        (await reactionsForComments(tx, [id], by.id)).get(id) ?? [];
      return {
        refusal: {
          ...written,
          comment: { ...written.comment, reactions },
        },
      };
    }
    return { refusal: written };
  }
  if (written.events.length > 0) {
    await tx
      .update(comment)
      .set({ body, editedAt: new Date(lastWrittenAt(written.comment)) })
      .where(eq(comment.id, id));
  }
  const reactions = (await reactionsForComments(tx, [id], by.id)).get(id) ?? [];
  return {
    result: { ...written, comment: { ...written.comment, reactions } },
    events: written.events,
  };
}

export async function retractComment(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
): Promise<Refusable<CommentWrite, { problem: "forbidden" } | NotFound>> {
  const by = caller.actor;
  const found = await lockVisibleComment(tx, caller, id);
  if (!found) return { refusal: { problem: "not-found" } };
  const { at } = await draftComment(tx);
  const written = deleteComment(found.stored, found.projectId, by, {
    at,
    mentions: [...(await resolveMentions(tx, found.stored.body)).values()],
  });
  if ("problem" in written) return { refusal: written };
  if (written.events.length > 0) {
    await tx
      .update(comment)
      .set({ deletedAt: new Date(at), resolvedById: null, resolvedAt: null })
      .where(eq(comment.id, id));
    await tx.delete(reaction).where(eq(reaction.commentId, id));
  }
  return { result: written, events: written.events };
}

export async function changeCommentResolution(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
  resolved: boolean,
): Promise<Refusable<CommentWrite, CommentResolutionRefusal | NotFound>> {
  const found = await lockVisibleComment(tx, caller, id);
  if (!found) return { refusal: { problem: "not-found" } };
  const { stored, projectId } = found;
  const changing =
    stored.type !== "handoff" &&
    stored.parentId === null &&
    stored.deletedAt === null &&
    resolved !== (stored.resolvedAt !== null);
  const at = changing ? (await draftComment(tx)).at : stored.createdAt;
  const mentions = changing
    ? [...(await resolveMentions(tx, stored.body)).values()]
    : [];
  const written = setCommentResolved(
    stored,
    projectId,
    caller.actor,
    resolved,
    { at, mentions },
  );
  if ("problem" in written) return { refusal: written };
  if (written.events.length > 0) {
    const { resolvedById, resolvedAt } = written.comment;
    await tx
      .update(comment)
      .set({
        resolvedById,
        resolvedAt: resolvedAt ? new Date(resolvedAt) : null,
      })
      .where(eq(comment.id, id));
    if (resolvedById)
      await readAnsweredMentions(tx, [
        { id, beforeSeq: Number.MAX_SAFE_INTEGER, resolver: resolvedById },
      ]);
  }
  return { result: written, events: written.events };
}

export async function setCommentReaction(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
  request: SetReaction,
): Promise<Refusable<Comment, { problem: "comment-deleted" } | NotFound>> {
  const [found] = await tx
    .select({ taskId: comment.taskId })
    .from(comment)
    .where(eq(comment.id, id));
  if (!found || !(await holdTask(tx, caller, found.taskId)))
    return { refusal: { problem: "not-found" } };
  const [stored] = await tx
    .select()
    .from(comment)
    .where(eq(comment.id, id))
    .for("share");
  if (!stored) return { refusal: { problem: "not-found" } };
  if (stored.deletedAt !== null)
    return { refusal: { problem: "comment-deleted" } };
  await toggleReaction(tx, { commentId: id }, caller.actor.id, request);
  const reactions =
    (await reactionsForComments(tx, [id], caller.actor.id)).get(id) ?? [];
  return { result: shownRow(stored, reactions), events: [] };
}
