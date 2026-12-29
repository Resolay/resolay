import {
  type ActorId,
  type CommentId,
  type OutcomeUpdateId,
  ReactionEmoji,
  type ReactionSummary,
  type SetReaction,
} from "@resolay/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "./client.ts";
import { reaction } from "./schema.ts";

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
    .where(sql`${column} = any(${sql.param([...ids])}::uuid[])`)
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

export async function toggleReaction(
  tx: Transaction,
  target: { commentId: CommentId } | { outcomeUpdateId: OutcomeUpdateId },
  actorId: ActorId,
  { emoji, active }: SetReaction,
): Promise<void> {
  if (active) {
    await tx
      .insert(reaction)
      .values({ ...target, actorId, emoji })
      .onConflictDoNothing();
    return;
  }
  const match =
    "commentId" in target
      ? eq(reaction.commentId, target.commentId)
      : eq(reaction.outcomeUpdateId, target.outcomeUpdateId);
  await tx
    .delete(reaction)
    .where(
      and(match, eq(reaction.actorId, actorId), eq(reaction.emoji, emoji)),
    );
}
