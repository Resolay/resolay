import type { ActorId, ActorSummary, ListedTask } from "@resolay/schema";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  actorLookupQuery,
  everyActorQuery,
  labelsQuery,
  projectsQuery,
} from "./api.ts";
import type { TaskGroup, TaskRowData } from "./task-list.ts";
import { useActorLookup } from "./ui/actor-name.tsx";

export const shownName = (
  actor: Pick<ActorSummary, "displayName" | "deactivatedAt">,
) =>
  actor.deactivatedAt ? `${actor.displayName} (suspended)` : actor.displayName;

export function useTaskLabels(groups: TaskGroup<TaskRowData>[], show: boolean) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const rows = groups.flatMap(({ rows }) => rows);
  const ids = new Set(rows.map(({ task }) => task.projectId));
  const teams = projects.filter(({ id }) => show && ids.has(id));
  const queries = teams.map(({ key }) => labelsQuery(key));
  const lists = useQueries({ queries });
  return ({ projectId, labelIds }: ListedTask) => {
    const labels = lists[teams.findIndex(({ id }) => id === projectId)]?.data;
    return labels?.filter(({ id }) => labelIds.includes(id)) ?? [];
  };
}

function namesOf(actors: readonly ActorSummary[]) {
  const names = new Map(actors.map((actor) => [actor.id, shownName(actor)]));
  return (id: ActorId, missing = "A former member") => names.get(id) ?? missing;
}

export function useActorNames(): (id: ActorId, missing?: string) => string {
  const lookup = useActorLookup();
  return (id, missing) => lookup(id, missing).name;
}

export const useLoadedActorNames = () =>
  namesOf(useQuery(everyActorQuery).data ?? []);

export function usePersonNames(): (handle: string) => string | undefined {
  const { data: actors } = useQuery(actorLookupQuery);
  const names = useMemo(
    () =>
      new Map<string, string>(
        actors?.map((actor) => [actor.handle, shownName(actor)]),
      ),
    [actors],
  );
  return (handle) => names.get(handle.toLowerCase());
}
