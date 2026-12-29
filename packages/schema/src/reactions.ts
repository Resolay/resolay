import { z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";

export const ReactionEmoji = z
  .enum(["👍", "👀", "✅", "❤️", "🎉", "🚀"])
  .openapi("ReactionEmoji");
export type ReactionEmoji = z.infer<typeof ReactionEmoji>;

export const ReactionSummary = z
  .object({
    emoji: ReactionEmoji,
    count: z.int().positive(),
    actorIds: z.array(ActorId),
    reacted: z.boolean(),
  })
  .openapi("ReactionSummary");
export type ReactionSummary = z.infer<typeof ReactionSummary>;

export const SetReaction = z
  .strictObject({
    emoji: ReactionEmoji,
    active: z.boolean(),
  })
  .openapi("SetReaction");
export type SetReaction = z.infer<typeof SetReaction>;
