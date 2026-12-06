import type { ActorId } from "@resolay/schema";
import { useSuspenseQuery } from "@tanstack/react-query";
import { actorsQuery } from "../api.ts";

export function ActorName({ id }: { id: ActorId }) {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  const actor = actors.find((each) => each.id === id);
  if (actor === undefined) return <>A former member</>;
  const owner =
    actor.ownerId === null
      ? undefined
      : actors.find((each) => each.id === actor.ownerId);
  return (
    <>
      {actor.displayName}
      {actor.kind === "agent" ? (
        <span className="text-ink-muted">
          {" "}
          · agent of {owner?.displayName ?? "a former member"}
        </span>
      ) : null}
    </>
  );
}
