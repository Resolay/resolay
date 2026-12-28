import { type ActivityEntry, ActivityKind } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  type ReactNode,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  type ActivitySearch,
  activitySentence,
  groupByDay,
  isReport,
  kindLabels,
  kindsOf,
  outcomes,
  thisWeek,
} from "../activity.ts";
import {
  activityQuery,
  actorsQuery,
  meQuery,
  networkFailures,
} from "../api.ts";
import { serverName } from "../inbox.ts";
import { useLoadedActorNames } from "../names.ts";
import type { groupReport } from "../task-report.ts";
import { ActivityTasks } from "../ui/activity-tasks.tsx";
import { ActorChoices } from "../ui/actor-picker.tsx";
import { Button } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { Segments } from "../ui/display-menu.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../ui/menu.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { everyTenSeconds, ShortWhen } from "../ui/when.tsx";

const taskLinkId = (entryId: string) => `activity-task-${entryId}`;

type Props = { search: ActivitySearch };
export function ActivityScreen({ search }: Props) {
  const navigate = useNavigate({ from: "/activity" });
  const change = (next: ActivitySearch) =>
    void navigate({ search: { ...search, ...next } });
  const tasks = search.group === "task";
  const choices = [
    { value: "day", label: "By day" },
    { value: "task", label: "By task" },
  ];
  const choose = (value: string) =>
    void navigate({
      search: {
        group: value === "task" ? "task" : undefined,
        teams: search.teams,
        actor: search.actor,
        kind: search.kind,
      },
    });
  return (
    <div className="mx-auto min-w-0 max-w-4xl px-4 py-5 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-center gap-2">
        <h1
          id="activity"
          tabIndex={-1}
          className="mr-auto font-semibold text-xl tracking-tight"
        >
          Activity
        </h1>
        <Segments
          label="Group activity"
          choices={choices}
          value={search.group ?? "day"}
          onChoose={choose}
        />
      </div>
      {tasks ? (
        <ActivityTasks
          search={search}
          change={change}
          filter={(actors) => scope(search, change, actors)}
        />
      ) : (
        <Days search={search} />
      )}
    </div>
  );
}
function Days({ search }: Props) {
  const { data: me } = useSuspenseQuery(meQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate({ from: "/activity" });
  const kinds = kindsOf(search.kind);
  const options = activityQuery(me.id, {
    ...(search.actor && { actorId: search.actor }),
    ...(kinds.length > 0 && { kind: kinds }),
    joined: search.teams !== "all",
  });
  const nameOf = useLoadedActorNames();
  const feed = useInfiniteQuery(options);
  const entries = feed.data?.pages.flatMap((page) => page.data) ?? [];
  const now = new Date(
    useSyncExternalStore(everyTenSeconds, () =>
      new Date().setHours(0, 0, 0, 0),
    ),
  );
  const key = JSON.stringify(options.queryKey);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const focusAfterLoad = useRef<{ key: string; index: number } | null>(null);
  useLayoutEffect(() => {
    const request = focusAfterLoad.current;
    if (request?.key !== key) return;
    const firstAdded = entries[request.index];
    if (!firstAdded) return;
    focusAfterLoad.current = null;
    document.getElementById(taskLinkId(firstAdded.id))?.focus();
  }, [entries, key]);

  const changeFilters = (next: ActivitySearch) => {
    focusAfterLoad.current = null;
    void navigate({ search: next, resetScroll: false });
  };
  const filtered =
    search.actor !== undefined || kinds.length > 0 || search.teams === "all";
  const clear = () => changeFilters({});
  const loadMore = () => {
    if (feed.isFetching) return;
    focusAfterLoad.current = { key, index: entries.length };
    void feed.fetchNextPage();
  };
  const refresh = () => {
    if (feed.isFetching) return;
    focusAfterLoad.current = null;
    refreshButton.current?.focus();
    void queryClient.invalidateQueries({ queryKey: actorsQuery.queryKey });
    void queryClient
      .fetchInfiniteQuery({ ...options, pages: 1, staleTime: 0 })
      .catch(() => undefined);
  };
  const rejectedCursor =
    feed.isFetchNextPageError &&
    isProblem(feed.error) &&
    feed.error.status === 400;

  return (
    <>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <ActorFilter search={search} change={changeFilters} nameOf={nameOf} />
        {kindMenu(kinds, (selected) =>
          changeFilters({ ...search, kind: selected.join(",") || undefined }),
        )}
        {scope(search, changeFilters)}
        {filtered && (
          <Button variant="ghost" onClick={clear}>
            Clear filters
          </Button>
        )}
        <Button
          ref={refreshButton}
          className="sm:ml-auto"
          aria-disabled={feed.isFetching}
          onClick={refresh}
        >
          Refresh
        </Button>
      </div>
      {feed.isPending ? (
        <LoadingRows />
      ) : feed.isLoadingError ? (
        <div role="alert" className="mt-12 space-y-3 text-center">
          <p>Activity could not load.</p>
          <Button onClick={() => void feed.refetch()}>Retry</Button>
        </div>
      ) : entries.length === 0 ? (
        <p className="mt-12 text-center text-ink-muted">
          {filtered
            ? "No activity matches these filters"
            : "No activity in the teams you have joined. Choose Teams: All for every team you can read."}
        </p>
      ) : (
        <>
          {groupByDay(entries, now).map(({ day, label, entries }) => (
            <section key={day} className="mt-6">
              <h2 className="mb-2 font-medium text-ink-muted text-xs">
                {label}
              </h2>
              <ul
                aria-label="Activity entries"
                className="divide-y divide-line rounded-lg border border-line bg-surface"
              >
                {entries.map((entry) => (
                  <ActivityRow key={entry.id} entry={entry} nameOf={nameOf} />
                ))}
              </ul>
            </section>
          ))}
          {feed.hasNextPage && (
            <div className="mt-4 flex flex-wrap items-center gap-3">
              {feed.isFetchNextPageError && (
                <p role="alert">
                  Older activity could not load.
                  {rejectedCursor && " Refresh the page to continue."}
                </p>
              )}
              <Button aria-disabled={feed.isFetching} onClick={loadMore}>
                {feed.isFetchingNextPage
                  ? "Loading more…"
                  : feed.isFetchNextPageError
                    ? "Retry"
                    : "Load more"}
              </Button>
            </div>
          )}
        </>
      )}
      {feed.isRefetchError && !networkFailures.has(feed.error) && (
        <div role="alert" className="mt-4 flex flex-wrap items-center gap-3">
          <p>Activity could not refresh.</p>
          <Button aria-disabled={feed.isFetching} onClick={refresh}>
            Retry
          </Button>
        </div>
      )}
    </>
  );
}

type Names = { nameOf: ReturnType<typeof useLoadedActorNames> };

function filterMenu(label: string, choices: ReactNode, title?: string) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button className="min-w-0 max-w-full" title={title}>
          <span className="truncate">{label}</span>
          <Chevron className="shrink-0" />
        </Button>
      </MenuTrigger>
      <MenuContent
        align="start"
        className="max-w-[min(22rem,calc(100vw-2rem))]"
      >
        {choices}
      </MenuContent>
    </Menu>
  );
}

type Change = (next: ActivitySearch) => void;
function ActorFilter({
  search,
  nameOf,
  change,
}: Props & Names & { change: Change }) {
  const {
    data: actors = [],
    isPending,
    error,
    refetch,
  } = useQuery(actorsQuery);
  const label = search.actor
    ? nameOf(search.actor, "Selected actor")
    : "Everyone";
  return filterMenu(
    `Actor: ${label}`,
    <>
      <ActorChoices
        actors={actors}
        showHandles
        emptyLabel="Everyone"
        onChoose={(actor) => change({ ...search, actor: actor ?? undefined })}
      />
      {isPending && <p className="px-2 py-1 text-ink-muted">Loading actors…</p>}
      {error && !networkFailures.has(error) && (
        <MenuItem onSelect={() => void refetch()}>
          Retry loading actors
        </MenuItem>
      )}
    </>,
    label,
  );
}

function kindMenu(
  kinds: ActivityKind[],
  onChoose: (kinds: ActivityKind[]) => void,
) {
  const [first] = kinds;
  const label = !first
    ? "All"
    : kinds.length === 1
      ? kindLabels[first]
      : `${kinds.length} selected`;
  return filterMenu(
    `Kind: ${label}`,
    <>
      <MenuCheckboxItem
        checked={kinds.length === 0}
        onSelect={() => onChoose([])}
      >
        All
      </MenuCheckboxItem>
      {ActivityKind.options.map((kind) => (
        <MenuCheckboxItem
          key={kind}
          checked={kinds.includes(kind)}
          onCheckedChange={(checked) =>
            onChoose(
              checked ? [...kinds, kind] : kinds.filter((k) => k !== kind),
            )
          }
        >
          {kindLabels[kind]}
        </MenuCheckboxItem>
      ))}
    </>,
  );
}

function scope(
  search: ActivitySearch,
  change: Change,
  actors?: ReturnType<typeof groupReport>["actors"],
) {
  function menu<K extends "teams" | "period" | "outcome" | "by" | "sort">(
    field: K,
    label: string,
    choices: (readonly [string, ActivitySearch[K], string?])[],
    selected = search[field],
  ) {
    if (!search.group && field !== "teams") return null;
    const current = choices.find(([, value]) => value === selected);
    return filterMenu(
      `${label}: ${current?.[0]}`,
      choices.map(([name, value, itemLabel]) => (
        <MenuCheckboxItem
          key={value ?? name}
          checked={value === selected}
          onSelect={() =>
            change({
              ...search,
              [field]: value,
              ...(field === "period" &&
                (value === undefined
                  ? {
                      report: undefined,
                      outcome: undefined,
                      by: undefined,
                      sort: undefined,
                    }
                  : report && !view && { report: true })),
              ...(field === "outcome" && {
                by: undefined,
                ...(value === undefined && {
                  report: undefined,
                  sort: undefined,
                }),
              }),
            })
          }
        >
          {itemLabel ?? name}
        </MenuCheckboxItem>
      )),
    );
  }
  const { period, view, outcome } = search;
  const report = isReport(search);
  const changes = !view && period === "day";
  return (
    <>
      {view ? (
        <Link
          to="/activity"
          search={{ ...thisWeek, period: period ?? "week" }}
          className="underline"
        >
          All visible teams
        </Link>
      ) : (
        menu("teams", "Teams", [
          ["Joined", undefined],
          ["All", "all"],
        ])
      )}
      {menu("period", "Period", [
        ...(!view ? [["Since last review", undefined] as const] : []),
        ["Last 24 hours", "day"],
        ["Last 7 days", "7d"],
        ["This week", "week"],
      ])}
      {(period === "day" || report) &&
        menu(
          "outcome",
          "Outcome",
          [
            ...(changes ? [["Changes", undefined] as const] : []),
            ...Object.entries(outcomes).map(
              ([key, name]) =>
                [name, key as ActivitySearch["outcome"]] as const,
            ),
          ],
          outcome ?? (report ? "all" : undefined),
        )}
      {actors &&
        (outcome === "completed" || outcome === "canceled") &&
        menu("by", "By", [
          ["Anyone", undefined],
          ...actors.map(
            ([name, id, count]) => [name, id, `${name} (${count})`] as const,
          ),
        ])}
      {report &&
        menu("sort", "Order", [
          ["Recent", undefined],
          ["Longest open", "open"],
          ["Longest wait", "wait"],
        ])}
    </>
  );
}

function ActivityRow({ entry, nameOf }: Names & { entry: ActivityEntry }) {
  const { actor, task } = entry;
  const actorName =
    actor.kind === "system" ? serverName : nameOf(actor.id, actor.name);
  const note = entry.kind === "comment" ? undefined : entry.handoff?.excerpt;
  const params = { identifier: task.identifier };
  return (
    <li className="flex min-w-0 gap-2.5 px-3 py-3 text-[13px] sm:gap-3 sm:px-4">
      <span
        aria-hidden
        className="grid size-7 shrink-0 place-items-center rounded-full bg-tint font-semibold text-ink"
      >
        {[...actorName][0]?.toLocaleUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <p className="min-w-0 flex-1 basis-52 wrap-anywhere">
            <bdi className="font-semibold">{actorName}</bdi>{" "}
            {actor.kind === "agent" && (
              <>
                <span className="rounded bg-hover px-1 py-0.5 text-ink-muted text-xs">
                  Agent
                </span>{" "}
              </>
            )}
            {activitySentence(entry, nameOf).map((part) => {
              if (typeof part === "string") return part;
              if (part.status === null) return "a status in another team";
              return (
                <span
                  key={part.side}
                  className="inline-flex max-w-full items-center gap-1 align-baseline"
                >
                  <StatusDot status={part.status} />
                  <span>{part.status.name}</span>
                </span>
              );
            })}
          </p>
          <ShortWhen at={entry.at} />
        </div>
        <Link
          id={taskLinkId(entry.id)}
          to="/tasks/$identifier"
          params={params}
          title={`${task.identifier} ${task.title}`}
          className="inline-block max-w-full wrap-anywhere rounded-sm font-medium hover:underline"
        >
          <bdi className="font-mono text-ink-muted">{task.identifier}</bdi>{" "}
          <bdi>{task.title}</bdi>
        </Link>
        {entry.kind === "comment" && (
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
            <p dir="auto" className="min-w-0 wrap-anywhere text-ink-muted">
              {entry.excerpt}
            </p>
            <Link
              to="/tasks/$identifier"
              params={params}
              hash={`comment-${entry.commentId}`}
              hashScrollIntoView={false}
              className="rounded-sm text-ink-muted underline hover:text-ink"
            >
              Open comment
            </Link>
          </div>
        )}
        {note && (
          <p className="mt-1 text-ink-muted wrap-anywhere" dir="auto">
            {note}
          </p>
        )}
      </div>
    </li>
  );
}
