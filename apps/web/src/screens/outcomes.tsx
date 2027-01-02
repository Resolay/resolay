import {
  listOutcomeUpdatesRoute,
  type Outcome,
  type OutcomeState,
  ProjectKey,
} from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Popover } from "radix-ui";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  api,
  meQuery,
  networkFailures,
  outcomesQuery,
  projectsQuery,
  savedReads,
} from "../api.ts";
import { useActorNames } from "../names.ts";
import {
  type OutcomeSearch,
  outcomeSearch,
  visibleOutcomes,
} from "../outcome-search.ts";
import { useCommandHost } from "../shell/command-host.tsx";
import { ActorLink } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { SelectField } from "../ui/fields.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { Markdown } from "../ui/markdown.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import {
  preserveOverlayFocus,
  trackOverlayFocus,
} from "../ui/overlay-focus.ts";
import { TextField } from "../ui/text-field.tsx";
import { useOnline } from "../ui/use-online.ts";
import { When } from "../ui/when.tsx";
import { healthLabels } from "./outcome-updates.tsx";

export const stateLabels: Record<OutcomeState, string> = {
  backlog: "Backlog",
  planned: "Planned",
  started: "In Progress",
  paused: "Paused",
  completed: "Completed",
  canceled: "Canceled",
};
function OutcomeAttention({ outcome }: { outcome: Outcome }) {
  const overdue = outcome.overdueCount ?? 0;
  const blocked = outcome.blockedCount ?? 0;
  if (!overdue && !blocked) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 whitespace-nowrap">
      {overdue > 0 && <span className="text-danger">{overdue} overdue</span>}
      {overdue > 0 && blocked > 0 && (
        <span aria-hidden className="text-ink-muted">
          ·
        </span>
      )}
      {blocked > 0 && <span>{blocked} blocked</span>}
    </span>
  );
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
  explanation = "project-progress-explanation",
}: {
  name: string;
  value: number | null;
  explanation?: string;
}) {
  const percent = Math.round((value ?? 0) * 100);
  return (
    <span className="flex min-w-24 items-center gap-2">
      <progress
        className="h-1.5 w-20 appearance-none overflow-hidden rounded-full bg-line accent-primary [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-line [&::-webkit-progress-value]:bg-primary"
        max={100}
        value={percent}
        aria-label={`${name} progress`}
        aria-describedby={explanation}
      />
      {percent}%
    </span>
  );
}
export function OutcomesScreen({ search }: { search: OutcomeSearch }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: teams } = useSuspenseQuery(projectsQuery);
  const query = useQuery({
    ...outcomesQuery(
      me.id,
      search.team,
      search.state === "all" ? undefined : search.state,
      search.archived,
    ),
    refetchOnWindowFocus: "always",
  });
  const navigate = useNavigate();
  const { openOutcomeCreate } = useCommandHost();
  const offline = useWriteTrigger();
  const change = (next: OutcomeSearch, replace = false) =>
    void navigate({
      to: "/projects",
      search: outcomeSearch({ ...search, ...next }),
      replace,
    });
  const urlQuery = search.q ?? "";
  const [draft, setDraft] = useState(urlQuery);
  const [seenUrl, setSeenUrl] = useState(urlQuery);
  const composingRef = useRef(false);
  const sentRef = useRef<string[]>([]);
  if (urlQuery !== seenUrl) {
    setSeenUrl(urlQuery);
    const idx = sentRef.current.indexOf(urlQuery);
    if (idx >= 0) {
      sentRef.current.splice(0, idx + 1);
    } else if (!composingRef.current) {
      sentRef.current = [];
      setDraft(urlQuery);
    }
  }
  const commitQuery = (value: string) => {
    const next = value || undefined;
    sentRef.current.push(next ?? "");
    change({ q: next }, true);
  };
  const clearSearch = () => {
    sentRef.current = [];
    setDraft("");
    change({ q: undefined });
  };
  const shown = query.data ? visibleOutcomes(query.data, search) : undefined;
  const searched = search.q?.trim();
  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <header className="flex items-center gap-2">
        <h1 className="text-base font-semibold">Projects</h1>
        <Button
          {...offline}
          className="ml-auto"
          variant="primary"
          onClick={() =>
            openOutcomeCreate(
              teams.find((team) => team.key === search.team)?.id,
            )
          }
          disabled={!offline["aria-disabled"] && teams.length === 0}
        >
          Create project
        </Button>
      </header>
      <div className="my-4 flex flex-wrap items-end gap-3">
        <div className="min-w-44 flex-1 sm:max-w-64">
          <TextField
            label="Search"
            type="search"
            placeholder="Search by name"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const value = event.currentTarget.value;
              setDraft(value);
              commitQuery(value);
            }}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDraft(value);
              if (
                !composingRef.current &&
                !(event.nativeEvent as InputEvent).isComposing
              )
                commitQuery(value);
            }}
          />
        </div>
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
            change({
              state: outcomeSearch({ state: event.target.value }).state,
            })
          }
        >
          <option value="">All unfinished</option>
          <option value="all">All states</option>
          {Object.entries(stateLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="Order"
          value={search.sort ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            change({
              sort: value === "target" || value === "name" ? value : undefined,
            });
          }}
        >
          <option value="">Newest</option>
          <option value="target">Target date</option>
          <option value="name">Name</option>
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
      <div>
        {query.isError && !(query.data && networkFailures.has(query.error)) ? (
          <LoadError error={query.error} onRetry={() => void query.refetch()} />
        ) : shown ? (
          shown.length ? (
            <>
              <ProgressExplanation />
              <ul className="grid gap-3 sm:hidden">
                {shown.map((outcome) => (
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
                        {outcome.leadId ? (
                          <ActorLink id={outcome.leadId} />
                        ) : (
                          "—"
                        )}
                      </dd>
                      <dt className="text-ink-muted">Target date</dt>
                      <dd>{outcome.targetOn ?? "—"}</dd>
                      <dt className="text-ink-muted">Progress</dt>
                      <dd>
                        <Progress
                          name={outcome.name}
                          value={outcome.progress}
                        />
                      </dd>
                      {outcome.overdueCount || outcome.blockedCount ? (
                        <>
                          <dt className="text-ink-muted">Attention</dt>
                          <dd>
                            <OutcomeAttention outcome={outcome} />
                          </dd>
                        </>
                      ) : null}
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
                        ["Name", ""],
                        ["State", ""],
                        ["Latest update", ""],
                        ["Lead", ""],
                        ["Target date", ""],
                        ["Progress", ""],
                        ["Attention", "hidden lg:table-cell"],
                        ["Teams", ""],
                      ].map(([name, hide]) => (
                        <th className={`p-2 font-medium ${hide}`} key={name}>
                          {name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((outcome) => (
                      <OutcomeRow key={outcome.id} outcome={outcome} />
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : query.data?.length ? (
            <EmptyState
              title={
                searched ? "No matching projects" : "No unfinished projects"
              }
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  {searched && (
                    <Button onClick={clearSearch}>Clear search</Button>
                  )}
                  {!search.state && (
                    <Button onClick={() => change({ state: "all" })}>
                      Show all states
                    </Button>
                  )}
                </div>
              }
            >
              {searched
                ? `No ${search.state ? "" : "unfinished "}projects match "${searched}".`
                : "Completed and canceled projects are not shown."}
            </EmptyState>
          ) : (
            <EmptyState
              title="No projects yet"
              action={
                <Button
                  {...offline}
                  onClick={() =>
                    openOutcomeCreate(
                      teams.find((team) => team.key === search.team)?.id,
                    )
                  }
                  disabled={!offline["aria-disabled"] && teams.length === 0}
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
    </div>
  );
}
function OutcomeRow({ outcome }: { outcome: Outcome }) {
  const actorName = useActorNames();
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
          <span className="inline-flex max-w-40 lg:max-w-52 xl:max-w-60 items-center gap-2 break-keep *:min-w-0 *:wrap-break-word">
            <span
              aria-hidden
              className="grid size-6 shrink-0 place-items-center rounded-full bg-tint text-xs"
            >
              {actorName(outcome.leadId).slice(0, 1).toUpperCase()}
            </span>
            <ActorLink id={outcome.leadId} />
          </span>
        ) : (
          "—"
        )}
      </td>
      <td className="p-2">{outcome.targetOn ?? "—"}</td>
      <td className="p-2 max-lg:*:min-w-0 max-lg:[&_progress]:w-10">
        <Progress name={outcome.name} value={outcome.progress} />
        {outcome.overdueCount || outcome.blockedCount ? (
          <div className="mt-0.5 text-xs lg:hidden">
            <OutcomeAttention outcome={outcome} />
          </div>
        ) : null}
      </td>
      <td className="hidden p-2 lg:table-cell">
        <OutcomeAttention outcome={outcome} />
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
  const { data: me } = useSuspenseQuery(meQuery);
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const removedFocus = useRef<{
    active: Element;
    link: HTMLAnchorElement;
  } | null>(null);
  const trackTrigger = useCallback((trigger: HTMLButtonElement | null) => {
    if (!trigger) return;
    return () => {
      const active = document.activeElement;
      const dialog = trigger.getAttribute("aria-controls");
      if (
        !active ||
        (active !== trigger &&
          !(dialog && document.getElementById(dialog)?.contains(active)))
      )
        return;
      const link = trigger.closest("li, tr")?.querySelector("a");
      if (link) removedFocus.current = { active, link };
    };
  }, []);
  useLayoutEffect(() => {
    const lost = removedFocus.current;
    removedFocus.current = null;
    if (
      !update &&
      lost &&
      !lost.active.isConnected &&
      document.activeElement === document.body &&
      lost.link.getClientRects().length
    )
      lost.link.focus({ preventScroll: true });
  });
  const query = useQuery({
    queryKey: [
      "outcome-latest-update",
      me.id,
      outcome.id,
      update?.createdAt ?? null,
    ],
    queryFn: async ({ signal }) => {
      const result = await api.request(listOutcomeUpdatesRoute, {
        params: { id: outcome.id },
        query: { limit: 1 },
        signal,
      });
      if (savedReads.has(signal))
        throw new Error("The latest update could not load.");
      return result;
    },
    enabled: open && online && update !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  if (!update) {
    if (open) setOpen(false);
    return "—";
  }
  const date = new Date(update.createdAt);
  const health = healthLabels[update.health];
  const shown = query.data?.data[0];
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild ref={trackTrigger}>
        <button
          type="button"
          aria-label={`${health} · ${shortDate.format(date)}, latest update for ${outcome.name}, ${fullDate.format(date)}`}
          className="text-left underline"
        >
          {health} ·{" "}
          <time dateTime={update.createdAt}>{shortDate.format(date)}</time>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={trackOverlayFocus}
          align="start"
          sideOffset={6}
          collisionPadding={16}
          aria-label={`Latest update for ${outcome.name}`}
          className="z-50 grid w-[min(24rem,calc(100vw-2rem))] gap-2 rounded-lg border border-line bg-surface p-3 text-[13px] text-ink shadow-lg"
          onCloseAutoFocus={preserveOverlayFocus}
        >
          {!online ? (
            <p className="text-ink-muted">
              Connect to the internet to see this update.
            </p>
          ) : query.isFetching ? (
            <p className="text-ink-muted">Loading update…</p>
          ) : query.isError ? (
            <div className="grid gap-2">
              <p className="text-danger">Could not load this update.</p>
              <Button
                className="justify-self-start"
                onClick={() => void query.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : !query.data ? (
            <p className="text-ink-muted">Loading update…</p>
          ) : !shown ? (
            <p className="text-ink-muted">No updates yet.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <strong>{healthLabels[shown.health]}</strong>
                <span className="wrap-anywhere">
                  <ActorLink id={shown.authorId} />
                </span>
                <When at={shown.createdAt} />
                {shown.editedAt && <small>Edited</small>}
              </div>
              <div className="max-h-60 min-w-0 overflow-y-auto wrap-anywhere">
                <Markdown source={shown.body} />
              </div>
            </>
          )}
          <Link
            to="/project/$id"
            params={{ id: outcome.id }}
            hash="project-updates"
            className="justify-self-start text-xs underline"
          >
            Open updates
          </Link>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
