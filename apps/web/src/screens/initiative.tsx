import { InitiativeId, type Outcome } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { meQuery, outcomeQuery } from "../api.ts";
import { shortDay } from "../due.ts";
import { initiativeQuery } from "../initiatives.ts";
import { outcomeNotFound } from "../outcome-cache.ts";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Property } from "../ui/detail-properties.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown } from "../ui/markdown.tsx";
import { useToday } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";

export function InitiativeScreen() {
  const { id } = useParams({ from: "/app/initiative/$id" });
  const parsed = InitiativeId.safeParse(id);
  return parsed.success ? (
    <LoadedInitiative key={parsed.data} id={parsed.data} />
  ) : (
    <NotFound />
  );
}

function LoadedInitiative({ id }: { id: InitiativeId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const { data, error, refetch } = useQuery(initiativeQuery(me.id, id));
  const { data: home } = useQuery({
    ...outcomeQuery(me.id, data?.homeOutcomeId as Outcome["id"]),
    enabled: Boolean(data),
  });
  if (outcomeNotFound(error)) return <NotFound />;
  const again = () => void refetch();
  if (error && (isProblem(error) || !data))
    return <LoadError error={error} onRetry={again} />;
  if (data === undefined) return <LoadingRows />;
  if (data === null)
    return (
      <EmptyState
        title="Planning temporarily unavailable"
        heading
        action={<Button onClick={again}>Try again</Button>}
      />
    );
  return (
    <div className="mx-auto grid max-w-4xl gap-6 px-6 py-8">
      <h1 tabIndex={-1} className="wrap-anywhere text-2xl font-semibold">
        {data.name}
      </h1>
      {data.ownerNeedsReassignment && (
        <FormAlert>
          This initiative needs a new owner. The current one is no longer active
          in the teams of its project that you can see.
        </FormAlert>
      )}
      <section aria-label="Properties" className="grid gap-2">
        <Property label="Owner">
          <ActorLink id={data.ownerId} />
        </Property>
        <Property label="Target date">
          {shortDay(data.targetOn, today)}
        </Property>
        <Property label="Project">
          <Link
            to="/project/$id"
            params={{ id: data.homeOutcomeId }}
            className="wrap-anywhere underline"
          >
            {home?.name ?? "Open project"}
          </Link>
        </Property>
      </section>
      <section aria-labelledby="initiative-goal" className="min-w-0">
        <h2 id="initiative-goal" className="font-semibold">
          Goal
        </h2>
        <Markdown source={data.goal} />
      </section>
    </div>
  );
}
