import type { ActorId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { actorsQuery } from "../api.ts";

type Named = { name: string; agentOf: string | null };

type Listed = {
  id: ActorId;
  kind: "agent" | "human";
  displayName: string;
  ownerId: ActorId | null;
};

function named(actors: readonly Listed[], id: ActorId): Named {
  const actor = actors.find((each) => each.id === id);
  if (actor === undefined) return { name: "A former member", agentOf: null };
  if (actor.kind !== "agent") return { name: actor.displayName, agentOf: null };
  const owner = actors.find((each) => each.id === actor.ownerId);
  return {
    name: actor.displayName,
    agentOf: owner?.displayName ?? "a former member",
  };
}

export function useActorText(): (id: ActorId) => string {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  return (id) => {
    const { name, agentOf } = named(actors, id);
    return agentOf === null ? name : `${name} · agent of ${agentOf}`;
  };
}

export function ActorName({ id }: { id: ActorId }) {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const { name, agentOf } = named(actors, id);
  return (
    <>
      {name}
      {agentOf === null ? null : (
        <span className="text-ink-muted"> · agent of {agentOf}</span>
      )}
    </>
  );
}
