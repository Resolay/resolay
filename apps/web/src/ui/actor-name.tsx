import type { ActorId } from "@resolay/schema";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { actorsQuery } from "../api.ts";

const checked = new WeakMap<object, Map<ActorId, Promise<unknown> | null>>();
export function useActorLookup() {
  const { data: actors, isFetching, refetch } = useSuspenseQuery(actorsQuery);
  const query = useQueryClient().getQueryCache().find(actorsQuery);
  const missing = new Set<ActorId>();
  useEffect(() => {
    if (!query || !missing.size) return;
    const seen = checked.get(query) ?? new Map();
    const ids = [...missing].filter((id) => !seen.has(id));
    if (!ids.length) return;
    void refetch({ cancelRefetch: false });
    for (const id of ids) seen.set(id, query.promise ?? null);
    checked.set(query, seen);
  });
  return (id: ActorId | null, fallback = "A former member") => {
    const actor = actors.find((each) => each.id === id);
    if (actor) return { actor, name: actor.displayName };
    const read = id && query ? checked.get(query)?.get(id) : undefined;
    const pending = isFetching && query?.promise;
    if (id && read === undefined) missing.add(id);
    return {
      name: id && (read === undefined || read === pending) ? "…" : fallback,
    };
  };
}

type Named = { name: string; agentOf: string | null };

function named(lookup: ReturnType<typeof useActorLookup>, id: ActorId): Named {
  const { actor, name } = lookup(id);
  if (actor?.kind !== "agent") return { name, agentOf: null };
  return { name, agentOf: lookup(actor.ownerId, "a former member").name };
}

export function useActorText(): (id: ActorId) => string {
  const lookup = useActorLookup();
  return (id) => {
    const { name, agentOf } = named(lookup, id);
    return agentOf === null ? name : `${name} · agent of ${agentOf}`;
  };
}

export function ActorName({ id }: { id: ActorId }) {
  const { name, agentOf } = named(useActorLookup(), id);
  return (
    <>
      {name}
      {agentOf === null ? null : (
        <span className="text-ink-muted"> · agent of {agentOf}</span>
      )}
    </>
  );
}
