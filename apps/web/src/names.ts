import {
  type ActorId,
  getOutcomeRoute,
  type OutcomeId,
  type TaskChanges,
} from "@resolay/schema";
import { useQueries, useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { actorsQuery, api } from "./api.ts";

export function useActorNames(): (id: ActorId) => string {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const names = new Map(actors.map((actor) => [actor.id, actor.displayName]));
  return (id) => names.get(id) ?? "A former member";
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

export function useOutcomeNames(changes: Iterable<TaskChanges>) {
  const ids = new Set<OutcomeId>();
  for (const { outcomeId } of changes) {
    if (outcomeId?.from) ids.add(outcomeId.from);
    if (outcomeId?.to) ids.add(outcomeId.to);
  }
  const outcomes = useQueries({
    queries: [...ids].map((id) => ({
      queryKey: ["outcomes", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.request(getOutcomeRoute, { params: { id }, signal }),
      retry: false,
    })),
  });
  return new Map(
    outcomes.flatMap(({ isSuccess, data }) =>
      isSuccess ? [[data.id, data.name] as const] : [],
    ),
  );
}
