import type { ActorId } from "@resolay/schema";
import { useActorLookup } from "../names.ts";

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
