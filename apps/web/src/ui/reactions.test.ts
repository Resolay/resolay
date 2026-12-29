import type { ActorId, ReactionSummary } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { toggleReaction } from "./reactions.tsx";

const alice = "01900000-0000-7000-8000-000000000001" as ActorId;
const bob = "01900000-0000-7000-8000-000000000002" as ActorId;

describe("toggleReaction", () => {
  test("adds, updates, removes, and keeps canonical emoji order", () => {
    const first = toggleReaction([], { emoji: "🚀", active: true }, alice);
    expect(first).toEqual([
      { emoji: "🚀", count: 1, actorIds: [alice], reacted: true },
    ]);

    const ordered = toggleReaction(first, { emoji: "👍", active: true }, alice);
    expect(ordered.map((r) => r.emoji)).toEqual(["👍", "🚀"]);

    const withOther: ReactionSummary[] = [
      { emoji: "👍", count: 1, actorIds: [bob], reacted: false },
    ];
    const joined = toggleReaction(
      withOther,
      { emoji: "👍", active: true },
      alice,
    );
    expect(joined).toEqual([
      { emoji: "👍", count: 2, actorIds: [bob, alice], reacted: true },
    ]);

    const left = toggleReaction(joined, { emoji: "👍", active: false }, alice);
    expect(left).toEqual([
      { emoji: "👍", count: 1, actorIds: [bob], reacted: false },
    ]);

    const empty = toggleReaction(first, { emoji: "🚀", active: false }, alice);
    expect(empty).toEqual([]);
  });
});
