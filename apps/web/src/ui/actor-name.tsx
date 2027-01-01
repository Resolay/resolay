import type { ActorId } from "@resolay/schema";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type ComponentProps,
  createContext,
  Fragment,
  useEffect,
  useMemo,
} from "react";
import { everyActorQuery } from "../api.ts";
import { shownName } from "../names.ts";

const checked = new WeakMap<object, Map<ActorId, Promise<unknown> | null>>();
export function useActorLookup() {
  const {
    data: actors,
    isError,
    isFetching,
    refetch,
  } = useQuery(everyActorQuery);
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
      name:
        id && (isError || read === undefined || read === pending)
          ? "…"
          : fallback,
    };
  };
}

export const RowActorLookup = createContext<ReturnType<typeof useActorLookup>>(
  () => ({ actor: undefined, name: "…" }),
);

export function ActorName({
  id,
  nameIsIsolated = false,
}: {
  id: ActorId;
  nameIsIsolated?: boolean;
}) {
  const { name } = useActorLookup()(id);
  return nameIsIsolated ? name : <bdi>{name}</bdi>;
}

export function ActorLink({
  truncated = false,
  ...props
}: ComponentProps<typeof ActorName> & { truncated?: boolean }) {
  const { actor, name } = useActorLookup()(props.id);
  if (actor?.kind !== "agent") return <ActorName {...props} />;
  return (
    <Link
      to="/agents"
      search={{ agent: actor.id }}
      title={`${name} @${actor.handle}`}
      className={`underline ${truncated ? "block truncate focus-visible:-outline-offset-2" : "wrap-anywhere"}`}
    >
      <ActorName {...props} />
    </Link>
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
