import {
  type ActorId,
  type ListedTask,
  listTasksRoute,
  type TaskListPage,
} from "@resolay/schema";
import {
  queryOptions,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Suspense, useId, useRef } from "react";
import * as queries from "../api.ts";
import { displayViews } from "../display-options.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { taskRows } from "../task-list.ts";
import { useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";
import { Chevron } from "../ui/chevron.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { forgetClosures, RecentClosures } from "../ui/recent-closures.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";
import { useSnoozed } from "./inbox.tsx";

async function heldTasks(
  holder: ActorId,
  pages: number,
  visit: string,
  blocked: boolean,
  signal: AbortSignal,
) {
  const tasks = new Map<ListedTask["id"], ListedTask>();
  const sort = "holderSince";
  const query = {
    holder,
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
    for (const task of answer.data) tasks.set(task.id, task);
    nextCursor = answer.nextCursor;
    if (!nextCursor) break;
  }
  return { tasks: [...tasks.values()], nextCursor, pages, visit };
}

type AgentTasks = Awaited<ReturnType<typeof heldTasks>>;

const agentTasksKey = (holder: ActorId, blocked: boolean) =>
  ["tasks", "agent-work", holder, blocked] as const;

function agentTasks(
  holder: ActorId,
  visit: string,
  former: boolean,
  blocked: boolean,
) {
  const queryKey = agentTasksKey(holder, blocked);
  return queryOptions({
    queryKey,
    queryFn: ({ client, signal }) => {
      const cached = client.getQueryData<AgentTasks>(queryKey);
      return heldTasks(holder, cached?.pages ?? 1, visit, blocked, signal);
    },
    enabled: ({ state: { data } }) =>
      blocked || !former || data?.visit !== visit || data.tasks.length > 0,
    refetchOnMount: former ? "always" : true,
  });
}

export function AgentWorkScreen() {
  const online = useOnline();
  const { agent, closed, blocked } = useSearch({ from: "/app/agents" });
  const navigate = useNavigate({ from: "/agents" });
  const client = useQueryClient();
  const { data } = useQuery(queries.everyActorQuery);
  const selected = data?.find((a) => a.kind === "agent" && a.id === agent);
  const title = selected?.displayName ?? "Agents";
  const toggleClosed = () => {
    if (!closed) forgetClosures(client);
    const search = {
      ...(blocked && { blocked }),
      ...(!closed && { closed: true as const }),
    };
    void navigate({ search, replace: true });
  };
  const offline = <EmptyState title="Not available offline" />;
  const view = `${agent}${blocked}`;
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-2 [&>a]:underline">
        <h1 className="text-base font-semibold">{title}</h1>
        {blocked && (
          <p className="mr-auto text-sm text-ink-muted [&_a]:underline">
            Only blocked tasks ·{" "}
            <Link to="/agents" search={closed ? { closed } : {}}>
              Show all
            </Link>
          </p>
        )}
        {agent && <Link to="/agents">All agents</Link>}
        {agent ? (
          <Link
            to="/activity"
            search={{ teams: "all", kind: "status", actor: selected?.id }}
            className="text-sm text-ink-muted underline"
          >
            Status changes across teams
          </Link>
        ) : (
          <Button
            variant="ghost"
            aria-expanded={Boolean(closed)}
            aria-controls="recent-closures"
            onClick={toggleClosed}
          >
            Closed in the last 24 hours
            <Chevron className={closed ? "rotate-180" : ""} />
          </Button>
        )}
      </header>
      {closed && <RecentClosures />}
      <Suspense fallback={<LoadingRows />}>
        {online ? <AgentGroups key={view} only={agent} /> : offline}
      </Suspense>
    </div>
  );
}

function AgentGroups({ only }: { only: string | undefined }) {
  const { blocked = false } = useSearch({ from: "/app/agents" });
  const actors = useSuspenseQuery(queries.everyActorQuery).data;
  const projects = useSuspenseQuery(queries.projectsQuery).data;
  const me = useSuspenseQuery(queries.meQuery).data.id;
  const agents = actors
    .filter(({ kind, id }) => kind === "agent" && (!only || id === only))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const { byTask, isPending, problem } = useAgentMentions();
  const visit = useId();
  const client = useQueryClient();
  const results = useQueries({
    queries: agents.map(({ id, deactivatedAt }) =>
      agentTasks(id, visit, Boolean(deactivatedAt), blocked),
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
  const awake = waiting.data?.filter(({ id }) => !snoozed.get(id)).length;
  const shown = results.flatMap(({ data }) => data?.tasks ?? []);
  const keys = projectKeysOf(shown, projects);
  const statusQueries = useQueries({
    queries: keys.map(queries.statusesQuery),
  });
  const labelQueries = useQueries({ queries: keys.map(queries.labelsQuery) });
  const statuses = statusQueries.flatMap(({ data }) => data ?? []);
  const failedStatuses = statusQueries.filter(({ isError }) => isError);
  const side = [waiting, ...statusQueries, ...labelQueries];
  const ready = useRef(false);
  if (only && !agents.length) return <EmptyState title="Agent not found" />;
  ready.current ||=
    !isPending &&
    !results.some((q) => q.isPending) &&
    !side.some((q) => q.isPending && !q.failureCount);
  if (!ready.current) return <LoadingRows />;
  const none = blocked ? "No blocked tasks" : "No visible open tasks";
  const idle: React.ReactNode[] = [];
  const groups = agents.flatMap((agent, index) => {
    const result = results[index];
    if (!result || result.isPending) return [];
    const { id, displayName, handle, deactivatedAt } = agent;
    const duplicate = agents.some(
      (other) => other.id !== id && other.displayName === displayName,
    );
    const label = deactivatedAt ? `${displayName} (deactivated)` : displayName;
    const name = duplicate ? `${label} @${handle}` : label;
    const link = (
      <Link key={id} to="/agents" search={{ agent: id }} className="underline">
        {name}
      </Link>
    );
    const tasks = result.data?.tasks ?? [];
    if (result.isSuccess && !tasks.length) {
      if (!deactivatedAt && !only && !blocked)
        idle.push(idle.length ? ", " : "", link);
      return [];
    }
    const more = result.data?.nextCursor;
    const count = more ? `${tasks.length}+` : tasks.length;
    const load = () => {
      if (!result.isError && result.data) {
        client.setQueryData<AgentTasks>(
          agentTasksKey(id, blocked),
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
  return (
    <>
      {waiting.isSuccess && waiting.data.length === 0 ? (
        <p className="mx-2 mt-2 text-sm text-ink-muted">
          Nothing is waiting for you
        </p>
      ) : (
        <Link
          to="/my-tasks/assigned"
          hash="waiting"
          className="mx-2 mt-2 inline-block text-sm text-ink-muted underline"
        >
          Waiting for you
          {waiting.isSuccess ? ` (${awake})` : ""}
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
      <TaskList
        groups={groups}
        presentation={{
          fields: { ...displayViews.myTasks.builtIn, fieldTimeInStatus: false },
          statusInHeading: false,
          holder: "group",
        }}
        empty={!idle.length && <EmptyState title={none} />}
      />
      {idle.length > 0 && (
        <p className="mt-6 px-2 text-sm wrap-anywhere text-ink-muted">
          No visible open tasks: {idle}
        </p>
      )}
    </>
  );
}
