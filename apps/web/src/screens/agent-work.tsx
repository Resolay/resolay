import {
  type ActorId,
  type ListedTask,
  listTasksRoute,
  type SavedView,
  type TaskListPage,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import {
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Suspense, useId, useRef } from "react";
import { thisWeek } from "../activity.ts";
import * as queries from "../api.ts";
import { displayViews, teamLayouts } from "../display-options.ts";
import { projectKeysOf } from "../my-tasks.ts";
import type { AxisDays } from "../task-axis.ts";
import { taskRows } from "../task-list.ts";
import { useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";
import { Segments } from "../ui/display-menu.tsx";
import { Total } from "../ui/elapsed.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskAxis } from "../ui/task-axis.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";
import { useToday } from "../ui/when.tsx";
import { useSnoozed } from "./inbox.tsx";

type Scope = TaskListPage["view"] & { day: string | false };

async function heldTasks(
  holder: ActorId,
  pages: number,
  visit: string,
  blocked: boolean,
  signal: AbortSignal,
  scope?: Scope,
) {
  const tasks = new Map<ListedTask["id"], ListedTask>();
  const sort = "holderSince";
  const query = {
    holder,
    view: scope?.id,
    open: "true",
    sort,
    limit: 50,
    rowContext: "true",
    holderActivity: "true",
    ...(blocked && { blocked: "true" as const }),
  } as const;
  let nextCursor: string | null = null;
  for (let page = 0; page < pages; page++) {
    const cursor: string | undefined = nextCursor ?? undefined;
    const answer: TaskListPage = await queries.api.request(listTasksRoute, {
      query: { ...query, cursor },
      signal,
    });
    if (scope && answer.view?.version !== scope.version)
      throw new queries.ReloadNeeded();
    for (const task of answer.data) tasks.set(task.id, task);
    nextCursor = answer.nextCursor;
    if (!nextCursor) break;
  }
  return { tasks: [...tasks.values()], nextCursor, pages, visit };
}

type AgentTasks = Awaited<ReturnType<typeof heldTasks>>;

const agentTasksKey = (holder: ActorId, blocked: boolean, scope?: Scope) =>
  ["tasks", "agent-work", holder, blocked, scope] as const;

const unavailableView = (error: Error) =>
  !queries.networkFailures.has(error) &&
  (!isProblem(error) || error.status < 500);

function agentTasks(
  holder: ActorId,
  visit: string,
  former: boolean,
  blocked: boolean,
  scope?: Scope,
) {
  const queryKey = agentTasksKey(holder, blocked, scope);
  return queryOptions({
    queryKey,
    retry: (count, error) =>
      (!scope || !unavailableView(error)) && queries.shouldRetry(count, error),
    queryFn: async ({ client, signal }) => {
      const cached = client.getQueryData<AgentTasks>(queryKey);
      const pages = cached?.pages ?? 1;
      try {
        return await heldTasks(holder, pages, visit, blocked, signal, scope);
      } catch (error) {
        if (
          scope &&
          (error instanceof queries.ReloadNeeded ||
            isProblem(error, "validation"))
        )
          void client.invalidateQueries(queries.viewQuery(scope.id), {
            cancelRefetch: false,
          });
        throw error;
      }
    },
    enabled: ({ state: { data } }) =>
      blocked || !former || data?.visit !== visit || data.tasks.length > 0,
    refetchOnMount: former ? "always" : true,
  });
}

export function AgentWorkScreen() {
  const online = useOnline();
  const search = useSearch({ from: "/app/agents" });
  const { agent, ...allAgents } = search;
  const { blocked, ...unblocked } = search;
  const { view, ...unfiltered } = search;
  const key = JSON.stringify([agent, blocked, view]);
  const { timeline, ...list } = search;
  const navigate = useNavigate({ from: "/agents" });
  const choose = (days?: AxisDays) =>
    void navigate({ search: days ? { ...list, timeline: days } : list });
  const { data } = useQuery(queries.everyActorQuery);
  const selected = data?.find((a) => a.kind === "agent" && a.id === agent);
  const title = selected?.displayName ?? "Agents";
  const saved = useQuery({
    ...queries.viewQuery(view ?? ""),
    enabled: online && !!view,
  });
  const found = saved.isSuccess && saved.data?.id === view ? saved.data : null;
  const teams = useQuery({ ...queries.projectsQuery, enabled: false }).data;
  const team = teams?.find(({ id }) => id === found?.teamId);
  const across = view !== undefined && " · All visible teams";
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2">
        <Segments
          label="Layout"
          value={timeline ? "timeline" : "list"}
          choices={teamLayouts.filter(({ value }) => value !== "board")}
          onChoose={(layout) =>
            choose(layout === "timeline" ? (timeline ?? 7) : undefined)
          }
        >
          <h1 className="text-base font-semibold wrap-anywhere">{title}</h1>
        </Segments>
        {view !== undefined && (
          <div className="flex min-w-0 items-baseline gap-x-2 text-sm wrap-anywhere [&>a]:shrink-0 [&>a]:underline">
            {online && found && !found.missing.length && (
              <h2 className="font-medium">
                {team && `${team.key} · `}
                {found.name} · Open agent tasks
              </h2>
            )}
            <Link to="/agents" search={unfiltered}>
              Clear view
            </Link>
          </div>
        )}
        {blocked && (
          <p className="text-sm text-ink-muted [&_a]:underline">
            Only blocked tasks ·{" "}
            <Link to="/agents" search={unblocked}>
              Show all
            </Link>
          </p>
        )}
        <nav
          aria-label="Agent pages"
          className="flex flex-wrap gap-x-4 gap-y-1 sm:ml-auto sm:justify-end [&>a]:underline"
        >
          {agent && (
            <Link to="/agents" search={allAgents}>
              All agents
            </Link>
          )}
          {selected && (
            <Link
              to="/activity"
              search={{ teams: "all", kind: "status", actor: selected.id }}
              className="text-sm text-ink-muted underline"
            >
              {across
                ? `Status changes${across}`
                : "Status changes across teams"}
            </Link>
          )}
          {(!agent || selected) && (
            <Link
              to="/activity"
              search={{
                ...thisWeek,
                ...(selected && { outcome: "completed", by: selected.id }),
              }}
            >
              This week{across}
            </Link>
          )}
        </nav>
      </header>
      <Suspense fallback={<LoadingRows />}>
        {online ? (
          <AgentGroups
            key={key}
            choose={choose}
            found={saved.isPending ? undefined : found}
          />
        ) : (
          <EmptyState title="Not available offline" />
        )}
      </Suspense>
    </div>
  );
}

function AgentGroups({
  choose,
  found,
}: {
  choose: (days?: AxisDays) => void;
  found: SavedView | null | undefined;
}) {
  const search = useSearch({ from: "/app/agents" });
  const { agent: only, blocked = false, view, timeline } = search;
  const scoped = view !== undefined;
  const today = useToday(found?.timeZone);
  const scope =
    found && !found.missing.length
      ? {
          id: found.id,
          version: found.version,
          day: found.filter.some(({ field }) => field === "due") && today,
        }
      : undefined;
  const actors = useSuspenseQuery(queries.everyActorQuery).data;
  const projects = useSuspenseQuery(queries.projectsQuery).data;
  const me = useSuspenseQuery(queries.meQuery).data.id;
  const agents = actors
    .filter(({ kind, id }) => kind === "agent" && (!only || id === only))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const { byTask, problem } = useAgentMentions();
  const visit = useId();
  const client = useQueryClient();
  const results = useQueries({
    queries:
      scoped && !scope
        ? []
        : agents.map(({ id, deactivatedAt }) =>
            agentTasks(id, visit, Boolean(deactivatedAt), blocked, scope),
          ),
  });
  const waiting = useQuery({
    queryKey: ["tasks", "agent-work", "waiting"],
    queryFn: ({ signal }) =>
      queries.api.requestAll(listTasksRoute, {
        query: { holder: "me", waiting: "true", open: "true", limit: 200 },
        signal,
      }),
  });
  const snoozed = useSnoozed(true);
  const awake = waiting.data?.filter(({ id }) => !snoozed.get(id)) ?? [];
  const starts = awake.flatMap(({ waitingSince }) => waitingSince ?? []);
  const oldest = starts.length === awake.length ? starts.sort()[0] : undefined;
  const shown = results.flatMap(({ data }) => data?.tasks ?? []);
  const keys = projectKeysOf(shown, projects);
  const statusQueries = useQueries({
    queries: keys.map(queries.statusesQuery),
  });
  useQueries({ queries: keys.map(queries.labelsQuery) });
  const statuses = statusQueries.flatMap(({ data }) => data ?? []);
  const failedStatuses = statusQueries.filter(
    ({ error }) => error && !queries.networkFailures.has(error),
  );
  const ready = useRef(false);
  if (view && found === undefined) return <LoadingRows />;
  if (only && !agents.length && (!scoped || scope))
    return <EmptyState title="Agent not found" />;
  const pendingStatuses = statusQueries.flatMap((q, index) =>
    q.isPending && !q.failureCount ? [keys[index]] : [],
  );
  const waitsFor = (tasks: ListedTask[]) =>
    projectKeysOf(tasks, projects).some((key) => pendingStatuses.includes(key));
  const pending = results.findIndex(
    (q) => !ready.current && (q.isPending || waitsFor(q.data?.tasks ?? [])),
  );
  ready.current ||= pending < 0;
  const prefix = ready.current ? agents : agents.slice(0, pending);
  const unavailable =
    scoped &&
    (!scope || results.some(({ error }) => error && unavailableView(error)));
  const across = scoped && " · All visible teams";
  const none = scoped
    ? unavailable
      ? "View unavailable"
      : "No agent tasks in this view"
    : blocked
      ? "No blocked tasks"
      : "No visible open tasks";
  const idle: React.ReactNode[] = [];
  const groups = prefix.flatMap((agent, index) => {
    const result = results[index];
    if (!result || result.isPending) return [];
    const { id, displayName, handle, deactivatedAt } = agent;
    const duplicate = agents.some(
      (other) => other.id !== id && other.displayName === displayName,
    );
    const label = deactivatedAt ? `${displayName} (deactivated)` : displayName;
    const name = duplicate ? `${label} @${handle}` : label;
    const link = (
      <Link
        key={id}
        to="/agents"
        search={{ ...search, agent: id }}
        className="underline"
      >
        {name}
      </Link>
    );
    const tasks = result.data?.tasks ?? [];
    if (result.isSuccess && !tasks.length) {
      if (!scoped && !deactivatedAt && !only && !blocked)
        idle.push(idle.length ? ", " : "", link);
      return [];
    }
    const more = result.data?.nextCursor;
    const count = more ? `${tasks.length}+` : tasks.length;
    const load = () => {
      if (!result.isError && result.data) {
        client.setQueryData<AgentTasks>(
          agentTasksKey(id, blocked, scope),
          (data) => data && { ...data, pages: data.pages + 1 },
        );
      }
      void result.refetch();
    };
    return [
      {
        key: id,
        heading: { kind: "agent" as const, label, link: only ? name : link },
        count: result.isSuccess ? count : "",
        accessibleName: result.isSuccess
          ? `${name}, ${more ? `at least ${tasks.length}` : tasks.length} visible open ${tasks.length === 1 ? "task" : "tasks"}`
          : name,
        rows: taskRows(tasks, statuses, me).map((row) => ({
          ...row,
          mention: byTask.get(row.task.id),
        })),
        footer: (result.isError || more) && (
          <div key={id} className="mt-2 flex gap-2 text-sm">
            {result.isError && "Could not load tasks"}
            <Button disabled={result.isFetching} onClick={load}>
              {result.isError ? "Retry" : "Show more"}
            </Button>
          </div>
        ),
      },
    ];
  });
  const Rows = timeline ? TaskAxis : TaskList;
  return (
    <>
      {waiting.isSuccess && waiting.data.length === 0 ? (
        <p className="mx-2 mt-2 text-sm text-ink-muted">
          Nothing is waiting for you{across}
        </p>
      ) : (
        <Link
          to="/my-tasks/assigned"
          hash="waiting"
          className="mx-2 mt-2 inline-block text-sm text-ink-muted underline"
        >
          Waiting for you
          {waiting.isSuccess && ` · ${awake.length}`}
          {waiting.isSuccess && oldest && (
            <>
              {" · oldest "}
              <Total past={0} since={oldest} />
            </>
          )}
          {across}
        </Link>
      )}
      {problem}
      {failedStatuses.length > 0 && (
        <div role="alert" className="mx-2 mt-2 flex gap-2 text-sm">
          Could not load team statuses
          <Button
            onClick={() =>
              failedStatuses.forEach((query) => void query.refetch())
            }
          >
            Retry
          </Button>
        </div>
      )}
      <Rows
        onList={() => choose()}
        {...(timeline && { byAgent: { days: timeline, onChoose: choose } })}
        key={JSON.stringify([scope, unavailable])}
        groups={unavailable ? [] : groups}
        presentation={{
          fields: { ...displayViews.myTasks.builtIn, fieldTimeInStatus: false },
          statusInHeading: false,
          holder: "group",
        }}
        empty={ready.current && !idle.length && <EmptyState title={none} />}
      />
      {!ready.current && <LoadingRows />}
      {ready.current && idle.length > 0 && (
        <p className="mt-6 px-2 text-sm wrap-anywhere text-ink-muted">
          No visible open tasks: {idle}
        </p>
      )}
    </>
  );
}
