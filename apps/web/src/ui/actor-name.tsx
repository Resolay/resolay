import type { ActorId } from "@resolay/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, Fragment, useEffect, useMemo } from "react";
import { everyActorQuery } from "../api.ts";
import { shownName } from "../names.ts";

const checked = new WeakMap<object, Map<ActorId, Promise<unknown> | null>>();
export function useActorLookup() {
  const {
    data: actors,
    isFetching,
    refetch,
  } = useQuery({
    ...everyActorQuery,
    throwOnError: (_, query) => query.state.data === undefined,
  });
  const byId = useMemo(() => new Map(actors?.map((a) => [a.id, a])), [actors]);
  const query = useQueryClient().getQueryCache().find(everyActorQuery);
  const missing = new Set<ActorId>();
  useEffect(() => {
    if (!actors || !query || !missing.size) return;
    const seen = checked.get(query) ?? new Map();
    const ids = [...missing].filter((id) => !seen.has(id));
    if (!ids.length) return;
    void refetch({ cancelRefetch: false });
    for (const id of ids) seen.set(id, query.promise ?? null);
    checked.set(query, seen);
  });
  return (id: ActorId | null, fallback = "A former member") => {
    const actor = id ? byId.get(id) : undefined;
    if (actor) return { actor, name: shownName(actor) };
    const read = id && query ? checked.get(query)?.get(id) : undefined;
    const pending = isFetching && query?.promise;
    if (id && read === undefined) missing.add(id);
    return {
      actor: undefined,
      name: id && (read === undefined || read === pending) ? "…" : fallback,
    };
  };
}

export const RowActorLookup = createContext<ReturnType<typeof useActorLookup>>(
  () => ({ actor: undefined, name: "…" }),
);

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

export function ActorName({
  id,
  nameIsIsolated = false,
}: {
  id: ActorId;
  nameIsIsolated?: boolean;
}) {
  const { name, agentOf } = named(useActorLookup(), id);
  return (
    <>
      {nameIsIsolated ? name : <bdi>{name}</bdi>}
      {agentOf === null ? null : (
        <span className="text-ink-muted">
          {" "}
          · agent of <bdi>{agentOf}</bdi>
        </span>
      )}
    </>
  );
}

export function ClippedName({ label }: { label: string }) {
  const parts = label.matchAll(/(.+?)( \(suspended\)|$)/g);
  return (
    <span
      className="inline-flex min-w-0 max-w-full whitespace-pre align-bottom"
      title={label}
    >
      {[...parts].map(({ index, 1: name, 2: word }) => (
        <Fragment key={index}>
          <bdi className="overflow-hidden text-ellipsis">{name}</bdi>
          <span className="shrink-0">{word}</span>
        </Fragment>
      ))}
    </span>
  );
}
