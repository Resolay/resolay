import type {
  ActorId,
  ActorSummary,
  Project,
  ProjectMember,
  Task,
  TeamVisibility,
} from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { actorsQuery, meQuery } from "./api.ts";

export type EligibleActor = Pick<
  ActorSummary,
  "id" | "kind" | "handle" | "displayName" | "deactivatedAt"
>;

export function duplicateNames(
  actors: readonly Pick<EligibleActor, "displayName">[],
): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { displayName } of actors) {
    if (seen.has(displayName)) duplicates.add(displayName);
    else seen.add(displayName);
  }
  return duplicates;
}

export function eligibleActors<A extends EligibleActor>(
  visibility: TeamVisibility,
  members: readonly A[],
  actors: readonly A[],
  meId?: ActorId,
) {
  const names = new Map(
    actors.map(({ id, displayName, handle }) => [id, { displayName, handle }]),
  );
  const activeMembers = members
    .filter((a) => !a.deactivatedAt)
    .map((actor) => ({ ...actor, ...names.get(actor.id) }));
  const memberIds = new Set(activeMembers.map((a) => a.id));
  const byName = (a: A, b: A) =>
    a.id === meId
      ? -1
      : b.id === meId
        ? 1
        : a.displayName.localeCompare(b.displayName) ||
          a.handle.localeCompare(b.handle);
  const unique = (list: A[]) =>
    [...new Map(list.map((a) => [a.id, a])).values()].sort(byName);
  const other = (a: A) =>
    !a.deactivatedAt && a.kind === "human" && !memberIds.has(a.id);
  return {
    members: unique(activeMembers),
    others: visibility === "public" ? unique(actors.filter(other)) : [],
  };
}

export const mayOwn = (team?: Project) =>
  team?.visibility === "public" || Boolean(team?.myRole);

export const becomesOwner = (
  task: Pick<Task, "assigneeId" | "delegateId">,
  team: Project | undefined,
  me: ActorId,
  to: string,
) => !task.assigneeId && to !== me && to !== task.delegateId && mayOwn(team);

export function useTeamActors(
  project: Project | null,
  members: readonly ProjectMember[],
) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: actors = [] } = useQuery(actorsQuery);
  const team = members.map(({ actor }) => actor);
  return eligibleActors(project?.visibility ?? "private", team, actors, me.id);
}

export function delegateCandidates(
  groups: ReturnType<typeof useTeamActors>,
  ...excluded: (ActorId | null)[]
) {
  const canDelegate = ({ id }: EligibleActor) => !excluded.includes(id);
  return {
    members: groups.members.filter(canDelegate),
    others: groups.others.filter(canDelegate),
  };
}
