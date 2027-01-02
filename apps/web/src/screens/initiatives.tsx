import {
  listMilestoneTasksRoute,
  type MilestoneId,
  type Outcome,
  visibleWorkNotice,
} from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, meQuery, networkFailures } from "../api.ts";
import { shortDay } from "../due.ts";
import {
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

function Plans({
  kind,
  outcome,
  editable,
}: {
  kind: PlanKind;
  outcome: Outcome;
  editable: boolean;
}) {
  const { title, about } = planKinds[kind];
  const heading = `project-${kind}s`;
  const { data: me } = useSuspenseQuery(meQuery);
  const today = useToday();
  const writeTrigger = useWriteTrigger();
  const [creating, setCreating] = useState(false);
  const list = useQuery(plansQuery(me.id, kind, outcome.id));
  const { data: withdrawn } = useQuery({
    ...plansQuery(me.id, kind, outcome.id, true),
    enabled: kind === "initiative",
  });
  const { data, error } = list;
  if (data === null) return null;
  const failed = error && !(data && networkFailures.has(error));
  const rows =
    kind === "milestone" ? data?.rows.toSorted(byTargetDate) : data?.rows;
  const entries = (plans: Planned[]) => (
    <ul className="mt-2 grid gap-2">
      {plans.map((plan) => (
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
  );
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
      {failed ? (
        <FormAlert>
          {title}s could not load.{" "}
          <Button onClick={() => void list.refetch()}>Try again</Button>
        </FormAlert>
      ) : !rows ? (
        <LoadingRows />
      ) : rows.length === 0 ? (
        <p className="mt-2 text-ink-muted">
          No {kind}s yet. {about}
        </p>
      ) : (
        entries(rows)
      )}
      {Boolean(withdrawn?.rows.length) && (
        <details className="mt-2">
          <summary className="cursor-pointer underline">
            Withdrawn {kind}s ({withdrawn?.rows.length})
          </summary>
          {entries(withdrawn?.rows ?? [])}
        </details>
      )}
      {kind === "milestone" && !failed && Boolean(rows?.length) && (
        <p className="mt-2 text-[13px] text-ink-muted">{visibleWorkNotice}</p>
      )}
    </section>
  );
}
