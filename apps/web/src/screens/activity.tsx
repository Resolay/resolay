import {
  type ActivityEntry,
  ActivityKind,
  type ActorId,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { DropdownMenu } from "radix-ui";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  type ActivitySearch,
  activitySentence,
  groupByDay,
  kindLabels,
  kindsOf,
} from "../activity.ts";
import { activityQuery, actorsQuery, meQuery } from "../api.ts";
import { serverName } from "../inbox.ts";
import { useLoadedActorNames } from "../names.ts";
import { ActivityTasks } from "../ui/activity-tasks.tsx";
import { ActorChoices } from "../ui/actor-picker.tsx";
import { Button } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { Segments } from "../ui/display-menu.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import {
  keepMenuOpen,
  Menu,
  MenuContent,
  MenuItemCheck,
  MenuTrigger,
  menuItem,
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
    change({ group: value === "task" ? "task" : undefined, period: undefined });
  const teams = (all: boolean) => change({ teams: all ? "all" : undefined });
  const filter = <TeamFilter all={!!search.teams} onChoose={teams} />;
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
        <ActivityTasks {...{ search, change, filter }} />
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
        <ActorFilter
          actorId={search.actor}
          nameOf={nameOf}
          onChoose={(actor) => {
            const { kind, teams } = search;
            changeFilters({
              ...(kind && { kind }),
              ...(teams && { teams }),
              ...(actor && { actor }),
            });
          }}
        />
        <KindFilter
          kinds={kinds}
          onChoose={(selected) => {
            const { actor, teams } = search;
            changeFilters({
              ...(actor && { actor }),
              ...(teams && { teams }),
              ...(selected.length > 0 && { kind: selected.join(",") }),
            });
          }}
        />
        <TeamFilter
          all={search.teams === "all"}
          onChoose={(all) => {
            const { actor, kind } = search;
            changeFilters({
              ...(actor && { actor }),
              ...(kind && { kind }),
              ...(all && { teams: "all" }),
            });
          }}
        />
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
      {feed.isRefetchError && (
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

function ActorFilter({
  actorId,
  nameOf,
  onChoose,
}: Names & {
  actorId: ActorId | undefined;
  onChoose: (id: ActorId | null) => void;
}) {
  const {
    data: actors = [],
    isPending,
    isError,
    refetch,
  } = useQuery(actorsQuery);
  const label = actorId ? nameOf(actorId, "Selected actor") : "Everyone";
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button className="min-w-0 max-w-full" title={label}>
          <span className="truncate">Actor: {label}</span>
          <Chevron className="shrink-0" />
        </Button>
      </MenuTrigger>
      <MenuContent
        align="start"
        className="max-w-[min(22rem,calc(100vw-2rem))]"
      >
        <ActorChoices
          actors={actors}
          showHandles
          emptyLabel="Everyone"
          onChoose={onChoose}
        />
        {isPending && (
          <p className="px-2 py-1 text-ink-muted">Loading actors…</p>
        )}
        {isError && (
          <DropdownMenu.Item
            className={menuItem}
            onSelect={() => void refetch()}
          >
            Retry loading actors
          </DropdownMenu.Item>
        )}
      </MenuContent>
    </Menu>
  );
}

function KindFilter({
  kinds,
  onChoose,
}: {
  kinds: ActivityKind[];
  onChoose: (kinds: ActivityKind[]) => void;
}) {
  function toggle(kind: ActivityKind) {
    onChoose(
      kinds.includes(kind)
        ? kinds.filter((value) => value !== kind)
        : [...kinds, kind],
    );
  }
  const label =
    kinds.length === 0
      ? "All"
      : kinds.length === 1 && kinds[0]
        ? kindLabels[kinds[0]]
        : `${kinds.length} selected`;
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button>
          Kind: {label}
          <Chevron />
        </Button>
      </MenuTrigger>
      <MenuContent align="start">
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={kinds.length === 0}
          onSelect={() => onChoose([])}
        >
          <MenuItemCheck /> All
        </DropdownMenu.CheckboxItem>
        {ActivityKind.options.map((kind) => (
          <DropdownMenu.CheckboxItem
            key={kind}
            className={menuItem}
            checked={kinds.includes(kind)}
            onSelect={keepMenuOpen}
            onCheckedChange={() => toggle(kind)}
          >
            <MenuItemCheck /> {kindLabels[kind]}
          </DropdownMenu.CheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function TeamFilter({
  all,
  onChoose,
}: {
  all: boolean;
  onChoose: (all: boolean) => void;
}) {
  const label = (choice: boolean) => (choice ? "All" : "Joined");
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button>
          Teams: {label(all)}
          <Chevron />
        </Button>
      </MenuTrigger>
      <MenuContent align="start">
        {[false, true].map((choice) => (
          <DropdownMenu.CheckboxItem
            key={label(choice)}
            className={menuItem}
            checked={all === choice}
            onSelect={() => onChoose(choice)}
          >
            <MenuItemCheck /> {label(choice)}
          </DropdownMenu.CheckboxItem>
        ))}
      </MenuContent>
    </Menu>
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
