import {
  listMilestoneTasksRoute,
  type MilestoneId,
  type Outcome,
  type OutcomeId,
  visibleWorkNotice,
} from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  api,
  meQuery,
  networkFailures,
  outcomeQuery,
  outcomesQuery,
} from "../api.ts";
import { shortDay } from "../due.ts";
import {
  homeOf,
  type PlanKind,
  type Planned,
  planKinds,
  plansQuery,
} from "../initiatives.ts";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogTrigger } from "../ui/dialog.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { useToday } from "../ui/when.tsx";
import { Commitments } from "./commitments.tsx";
import { PlanDialog } from "./initiative-create.tsx";

export function Planning(props: { outcome: Outcome; editable: boolean }) {
  return (
    <>
      <Plans kind="initiative" {...props} />
      <Plans kind="milestone" {...props} />
      <Commitments {...props} />
    </>
  );
}

const byTargetDate = (a: Planned, b: Planned) =>
  a.targetOn.localeCompare(b.targetOn) || a.name.localeCompare(b.name);

function Done({ id }: { id: MilestoneId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data } = useQuery({
    queryKey: ["milestones", me.id, "done", id],
    staleTime: 0,
    refetchOnWindowFocus: "always",
    queryFn: ({ signal }) =>
      api.request(listMilestoneTasksRoute, {
        params: { id },
        query: { limit: 1 },
        signal,
      }),
  });
  if (!data) return null;
  const { completed, remaining, needsReview } = data.counts;
  return (
    <span className="tabular-nums">
      {completed} of {completed + remaining + needsReview} tasks done
    </span>
  );
}

function Home({
  id,
  active,
}: {
  id: OutcomeId;
  active: Outcome[] | undefined;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const listed = active?.find((project) => project.id === id);
  const { data } = useQuery({
    ...outcomeQuery(me.id, id),
    enabled: Boolean(active && !listed),
  });
  return (
    <span className="wrap-anywhere">
      <span className="text-ink-muted">Starts in</span>{" "}
      <Link to="/project/$id" params={{ id }} className="underline">
        <bdi>{(listed ?? data)?.name ?? "another project"}</bdi>
      </Link>
    </span>
  );
}

type Rows = { kind: PlanKind; outcome: Outcome; plans: Planned[] | undefined };

function PlanRows({ kind, outcome, plans }: Rows) {
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const names = useQuery({
    ...outcomesQuery(me.id),
    enabled: plans?.some((plan) => homeOf(plan) !== outcome.id) ?? false,
  });
  if (!plans) return <LoadingRows />;
  if (!plans.length)
    return (
      <p className="mt-2 text-ink-muted">
        No {kind}s yet. {planKinds[kind].about}
      </p>
    );
  const shown = kind === "milestone" ? plans.toSorted(byTargetDate) : plans;
  return (
    <>
      <ul className="mt-2 grid gap-2">
        {shown.map((plan) => (
          <li
            key={plan.id}
            className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-line p-3"
          >
            <Link
              to={`/${kind}/$id`}
              params={{ id: plan.id }}
              className="min-w-0 flex-1 basis-60 wrap-anywhere font-medium underline"
            >
              {plan.name}
            </Link>
            {homeOf(plan) !== outcome.id && (
              <Home id={homeOf(plan)} active={names.data} />
            )}
            {"ownerId" in plan && (
              <span className="wrap-anywhere">
                <span className="text-ink-muted">Owner</span>{" "}
                <ActorLink id={plan.ownerId} />
              </span>
            )}
            <span>
              <span className="text-ink-muted">Target date</span>{" "}
              {shortDay(plan.targetOn, today)}
            </span>
            {!("ownerId" in plan) && <Done id={plan.id} />}
          </li>
        ))}
      </ul>
      {names.isEnabled && names.isError && !names.data && (
        <FormAlert>
          Project names could not load.{" "}
          <Button onClick={() => void names.refetch()}>Try again</Button>
        </FormAlert>
      )}
    </>
  );
}

const loadFailed = ({ data, error }: { data: unknown; error: Error | null }) =>
  error !== null && !(data && networkFailures.has(error));

function Plans({
  kind,
  outcome,
  editable,
}: {
  kind: PlanKind;
  outcome: Outcome;
  editable: boolean;
}) {
  const { title } = planKinds[kind];
  const heading = `project-${kind}s`;
  const { data: me } = useSuspenseQuery(meQuery);
  const writeTrigger = useWriteTrigger();
  const [creating, setCreating] = useState(false);
  const list = useQuery(plansQuery(me.id, kind, outcome.id));
  const { data: withdrawn } = useQuery({
    ...plansQuery(me.id, kind, outcome.id, "withdrawn"),
    enabled: kind === "initiative",
  });
  const linked = useQuery({
    ...plansQuery(me.id, kind, outcome.id, "linked"),
    enabled: kind === "initiative",
  });
  const { data } = list;
  if (data === null) return null;
  const failed = loadFailed(list);
  const linkedFailed = loadFailed(linked);
  const more = linkedFailed ? undefined : linked.data?.rows;
  const rows = data && [...data.rows, ...(more ?? [])];
  const plans = rows?.length || !linked.isLoading ? rows : undefined;
  const unread = failed
    ? `${title}s`
    : data && linkedFailed && "Initiatives that start in other projects";
  const readAgain = () =>
    void [list, linked]
      .filter((read) => read.isError)
      .map((read) => read.refetch());
  return (
    <section aria-labelledby={heading} className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={heading} className="font-semibold">
          {title}s
        </h2>
        {data && editable && (
          <Dialog open={creating} onOpenChange={setCreating}>
            <DialogTrigger asChild>
              <Button {...writeTrigger}>Create {kind}</Button>
            </DialogTrigger>
            {creating && (
              <PlanDialog
                kind={kind}
                outcome={outcome}
                base={data}
                onClose={() => setCreating(false)}
              />
            )}
          </Dialog>
        )}
      </div>
      {!failed && (!linkedFailed || plans?.length !== 0) && (
        <PlanRows kind={kind} outcome={outcome} plans={plans} />
      )}
      {unread && (
        <FormAlert>
          {unread} could not load.{" "}
          <Button onClick={readAgain}>Try again</Button>
        </FormAlert>
      )}
      {withdrawn && withdrawn.rows.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer underline">
            Withdrawn {kind}s ({withdrawn.rows.length})
          </summary>
          <PlanRows kind={kind} outcome={outcome} plans={withdrawn.rows} />
        </details>
      )}
      {kind === "milestone" && !failed && Boolean(rows?.length) && (
        <p className="mt-2 text-[13px] text-ink-muted">{visibleWorkNotice}</p>
      )}
    </section>
  );
}
