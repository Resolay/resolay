import type {
  ActorId,
  ActorSummary,
  Project,
  ProjectMember,
  TeamVisibility,
} from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { actorsQuery, meQuery } from "./api.ts";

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
) {
  const excluded = new Set(excludeIds);
  const memberIds = new Set(
    members.filter((a) => !a.deactivatedAt).map((a) => a.id),
  );
  const byName = (a: A, b: A) =>
    a.id === meId
      ? -1
      : b.id === meId
        ? 1
        : a.displayName.localeCompare(b.displayName) ||
          a.handle.localeCompare(b.handle);
  const unique = (list: A[]) =>
    [...new Map(list.map((a) => [a.id, a])).values()].sort(byName);
  const keep = (a: A) => !a.deactivatedAt && !excluded.has(a.id);
  const other = (a: A) => keep(a) && a.kind === "human" && !memberIds.has(a.id);
  return {
    members: unique(members.filter(keep)),
    others: visibility === "public" ? unique(actors.filter(other)) : [],
  };
}

export function useTeamActors(
  project: Project | null,
  members: readonly ProjectMember[],
  excludeIds?: readonly (ActorId | null)[],
) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: actors = [] } = useQuery(actorsQuery);
  const team = members.map((m) => m.actor);
  return eligibleActors(
    project?.visibility ?? "private",
    team,
    actors,
    me.id,
    excludeIds,
  );
}
