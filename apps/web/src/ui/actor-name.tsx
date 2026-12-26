import type { ActorId, ActorSummary } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { everyActorQuery } from "../api.ts";
import { shownName } from "../names.ts";

type Named = { name: string; agentOf: string | null };

function named(actors: readonly ActorSummary[], id: ActorId): Named {
  const actor = actors.find((each) => each.id === id);
  if (actor === undefined) return { name: "A former member", agentOf: null };
  if (actor.kind !== "agent") return { name: shownName(actor), agentOf: null };
  const owner = actors.find((each) => each.id === actor.ownerId);
  return {
    name: shownName(actor),
    agentOf: owner ? shownName(owner) : "a former member",
  };
}

export function useActorText(): (id: ActorId) => string {
  const { data: actors } = useSuspenseQuery(everyActorQuery);
  return (id) => {
    const { name, agentOf } = named(actors, id);
    return agentOf === null ? name : `${name} · agent of ${agentOf}`;
  };
}

export function ActorName({ id }: { id: ActorId }) {
  const { data: actors } = useSuspenseQuery(everyActorQuery);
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
