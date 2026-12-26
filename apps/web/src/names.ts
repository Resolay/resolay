import type { ActorId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { actorsQuery } from "./api.ts";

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
