import type { ActorId, ActorSummary, TeamVisibility } from "@resolay/schema";

export type EligibleActor = Pick<
  ActorSummary,
  "id" | "kind" | "handle" | "displayName" | "deactivatedAt"
>;

export function eligibleActors<A extends EligibleActor>(
  visibility: TeamVisibility,
  members: readonly A[],
  actors: readonly A[],
  meId?: ActorId,
  excludeIds: readonly (ActorId | null)[] = [],
): { members: A[]; others: A[] } {
  const excluded = new Set(excludeIds);
  const active = members.filter((a) => a.deactivatedAt === null);
  const memberIds = new Set(active.map((a) => a.id));
  const order = (list: A[]) =>
    [...new Map(list.map((a) => [a.id, a])).values()].sort((a, b) =>
      a.id === meId
        ? -1
        : b.id === meId
          ? 1
          : a.displayName.localeCompare(b.displayName) ||
            a.handle.localeCompare(b.handle),
    );
  const others =
    visibility === "public"
      ? actors.filter(
          (a) =>
            a.deactivatedAt === null &&
            a.kind === "human" &&
            !memberIds.has(a.id) &&
            !excluded.has(a.id),
        )
      : [];
  return {
    members: order(active.filter((a) => !excluded.has(a.id))),
    others: order(others),
  };
}
