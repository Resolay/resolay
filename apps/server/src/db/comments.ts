import {
  Comment,
  CommentId,
  type CommentListQuery,
  type CreateComment,
  type ProjectId,
  type TaskRef,
} from "@resolay/schema";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Reader } from "../auth/scopes.ts";
import {
  type CommentChangeRefusal,
  type CommentRefusal,
  type CommentWrite,
  deleteComment,
  editComment,
  postComment,
  shownComment,
} from "../domain/comments.ts";
import type { Refusable } from "../events/log.ts";
import type { Queryable, Transaction } from "./client.ts";
import { holdCallerRole } from "./locks.ts";
import { comment, task } from "./schema.ts";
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
  return db
    .select()
    .from(comment)
    .where(
      and(
        eq(comment.taskId, located.id),
        type === undefined ? undefined : eq(comment.type, type),
        after === null ? undefined : gt(comment.id, CommentId.parse(after)),
      ),
    )
    .orderBy(asc(comment.id))
    .limit(limit + 1);
}

export function shownRow(row: CommentRow): Comment {
  return shownComment(toComment(row));
}

export async function addComment(
  tx: Transaction,
  caller: Reader,
  ref: TaskRef,
  request: CreateComment,
): Promise<Refusable<CommentWrite, CommentRefusal | NotFound>> {
  const by = caller.actor;
  await holdCallerRole(tx, caller);
  const located = await locateTask(tx, caller, ref, "share");
  if (!located) return { refusal: { problem: "not-found" } };
  const [parent] =
    request.parentId === null
      ? []
      : await tx
          .select({ taskId: comment.taskId })
          .from(comment)
          .where(eq(comment.id, request.parentId));
  const { id, at } = await draftComment(tx);
  const written = postComment(request, located, parent ?? null, by, {
    id,
    at,
    mentions: await resolveMentions(tx, request.body),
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
  return { result: written, events: written.events };
}

async function lockVisibleComment(
  tx: Transaction,
  reader: Reader,
  id: CommentId,
): Promise<{ stored: Comment; projectId: ProjectId } | null> {
  await holdCallerRole(tx, reader);
  const [row] = await tx
    .select({ comment, projectId: task.projectId })
    .from(comment)
    .innerJoin(task, eq(task.id, comment.taskId))
    .where(and(eq(comment.id, id), visibleTo(reader)))
    .for("update", { of: comment });
  return row
    ? { stored: toComment(row.comment), projectId: row.projectId }
    : null;
}

export async function reviseComment(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
  body: string,
): Promise<Refusable<CommentWrite, CommentChangeRefusal | NotFound>> {
  const by = caller.actor;
  const found = await lockVisibleComment(tx, caller, id);
  if (!found) return { refusal: { problem: "not-found" } };
  const { at } = await draftComment(tx);
  const written = editComment(found.stored, found.projectId, by, body, {
    at,
    mentions: await resolveMentions(tx, body),
  });
  if ("problem" in written) return { refusal: written };
  if (written.events.length > 0) {
    await tx
      .update(comment)
      .set({ body, editedAt: new Date(at) })
      .where(eq(comment.id, id));
  }
  return { result: written, events: written.events };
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
    mentions: await resolveMentions(tx, found.stored.body),
  });
  if ("problem" in written) return { refusal: written };
  if (written.events.length > 0) {
    await tx
      .update(comment)
      .set({ deletedAt: new Date(at) })
      .where(eq(comment.id, id));
  }
  return { result: written, events: written.events };
}
