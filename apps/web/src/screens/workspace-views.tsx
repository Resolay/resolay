import {
  listProjectsRoute,
  listTasksRoute,
  type Project,
  type StatusType,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type UseQueryResult,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  useContext,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  meQuery,
  networkFailures,
  workspaceReads,
  workspaceStatusesQuery,
} from "../api.ts";
import { displayViews } from "../display-options.ts";
import { useCommandHost, useComposeProject } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import { statusTypeGroups, taskRows, uniqueById } from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { isClosed } from "../ui/elapsed.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { onConnectivityChange } from "../ui/use-online.ts";
import { UndoNotice } from "./inbox.tsx";

export type WorkspaceSearch = {
  layout?: "list" | undefined;
  group?: "team" | undefined;
};

const viewChoices =
  "flex min-w-0 items-center gap-1 rounded-md border border-line bg-surface p-0.5";

function viewLink(label: string, search: WorkspaceSearch) {
  return (
    <Link
      to="/views"
      className={headerLink}
      search={search}
      activeOptions={{ exact: true }}
    >
      {label}
    </Link>
  );
}

export function WorkspaceViews({ search }: { search: WorkspaceSearch }) {
  const online = useSyncExternalStore(
    onConnectivityChange,
    () => navigator.onLine,
  );
  useComposeProject(undefined, { chooseTeam: true });
  return (
    <div className="min-w-0 px-2 py-6 md:px-4">
      <ListHeader
        title="All teams"
        note={null}
        controls={null}
        links={
          <>
            <fieldset aria-label="Layout" className={viewChoices}>
              {viewLink("List", { ...search, layout: "list" })}
              {viewLink("Board", { ...search, layout: undefined })}
            </fieldset>
            <fieldset aria-label="Group by" className={viewChoices}>
              <span
                aria-hidden="true"
                className="px-1.5 text-[13px] text-ink-muted"
              >
                Group by
              </span>
              {viewLink("Status type", { ...search, group: undefined })}
              {viewLink("Team", { ...search, group: "team" })}
            </fieldset>
          </>
        }
      />
      {online ? (
        <ReadableTasks search={search} />
      ) : (
        <EmptyState title="Connect to use workspace views." />
      )}
    </div>
  );
}

const refusedReads = new WeakMap<object, number>();

function blocksRead({
  data,
  dataUpdatedAt,
  error,
  isError,
}: UseQueryResult<object>) {
  if (!isError) return false;
  if (!data) return true;
  const temporary =
    networkFailures.has(error) || (isProblem(error) && error.status >= 500);
  if (!temporary) refusedReads.set(data, dataUpdatedAt);
  return refusedReads.get(data) === dataUpdatedAt;
}

function ReadableTasks({ search }: { search: WorkspaceSearch }) {
  const teams = useQuery({
    queryKey: ["projects", "workspace-views"],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      workspaceReads.requestAll(listProjectsRoute, {
        query: { limit: 200 },
        signal,
      }),
    refetchInterval: 30_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
  if (blocksRead(teams))
    return (
      <LoadError error={teams.error} onRetry={() => void teams.refetch()} />
    );
  if (!teams.data || !teams.isFetchedAfterMount) return <LoadingRows />;
  const access = teams.data
    .map(
      ({ id, key, myRole, visibility }) =>
        `${id}:${key}:${myRole}:${visibility}`,
    )
    .join(",");
  return <WorkspaceTasks key={access} teams={teams.data} search={search} />;
}

function useColumn(scope: string, enabled: boolean, statusType?: StatusType) {
  return useInfiniteQuery({
    queryKey: ["tasks", "workspace-views", scope, statusType],
    enabled,
    gcTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam: cursor, signal }) =>
      workspaceReads.request(listTasksRoute, {
        query: {
          statusType,
          limit: 50,
          cursor,
          sort: statusType && isClosed(statusType) ? "-finishedAt" : "priority",
        },
        signal,
      }),
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
  });
}

function WorkspaceTasks({
  search,
  teams,
}: {
  search: WorkspaceSearch;
  teams: Project[];
}) {
  const scope = useId();
  const byTeam = search.group === "team";
  const columns = {
    triage: useColumn(scope, !byTeam, "triage"),
    backlog: useColumn(scope, !byTeam, "backlog"),
    unstarted: useColumn(scope, !byTeam, "unstarted"),
    started: useColumn(scope, !byTeam, "started"),
    completed: useColumn(scope, !byTeam, "completed"),
    canceled: useColumn(scope, !byTeam, "canceled"),
  };
  const teamStream = useColumn(scope, byTeam);
  const streams = byTeam ? [teamStream] : Object.values(columns);
  const { data: me } = useQuery(meQuery);
  const tasks = uniqueById(
    streams.flatMap(
      (stream) => stream.data?.pages.flatMap(({ data }) => data) ?? [],
    ),
  );
  const represented = teams.filter(({ id }) =>
    tasks.some(({ projectId }) => id === projectId),
  );
  const statuses = useQueries({
    queries: represented.map(({ key }) => workspaceStatusesQuery(scope)(key)),
  });
  const rows = taskRows(
    tasks.filter(({ projectId }) =>
      represented.some(({ id }) => id === projectId),
    ),
    statuses.flatMap(({ data }) => data ?? []),
    me?.id,
  );
  const { announce } = useCommandHost();
  const undo = useContext(UndoNotice);
  const forget = useEffectEvent(() => undo?.forgetScope(scope));
  useLayoutEffect(() => () => forget(), []);
  const [added, setAdded] = useState<string>();
  useLayoutEffect(() => {
    const row = rows.find(({ task }) => task.id === added);
    const link =
      row && document.querySelector<HTMLElement>(`[data-row="${row.task.id}"]`);
    if (!row || !link) return;
    link.focus();
    announce(
      `${represented.find(({ id }) => id === row.task.projectId)?.name}, ${row.status?.name}. ${rows.filter(({ status }) => byTeam || status?.type === row.status?.type).length} tasks loaded.`,
    );
    setAdded(undefined);
  });
  const more = (stream: typeof teamStream, label?: string) =>
    stream.hasNextPage && (
      <Button
        disabled={stream.isFetching}
        onClick={async () => {
          const { data } = await stream.fetchNextPage();
          setAdded(
            data?.pages[stream.data?.pages.length ?? 0]?.data.find(
              ({ projectId }) => teams.some(({ id }) => id === projectId),
            )?.id,
          );
        }}
      >
        Load more{label && ` in ${label}`}
      </Button>
    );
  const [failure] = [...streams, ...statuses].filter(blocksRead);
  if (failure)
    return (
      <LoadError error={failure.error} onRetry={() => void failure.refetch()} />
    );
  if ([...streams, ...statuses].some(({ isPending }) => isPending))
    return <LoadingRows />;
  const View = search.layout === "list" ? TaskList : TaskBoard;
  const groups = byTeam
    ? represented
        .toSorted((a, b) => a.key.localeCompare(b.key))
        .map(({ id, key, name }) => {
          const shown = rows.filter(({ task }) => task.projectId === id);
          return {
            key,
            heading: { kind: "text", label: `${key} · ${name}` } as const,
            rows: shown,
            count: teamStream.hasNextPage
              ? `Loaded ${shown.length}`
              : shown.length,
          };
        })
    : Object.keys(columns)
        .flatMap((key) => statusTypeGroups.filter(({ type }) => type === key))
        .map(({ type, label }) => {
          const stream = columns[type];
          const shown = rows.filter(({ status }) => status?.type === type);
          return {
            key: type,
            heading: { kind: "statusType", type, label } as const,
            rows: shown,
            count: stream.hasNextPage ? `${shown.length}+` : shown.length,
            footer: more(stream, label),
          };
        })
        .filter(({ key, rows }) => key !== "triage" || rows.length > 0);
  return (
    <>
      <View
        groups={groups}
        presentation={{
          fields: {
            ...displayViews.allTasks.builtIn,
            fieldLabels: false,
            fieldAssignee: false,
          },
          statusInHeading: true,
          holder: "name",
          workspace: { teams, scope },
        }}
      />
      {byTeam && more(teamStream)}
      {!rows.length && <EmptyState title="No tasks match" />}
    </>
  );
}
