import type { ActorId, ListedTask } from "@resolay/schema";
import { useQueries, useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { actorsQuery, labelsQuery, projectsQuery } from "./api.ts";
import type { TaskGroup, TaskRowData } from "./task-list.ts";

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

export function useActorNames(): (id: ActorId, missing?: string) => string {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const names = new Map(actors.map((actor) => [actor.id, actor.displayName]));
  return (id, missing = "A former member") => names.get(id) ?? missing;
}

export function usePersonNames(): (handle: string) => string | undefined {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const names = useMemo(
    () =>
      new Map<string, string>(
        actors.map((actor) => [actor.handle, actor.displayName]),
      ),
    [actors],
  );
  return (handle) => names.get(handle.toLowerCase());
}
