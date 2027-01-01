import {
  type ActorId,
  type AgentTasksPage,
  type ListedTask,
  listAgentTasksRoute,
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
import { Suspense, useId, useRef, useState, useSyncExternalStore } from "react";
import { thisWeek } from "../activity.ts";
import * as queries from "../api.ts";
import { displayViews, teamLayouts } from "../display-options.ts";
import { partitionAgentRows } from "../elapsed.ts";
import { projectKeysOf } from "../my-tasks.ts";
import type { AxisDays } from "../task-axis.ts";
import { taskRows } from "../task-list.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";
import { Segments } from "../ui/display-menu.tsx";
import { Total } from "../ui/elapsed.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskAxis } from "../ui/task-axis.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";
import { everyTenSeconds, useToday } from "../ui/when.tsx";
import { useSnoozed } from "./inbox.tsx";

const agentScopes = [
  { value: "mine", label: "My agents" },
  { value: "all", label: "All agents" },
] as const;

type AgentScope = (typeof agentScopes)[number]["value"];

type Scope = TaskListPage["view"] & { day: string | false };

type HeldQuery = NonNullable<
  Parameters<typeof queries.api.request<typeof listTasksRoute>>[1]
>["query"];

const pending = new Map<
  string,
  { signals: AbortSignal[]; read: ReturnType<typeof readBatch> }
>();

async function readBatch(
  key: string,
  { blocked, view }: NonNullable<HeldQuery>,
  signals: AbortSignal[],
) {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  pending.delete(key);
  const live = signals.filter((signal) => !signal.aborted);
  if (live.length < 2) return;
  const controller = new AbortController();
  const cancel = () => {
    if (live.every((signal) => signal.aborted)) controller.abort();
  };
  for (const signal of live)
    signal.addEventListener("abort", cancel, { signal: controller.signal });
  const groups = new Map<ActorId, AgentTasksPage["data"][number]>();
  let applied: TaskListPage["view"];
  let after: ActorId | undefined;
  try {
    do {
      const page: AgentTasksPage = await queries.api.request(
        listAgentTasksRoute,
        {
          query: { after, view, blocked },
          signal: controller.signal,
        },
      );
      if (after && applied?.version !== page.view?.version)
        throw new queries.ReloadNeeded();
      applied = page.view;
      for (const group of page.data) groups.set(group.agentId, group);
      after = page.nextAgent ?? undefined;
    } while (after);
    return { groups, view: applied };
  } finally {
    controller.abort();
  }
}

async function firstPage(
  holder: ActorId,
  query: NonNullable<HeldQuery>,
  signal: AbortSignal,
) {
  const key = `${query.blocked}/${query.view}`;
  let batch = pending.get(key);
  if (!batch) {
    const signals: AbortSignal[] = [];
    batch = { signals, read: readBatch(key, query, signals) };
    pending.set(key, batch);
  }
  batch.signals.push(signal);
  const answer = await batch.read;
  signal.throwIfAborted();
  if (!answer) return queries.api.request(listTasksRoute, { query, signal });
  return {
    data: [],
    nextCursor: null,
    ...answer.groups.get(holder),
    view: answer.view,
  };
}

async function heldTasks(
  holder: ActorId,
  pages: number,
  visit: string,
  blocked: boolean,
  signal: AbortSignal,
  scope?: Scope,
) {
  const tasks = new Map<ListedTask["id"], ListedTask>();
  const sort = "statusHolderSince";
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
    const answer: TaskListPage =
      page === 0
        ? await firstPage(holder, query, signal)
        : await queries.api.request(listTasksRoute, {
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
  const me = useQuery(queries.meQuery).data?.id;
  const ownsAgent = Boolean(
    me &&
      data?.some(
        (a) => a.kind === "agent" && !a.deactivatedAt && a.ownerId === me,
      ),
  );
  const activeScope: AgentScope =
    search.scope ?? (ownsAgent && view === undefined ? "mine" : "all");
  const chooseScope = (next: AgentScope) => {
    if (search.scope === next) return;
    void navigate({ search: { ...search, scope: next } });
  };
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
  if (online && view && saved.isPending) return null;
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 px-2">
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
        {!agent && (data || search.scope) && (
          <Segments
            label="Agents shown"
            value={activeScope}
            choices={agentScopes}
            onChoose={chooseScope}
          />
        )}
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
            <Link
              to="/agents"
              search={{ ...allAgents, ...(ownsAgent && { scope: "all" }) }}
            >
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
      {selected?.ownerId && (
        <p className="mt-1 px-2 text-sm wrap-anywhere text-ink-muted">
          @{selected.handle} · Owner: <ActorName id={selected.ownerId} />
        </p>
      )}
      <Suspense fallback={null}>
        {online ? (
          <AgentGroups key={key} choose={choose} found={found} />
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
  found: SavedView | null;
}) {
  const search = useSearch({ from: "/app/agents" });
  const { agent: only, blocked = false, view, timeline } = search;
  const scoped = view !== undefined;
  const today = useToday(found?.timeZone);
  const now = useSyncExternalStore(
    everyTenSeconds,
    () => Math.floor(Date.now() / 60_000) * 60_000,
  );
  const [expandedDormant, setExpandedDormant] = useState<ReadonlySet<ActorId>>(
    () => new Set(),
  );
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
  const ownsAgent = actors.some(
    (a) => a.kind === "agent" && !a.deactivatedAt && a.ownerId === me,
  );
  const activeScope: AgentScope =
    search.scope ?? (ownsAgent && view === undefined ? "mine" : "all");
  const agents = actors
    .filter(
      ({ kind, id, ownerId }) =>
        kind === "agent" &&
        (only ? id === only : activeScope === "all" || ownerId === me),
    )
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const { byTask, problem, isPending: mentionsPending } = useAgentMentions();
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
  if (only && !agents.length && (!scoped || scope))
    return <EmptyState title="Agent not found" />;
  ready.current ||=
    !results.some((q) => q.isPending) &&
    !statusQueries.some((q) => q.isPending && !q.failureCount) &&
    (!shown.length || !mentionsPending);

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
      : !only && activeScope === "mine" && !agents.length
        ? "You own no agents"
        : "No visible open tasks";
  const idle: React.ReactNode[] = [];
  const groups = (ready.current ? agents : []).flatMap((agent, index) => {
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
      if (result.isFetching) return;
      if (!result.isError && result.data) {
        client.setQueryData<AgentTasks>(
          agentTasksKey(id, blocked, scope),
          (data) => data && { ...data, pages: data.pages + 1 },
        );
      }
      void result.refetch();
    };
    const allRows = taskRows(tasks, statuses, me).map((row) => ({
      ...row,
      mention: byTask.get(row.task.id),
    }));
    const { shown: activeRows, dormant } = partitionAgentRows(allRows, now);
    const showDormant = expandedDormant.has(id);
    const toggleDormant = () =>
      setExpandedDormant((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    return [
      {
        key: id,
        heading: { kind: "agent" as const, label, link: only ? name : link },
        count: result.isSuccess ? count : "",
        accessibleName: result.isSuccess
          ? `${name}, ${more ? `at least ${tasks.length}` : tasks.length} visible open ${tasks.length === 1 ? "task" : "tasks"}`
          : name,
        rows: showDormant ? [...activeRows, ...dormant] : activeRows,
        footer: (dormant.length > 0 || result.isError || more) && (
          <div
            key={id}
            className="mt-2 flex flex-wrap items-center gap-2 text-sm"
          >
            {dormant.length > 0 && (
              <Button
                variant="ghost"
                aria-expanded={showDormant}
                onClick={toggleDormant}
                className="h-auto min-h-8 px-2 py-1 text-left text-xs"
              >
                {dormant.length} {dormant.length === 1 ? "task" : "tasks"}{" "}
                silent for more than 7 days
              </Button>
            )}
            {result.isError && "Could not load tasks"}
            {(result.isError || more) && (
              <Button
                aria-disabled={result.isFetching}
                className="aria-disabled:opacity-50"
                onClick={load}
              >
                {result.isError ? "Retry" : "Show more"}
              </Button>
            )}
          </div>
        ),
      },
    ];
  });
  const Rows = timeline ? TaskAxis : TaskList;
  const waitingLine = "mx-2 mt-2 min-h-10 text-sm text-ink-muted sm:min-h-5";
  return (
    <>
      {waiting.isPending ? (
        <div className={waitingLine} />
      ) : waiting.isSuccess && waiting.data.length === 0 ? (
        <p className={waitingLine}>Nothing is waiting for you{across}</p>
      ) : (
        <Link
          to="/my-tasks/assigned"
          hash="waiting"
          className={`${waitingLine} block w-fit underline`}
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
      {ready.current && problem}
      {ready.current && failedStatuses.length > 0 && (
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
      {idle.length > 0 && (
        <p className="mt-6 px-2 text-sm wrap-anywhere text-ink-muted">
          No visible open tasks: {idle}
        </p>
      )}
    </>
  );
}
