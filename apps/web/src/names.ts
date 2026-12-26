import type { ActorId, ListedTask } from "@resolay/schema";
import { useQueries, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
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

export function useActorLookup() {
  const { data: actors, isFetching, refetch } = useSuspenseQuery(actorsQuery);
  const [checked, setChecked] = useState(new Set<ActorId>());
  const missing = new Set<ActorId>();
  useEffect(() => {
    if (isFetching || !missing.size) return;
    void refetch({ cancelRefetch: false }).then(() =>
      setChecked((before) => before.union(missing)),
    );
  });
  return (id: ActorId | null, fallback = "A former member") => {
    const actor = actors.find((each) => each.id === id);
    if (actor) return { actor, name: actor.displayName };
    if (!id || checked.has(id)) return { name: fallback };
    missing.add(id);
    return { name: "…" };
  };
}

export function useActorNames(): (id: ActorId, missing?: string) => string {
  const lookup = useActorLookup();
  return (id, missing) => lookup(id, missing).name;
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
