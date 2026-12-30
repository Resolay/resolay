import {
  listLabelsRoute,
  listOutcomesRoute,
  listProjectsRoute,
  listTasksRoute,
  type Project,
  type ProjectKey,
  previewWorkspaceViewRoute,
  type StatusType,
  type WorkspaceViewFilter,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  type UseQueryResult,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  useContext,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  everyActorQuery,
  meQuery,
  networkFailures,
  ReloadNeeded,
  workspaceReads,
  workspaceStatusesQuery,
  workspaceTaskReads,
} from "../api.ts";
import { displayViews } from "../display-options.ts";
import {
  workspaceFields,
  workspaceFilterControls,
  workspaceFilterFromAddress,
  workspaceFilterOf,
} from "../saved-view.ts";
import { useCommandHost, useComposeProject } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import type { FilterKey, TaskFilters } from "../task-filters.ts";
import { statusTypeGroups, taskRows, uniqueById } from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { isClosed } from "../ui/elapsed.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { FormAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskFilterChips, TaskFilterMenu } from "../ui/task-filters.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { onConnectivityChange } from "../ui/use-online.ts";
import { UndoNotice } from "./inbox.tsx";

export type WorkspaceSearch = {
  layout?: "list" | undefined;
  group?: "team" | undefined;
  filter?: unknown;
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
      {online ? (
        <ReadableTasks search={search} />
      ) : (
        <>
          <WorkspaceHeader search={search} />
          <EmptyState title="Connect to use workspace views." />
        </>
      )}
    </div>
  );
}

function WorkspaceHeader({
  search,
  controls,
}: {
  search: WorkspaceSearch;
  controls?: ReactNode;
}) {
  return (
    <ListHeader
      title="All teams"
      note={null}
      controls={controls}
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
  );
}

const refusedReads = new WeakMap<object, number>();
const continuationErrors = new WeakSet<Error>();

function blocksRead({
  data,
  dataUpdatedAt,
  error,
  isError,
}: UseQueryResult<object>) {
  if (!isError) return false;
  if (!data) return true;
  const temporary =
    networkFailures.has(error) ||
    continuationErrors.has(error) ||
    (isProblem(error) && error.status >= 500);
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
  const blocked = blocksRead(teams);
  if (blocked || !teams.data || !teams.isFetchedAfterMount)
    return (
      <>
        <WorkspaceHeader search={search} />
        {blocked ? (
          <LoadError error={teams.error} onRetry={() => void teams.refetch()} />
        ) : (
          <LoadingRows />
        )}
      </>
    );
  const access = teams.data
    .map(
      ({ id, key, myRole, visibility }) =>
        `${id}:${key}:${myRole}:${visibility}`,
    )
    .join(",");
  return <WorkspaceFilters key={access} teams={teams.data} search={search} />;
}

function WorkspaceFilters({
  teams,
  search,
}: {
  teams: Project[];
  search: WorkspaceSearch;
}) {
  const scope = useId();
  const navigate = useNavigate();
  const filter = workspaceFilterFromAddress(search.filter);
  const filters = workspaceFilterControls(filter ?? []);
  const [labelTeams, setLabelTeams] = useState<ProjectKey[]>();
  const [readProjects, setReadProjects] = useState(false);
  const picked = filters.team ?? [];
  const excluded = filters.not.includes("team");
  const allowed = teams.filter(
    ({ id }) => !picked.length || picked.includes(id) !== excluded,
  );
  const resolveLabels = filters.label.some((id) => id !== "none");
  const { data: people } = useQuery(everyActorQuery);
  const projectLists = useQueries({
    queries: [false, true].map((archived) => ({
      queryKey: ["outcomes", "workspace-views", scope, archived],
      enabled: readProjects || !!filters.project.length,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        workspaceReads.requestAll(listOutcomesRoute, {
          query: { limit: 200, archived: archived ? "true" : "false" },
          signal,
        }),
    })),
  });
  const labelLists = useQueries({
    queries: [
      undefined,
      ...allowed.filter(
        ({ key }) =>
          resolveLabels || (picked.length > 0 && labelTeams?.includes(key)),
      ),
    ].map((team) => ({
      queryKey: ["labels", "workspace-views", scope, team?.key],
      enabled: resolveLabels || !!labelTeams,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        workspaceReads
          .requestAll(listLabelsRoute, {
            query: { project: team?.key, limit: 200 },
            signal,
          })
          .then((labels) =>
            labels
              .filter(({ projectId }) => projectId === (team?.id ?? null))
              .map(
                ({ id, name }) =>
                  [id, team ? `${team.key} / ${name}` : name] as const,
              ),
          ),
    })),
  });
  const choices = {
    team: teams.map(({ id, name }) => [id, name] as const),
    statusType: statusTypeGroups.map(
      ({ type, label }) => [type, label] as const,
    ),
    label: [
      ...new Map(
        labelLists.flatMap((query) => (query.isSuccess ? query.data : [])),
      ),
    ],
    project: projectLists.flatMap((query) =>
      query.isSuccess
        ? query.data.map(({ id, name }) => [id, name] as const)
        : [],
    ),
  };
  const onChange = (next: TaskFilters) => {
    const filter = workspaceFilterOf(next);
    void navigate({
      to: "/views",
      search: { ...search, filter: filter.length ? filter : undefined },
      resetScroll: false,
    });
  };
  const onFieldOpen = (field: FilterKey) => {
    if (field === "label")
      setLabelTeams(picked.length ? allowed.map(({ key }) => key) : []);
    if (field === "project") setReadProjects(true);
  };
  const props = {
    filters,
    choices,
    onChange,
    availableFields: workspaceFields,
  };
  return (
    <>
      <WorkspaceHeader
        search={search}
        controls={
          <TaskFilterMenu
            {...props}
            choices={
              picked.length
                ? choices
                : {
                    ...choices,
                    label: labelLists[0]?.isSuccess ? labelLists[0].data : [],
                  }
            }
            members={people ?? []}
            onFieldOpen={onFieldOpen}
            saved
          />
        }
      />
      <TaskFilterChips
        {...props}
        count={undefined}
        pendingNames={{
          label: labelLists.some((query) => !query.isSuccess),
          project: projectLists.some((query) => !query.isSuccess),
        }}
      />
      {!filter && (
        <FormAlert>This link has a filter that does not work here.</FormAlert>
      )}
      <WorkspaceTasks
        key={JSON.stringify(filter ?? [])}
        teams={teams}
        search={search}
        filter={filter ?? []}
      />
    </>
  );
}

const unknownAnswer = (error: unknown) =>
  error instanceof ReloadNeeded ||
  error instanceof SyntaxError ||
  (isProblem(error) && error.status === 422);

function useColumn(
  scope: string,
  filter: WorkspaceViewFilter,
  enabled: boolean,
  statusType?: StatusType,
) {
  return useInfiniteQuery({
    queryKey: ["tasks", "workspace-views", scope, statusType],
    enabled,
    gcTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam: cursor, signal }) => {
      const query = {
        statusType,
        limit: 50,
        cursor,
        sort: statusType && isClosed(statusType) ? "-finishedAt" : "priority",
      } as const;
      const read = filter.length
        ? workspaceTaskReads.request(previewWorkspaceViewRoute, {
            body: {
              ...query,
              filter,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
            signal,
          })
        : workspaceTaskReads.request(listTasksRoute, { query, signal });
      return read.catch((error: unknown) => {
        if (
          cursor &&
          isProblem(error) &&
          (error.status === 400 || error.status === 429)
        )
          continuationErrors.add(error);
        throw error;
      });
    },
    retry: (failures, error) =>
      failures < 3 &&
      !unknownAnswer(error) &&
      !(isProblem(error) && error.status < 500),
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
  });
}

function WorkspaceTasks({
  search,
  teams,
  filter,
}: {
  search: WorkspaceSearch;
  teams: Project[];
  filter: WorkspaceViewFilter;
}) {
  const scope = useId();
  const byTeam = search.group === "team";
  const columns = {
    triage: useColumn(scope, filter, !byTeam, "triage"),
    backlog: useColumn(scope, filter, !byTeam, "backlog"),
    unstarted: useColumn(scope, filter, !byTeam, "unstarted"),
    started: useColumn(scope, filter, !byTeam, "started"),
    completed: useColumn(scope, filter, !byTeam, "completed"),
    canceled: useColumn(scope, filter, !byTeam, "canceled"),
  };
  const teamStream = useColumn(scope, filter, byTeam);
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
      <>
        <Button
          aria-disabled={stream.isFetchingNextPage}
          className="aria-disabled:opacity-50"
          onClick={async () => {
            if (stream.isFetchingNextPage) return;
            const before = stream.data?.pages ?? [];
            const result = await stream.fetchNextPage({ cancelRefetch: true });
            if (!result.isSuccess) return;
            setAdded(
              result.data.pages[before.length]?.data.find(
                ({ id, projectId }) =>
                  teams.some(({ id }) => id === projectId) &&
                  !before.some(({ data }) =>
                    data.some((task) => task.id === id),
                  ),
              )?.id,
            );
          }}
        >
          Load more{label && ` in ${label}`}
        </Button>
        {stream.isFetchNextPageError && (
          <FormAlert>Could not load more tasks.</FormAlert>
        )}
      </>
    );
  const [failure] = [...streams, ...statuses].filter(blocksRead);
  if (failure)
    return (
      <LoadError
        error={
          unknownAnswer(failure.error) ? new ReloadNeeded() : failure.error
        }
        onRetry={() => void failure.refetch()}
      />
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
