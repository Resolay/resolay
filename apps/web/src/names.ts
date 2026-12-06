import type { ActorId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { actorsQuery } from "./api.ts";

export function useActorNames(): (id: ActorId) => string {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const names = new Map(actors.map((actor) => [actor.id, actor.displayName]));
  return (id) => names.get(id) ?? "A former member";
}
