import type { Outcome } from "@resolay/schema";
import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { meQuery, networkFailures } from "../api.ts";
import { shortDay } from "../due.ts";
import { initiativesQuery } from "../initiatives.ts";
import type { EligibleActor } from "../team-actors.ts";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogTrigger } from "../ui/dialog.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { useToday } from "../ui/when.tsx";
import { InitiativeCreateDialog } from "./initiative-create.tsx";

export function Initiatives({
  outcome,
  members,
  editable,
}: {
  outcome: Outcome;
  members: readonly EligibleActor[];
  editable: boolean;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const client = useQueryClient();
  const today = useToday();
  const writeTrigger = useWriteTrigger();
  const [creating, setCreating] = useState(false);
  const list = useQuery({
    ...initiativesQuery(me.id, outcome.id),
    placeholderData: () =>
      client
        .getQueriesData({ queryKey: ["initiatives", me.id, "list"] })
        .some(([, shown]) => shown === null)
        ? null
        : undefined,
  });
  const { data, error } = list;
  if (data === null) return null;
  const failed = error && !(data && networkFailures.has(error));
  return (
    <section aria-labelledby="project-initiatives" className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="project-initiatives" className="font-semibold">
          Initiatives
        </h2>
        {data && editable && (
          <Dialog open={creating} onOpenChange={setCreating}>
            <DialogTrigger asChild>
              <Button {...writeTrigger}>Create initiative</Button>
            </DialogTrigger>
            {creating && (
              <InitiativeCreateDialog
                outcome={outcome}
                members={members}
                list={data}
                reload={async () => (await list.refetch()).data ?? undefined}
                onClose={() => setCreating(false)}
              />
            )}
          </Dialog>
        )}
      </div>
      {failed ? (
        <FormAlert>
          Initiatives could not load.{" "}
          <Button onClick={() => void list.refetch()}>Try again</Button>
        </FormAlert>
      ) : !data ? (
        <LoadingRows />
      ) : data.rows.length === 0 ? (
        <p className="mt-2 text-ink-muted">
          No initiatives yet. An initiative is a goal with an owner, a target
          date and the tasks it requires.
        </p>
      ) : (
        <ul className="mt-2 grid gap-2">
          {data.rows.map((initiative) => (
            <li
              key={initiative.id}
              className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-line p-3"
            >
              <Link
                to="/initiative/$id"
                params={{ id: initiative.id }}
                className="min-w-0 flex-1 basis-60 wrap-anywhere font-medium underline"
              >
                {initiative.name}
              </Link>
              <span className="wrap-anywhere">
                <span className="text-ink-muted">Owner</span>{" "}
                <ActorLink id={initiative.ownerId} />
              </span>
              <span>
                <span className="text-ink-muted">Target date</span>{" "}
                {shortDay(initiative.targetOn, today)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
