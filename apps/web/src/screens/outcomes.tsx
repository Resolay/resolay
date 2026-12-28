import { type Outcome, OutcomeState, ProjectKey } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  meQuery,
  networkFailures,
  outcomesQuery,
  projectsQuery,
} from "../api.ts";
import { useCommandHost } from "../shell/command-host.tsx";
import { ActorName, useActorText } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { SelectField } from "../ui/fields.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { healthLabels, useProjectReadOnFocus } from "./outcome-updates.tsx";

export const stateLabels: Record<OutcomeState, string> = {
  backlog: "Backlog",
  planned: "Planned",
  started: "In Progress",
  paused: "Paused",
  completed: "Completed",
  canceled: "Canceled",
};
export type OutcomeSearch = {
  team?: ProjectKey | undefined;
  state?: OutcomeState | undefined;
  archived?: boolean | undefined;
};
export function outcomeSearch(search: Record<string, unknown>): OutcomeSearch {
  const team = ProjectKey.safeParse(search.team).data;
  const state = OutcomeState.safeParse(search.state).data;
  return {
    ...(team ? { team } : {}),
    ...(state ? { state } : {}),
    ...(search.archived === true || search.archived === "true"
      ? { archived: true }
      : {}),
  };
}
export function ProgressExplanation() {
  return (
    <p id="project-progress-explanation" className="text-ink-muted">
      Only tasks from the teams shown count, and in-progress tasks count as one
      quarter each.
    </p>
  );
}

export function Progress({
  name,
  value,
}: {
  name: string;
  value: number | null;
}) {
  const percent = Math.round((value ?? 0) * 100);
  return (
    <span className="flex min-w-24 items-center gap-2">
      <progress
        className="h-1.5 w-20 appearance-none overflow-hidden rounded-full bg-line accent-primary [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-line [&::-webkit-progress-value]:bg-primary"
        max={100}
        value={percent}
        aria-label={`${name} progress`}
        aria-describedby="project-progress-explanation"
      />
      {percent}%
    </span>
  );
}
export function OutcomesScreen({ search }: { search: OutcomeSearch }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const query = useQuery(
    outcomesQuery(me.id, search.team, search.state, search.archived),
  );
  useProjectReadOnFocus(query.refetch);
  const navigate = useNavigate();
  const { openOutcomeCreate } = useCommandHost();
  const change = (next: OutcomeSearch) =>
    void navigate({ to: "/projects", search: { ...search, ...next } });
  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <header className="flex items-center gap-2">
        <h1 className="text-base font-semibold">Projects</h1>
        <Button
          className="ml-auto"
          variant="primary"
          onClick={() =>
            openOutcomeCreate(
              teams.find((team) => team.key === search.team)?.id,
            )
          }
          disabled={teams.length === 0}
        >
          Create project
        </Button>
      </header>
      <div className="my-4 flex flex-wrap items-end gap-3">
        <SelectField
          label="Team"
          value={search.team ?? ""}
          onChange={(event) =>
            change({ team: ProjectKey.safeParse(event.target.value).data })
          }
        >
          <option value="">All teams</option>
          {teams.map((team) => (
            <option key={team.id} value={team.key}>
              {team.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="State"
          value={search.state ?? ""}
          onChange={(event) =>
            change({ state: OutcomeState.safeParse(event.target.value).data })
          }
        >
          <option value="">All states</option>
          {Object.entries(stateLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <label className="flex h-9 items-center gap-2">
          <input
            type="checkbox"
            checked={search.archived ?? false}
            onChange={(event) => change({ archived: event.target.checked })}
          />
          Show archived
        </label>
      </div>
      {query.isError && !(query.data && networkFailures.has(query.error)) ? (
        <LoadError error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data ? (
        query.data.length ? (
          <>
            <ProgressExplanation />
            <ul className="grid gap-3 sm:hidden">
              {query.data.map((outcome) => (
                <li
                  key={outcome.id}
                  className="grid gap-2 rounded-lg border border-line p-3 text-sm"
                >
                  <Link
                    className="block truncate font-medium underline"
                    title={outcome.name}
                    to="/project/$id"
                    params={{ id: outcome.id }}
                  >
                    {outcome.name}
                  </Link>
                  <dl className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
                    <dt className="text-ink-muted">State</dt>
                    <dd>{stateLabels[outcome.state]}</dd>
                    <dt className="text-ink-muted">Latest update</dt>
                    <dd>
                      <LatestUpdate outcome={outcome} />
                    </dd>
                    <dt className="text-ink-muted">Lead</dt>
                    <dd>
                      {outcome.leadId ? <ActorName id={outcome.leadId} /> : "—"}
                    </dd>
                    <dt className="text-ink-muted">Target date</dt>
                    <dd>{outcome.targetOn ?? "—"}</dd>
                    <dt className="text-ink-muted">Progress</dt>
                    <dd>
                      <Progress name={outcome.name} value={outcome.progress} />
                    </dd>
                    <dt className="text-ink-muted">Teams</dt>
                    <dd className="break-words">
                      {outcome.teams.map((team) => team.key).join(", ")}
                    </dd>
                  </dl>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-line border-b text-ink-muted">
                    {[
                      "Name",
                      "State",
                      "Latest update",
                      "Lead",
                      "Target date",
                      "Progress",
                      "Teams",
                    ].map((name) => (
                      <th className="p-2 font-medium" key={name}>
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {query.data.map((outcome) => (
                    <OutcomeRow key={outcome.id} outcome={outcome} />
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <EmptyState
            title="No projects yet"
            action={
              <Button
                variant="primary"
                onClick={() =>
                  openOutcomeCreate(
                    teams.find((team) => team.key === search.team)?.id,
                  )
                }
                disabled={teams.length === 0}
              >
                Create project
              </Button>
            }
          >
            Projects shared by your teams appear here.
          </EmptyState>
        )
      ) : (
        <LoadingRows />
      )}
    </div>
  );
}
function OutcomeRow({ outcome }: { outcome: Outcome }) {
  const actorText = useActorText();
  const icons: Record<OutcomeState, string> = {
    backlog: "○",
    planned: "◌",
    started: "◔",
    paused: "Ⅱ",
    completed: "●",
    canceled: "×",
  };
  return (
    <tr className="border-line border-b">
      <td className="w-1/4 max-w-0 p-2 font-medium">
        <Link
          className="block truncate underline"
          title={outcome.name}
          to="/project/$id"
          params={{ id: outcome.id }}
        >
          {outcome.name}
        </Link>
      </td>
      <td className="p-2">
        <span aria-hidden>{icons[outcome.state]}</span>{" "}
        {stateLabels[outcome.state]}
      </td>
      <td className="p-2">
        <LatestUpdate outcome={outcome} />
      </td>
      <td className="p-2">
        {outcome.leadId ? (
          <span className="inline-flex items-center gap-2">
            <span
              aria-hidden
              className="grid size-6 place-items-center rounded-full bg-tint text-xs"
            >
              {actorText(outcome.leadId).slice(0, 1).toUpperCase()}
            </span>
            <ActorName id={outcome.leadId} />
          </span>
        ) : (
          "—"
        )}
      </td>
      <td className="p-2">{outcome.targetOn ?? "—"}</td>
      <td className="p-2">
        <Progress name={outcome.name} value={outcome.progress} />
      </td>
      <td className="p-2">
        {outcome.teams.map((team) => team.key).join(", ")}
      </td>
    </tr>
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });

function LatestUpdate({ outcome }: { outcome: Outcome }) {
  const update = outcome.latestUpdate;
  if (!update) return "—";
  const date = new Date(update.createdAt);
  const health = healthLabels[update.health];
  return (
    <Link
      to="/project/$id"
      params={{ id: outcome.id }}
      hash="project-updates"
      aria-label={`Latest update for ${outcome.name}, ${health}, ${fullDate.format(date)}`}
      className="underline"
    >
      {health} ·{" "}
      <time dateTime={update.createdAt}>{shortDate.format(date)}</time>
    </Link>
  );
}
