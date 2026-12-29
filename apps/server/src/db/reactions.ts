import {
  type ActorId,
  type Comment,
  type CommentId,
  type OutcomeId,
  OutcomeUpdate,
  type OutcomeUpdateId,
  ReactionEmoji,
  type ReactionSummary,
  type SetReaction,
} from "@resolay/schema";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import type { Queryable, Transaction } from "./client.ts";
import { shownRow } from "./comments.ts";
import { holdTask } from "./held-teams.ts";
import { lockOutcomeWrite } from "./outcomes.ts";
import { comment, outcomeUpdate, reaction } from "./schema.ts";

const emojiOrder = new Map(ReactionEmoji.options.map((e, i) => [e, i]));

async function loadReactions<Id extends CommentId | OutcomeUpdateId>(
  db: Queryable,
  column: typeof reaction.commentId | typeof reaction.outcomeUpdateId,
  ids: readonly Id[],
  viewerId?: ActorId,
): Promise<Map<Id, ReactionSummary[]>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      targetId: column,
      emoji: reaction.emoji,
      actorId: reaction.actorId,
    })
    .from(reaction)
    .where(inArray(column, [...ids]))
    .orderBy(asc(reaction.createdAt), asc(reaction.id));
  const grouped = new Map<
    Id,
    Map<ReactionEmoji, { actorIds: ActorId[]; reacted: boolean }>
  >();
  for (const { targetId, emoji, actorId } of rows) {
    if (!targetId) continue;
    let byEmoji = grouped.get(targetId as Id);
    if (!byEmoji) {
      byEmoji = new Map();
      grouped.set(targetId as Id, byEmoji);
    }
    let entry = byEmoji.get(emoji);
    if (!entry) {
      entry = { actorIds: [], reacted: false };
      byEmoji.set(emoji, entry);
    }
    entry.actorIds.push(actorId);
    if (actorId === viewerId) entry.reacted = true;
  }
  return new Map(
    [...grouped].map(([id, byEmoji]) => [
      id,
      [...byEmoji]
        .sort(([a], [b]) => (emojiOrder.get(a) ?? 0) - (emojiOrder.get(b) ?? 0))
        .map(([emoji, { actorIds, reacted }]) => ({
          emoji,
          count: actorIds.length,
          actorIds,
          reacted,
        })),
    ]),
  );
}

export const reactionsForComments = (
  db: Queryable,
  ids: readonly CommentId[],
  viewerId?: ActorId,
) => loadReactions(db, reaction.commentId, ids, viewerId);

export const reactionsForOutcomeUpdates = (
  db: Queryable,
  ids: readonly OutcomeUpdateId[],
  viewerId?: ActorId,
) => loadReactions(db, reaction.outcomeUpdateId, ids, viewerId);

async function applyToggle(
  tx: Transaction,
  column: typeof reaction.commentId | typeof reaction.outcomeUpdateId,
  target: { commentId: CommentId } | { outcomeUpdateId: OutcomeUpdateId },
  targetId: CommentId | OutcomeUpdateId,
  actorId: ActorId,
  { emoji, active }: SetReaction,
) {
  if (active) {
    await tx
      .insert(reaction)
      .values({ ...target, actorId, emoji })
      .onConflictDoNothing();
  } else {
    await tx
      .delete(reaction)
      .where(
        and(
          eq(column, targetId),
          eq(reaction.actorId, actorId),
          eq(reaction.emoji, emoji),
        ),
      );
  }
}

export async function setCommentReaction(
  tx: Transaction,
  caller: Reader,
  id: CommentId,
  request: SetReaction,
): Promise<Refusable<Comment, { problem: "not-found" | "comment-deleted" }>> {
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
  await applyToggle(
    tx,
    reaction.commentId,
    { commentId: id },
    id,
    caller.actor.id,
    request,
  );
  const reactions =
    (await reactionsForComments(tx, [id], caller.actor.id)).get(id) ?? [];
  return { result: shownRow(stored, reactions), events: [] };
}

export async function setOutcomeUpdateReaction(
  tx: Transaction,
  authenticated: Caller,
  { id, updateId }: { id: OutcomeId; updateId: OutcomeUpdateId },
  request: SetReaction,
): Promise<
  Refusable<OutcomeUpdate, { problem: "not-found" | "outcome-archived" }>
> {
  const access = await lockOutcomeWrite(tx, authenticated, { id });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  const [row] = await tx
    .select()
    .from(outcomeUpdate)
    .where(
      and(
        eq(outcomeUpdate.outcomeId, id),
        eq(outcomeUpdate.id, updateId),
        isNull(outcomeUpdate.deletedAt),
      ),
    )
    .for("share");
  if (!row) return { refusal: { problem: "not-found" } };
  const actorId = access.caller.actor.id;
  await applyToggle(
    tx,
    reaction.outcomeUpdateId,
    { outcomeUpdateId: updateId },
    updateId,
    actorId,
    request,
  );
  const reactions =
    (await reactionsForOutcomeUpdates(tx, [updateId], actorId)).get(updateId) ??
    [];
  return {
    result: OutcomeUpdate.parse({
      ...row,
      createdAt: row.createdAt.toISOString(),
      editedAt: row.editedAt?.toISOString() ?? null,
      reactions,
    }),
    events: [],
  };
}
