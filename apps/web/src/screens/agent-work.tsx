import {
  type ActorId,
  type ListedTask,
  listTasksRoute,
  type TaskListPage,
} from "@resolay/schema";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Suspense, useId, useRef } from "react";
import * as queries from "../api.ts";
import { displayViews } from "../display-options.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { taskRows } from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";

async function heldTasks(holder: ActorId, pages: number, signal: AbortSignal) {
  const tasks = new Map<ListedTask["id"], ListedTask>();
  const sort = "holderSince";
  const query = { holder, open: "true", sort, limit: 50 } as const;
  let nextCursor: string | null = null;
  do {
    const cursor: string | undefined = nextCursor ?? undefined;
    const answer: TaskListPage = await queries.api.request(listTasksRoute, {
      query: { ...query, cursor, rowContext: "true" as const },
      signal,
    });
    for (const task of answer.data) tasks.set(task.id, task);
    nextCursor = answer.nextCursor;
  } while (nextCursor && --pages > 0);
  return { tasks: [...tasks.values()], nextCursor };
}

export function AgentWorkScreen() {
  const online = useOnline();
  const offline = <EmptyState title="Not available offline" />;
  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-2">
        <h1 className="text-base font-semibold">Agents</h1>
        <Link
          to="/activity"
          search={{ teams: "all", kind: "status" }}
          className="text-sm text-ink-muted underline"
        >
          Status changes across teams
        </Link>
      </header>
      <Suspense fallback={<LoadingRows />}>
        {online ? <AgentGroups /> : offline}
      </Suspense>
    </div>
  );
}

function AgentGroups() {
  const actors = useSuspenseQuery(queries.everyActorQuery).data;
  const projects = useSuspenseQuery(queries.projectsQuery).data;
  const me = useSuspenseQuery(queries.meQuery).data.id;
  const agents = actors
    .filter(({ kind }) => kind === "agent")
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const visit = useId();
  const pages = useRef(new Map<ActorId, number>());
  const results = useQueries({
    queries: agents.map(({ id, deactivatedAt }) => ({
      queryKey: [deactivatedAt ? visit : "tasks", "agent-work", id],
      ...(deactivatedAt && { staleTime: "static" as const, retry: false }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        heldTasks(id, pages.current.get(id) ?? 1, signal),
    })),
  });
  const { data: waiting } = useQuery({
    queryKey: ["tasks", "agent-work", "waiting"],
    queryFn: ({ signal }) =>
      queries.api.requestAll(listTasksRoute, {
        query: { holder: "me", waiting: "true", open: "true", limit: 200 },
        signal,
      }),
    select: (tasks) => tasks.length,
  });
  const shown = results.flatMap(({ data }) => data?.tasks ?? []);
  const statuses = useQueries({
    queries: projectKeysOf(shown, projects).map(queries.statusesQuery),
    combine: (answers) => answers.flatMap(({ data }) => data ?? []),
  });
  const entries = agents.flatMap((agent, index) => {
    const result = results[index];
    const tasks = result?.data?.tasks ?? [];
    if (!result || (agent.deactivatedAt && !tasks.length && !result.isError))
      return [];
    const { displayName, handle, deactivatedAt } = agent;
    const duplicate = agents.some(
      (other) => other.id !== agent.id && other.displayName === displayName,
    );
    const label = `${displayName}${duplicate ? ` @${handle}` : ""}${deactivatedAt ? " (deactivated)" : ""}`;
    return [{ agent, result, tasks, label }];
  });
  const idle: string[] = [];
  const single = entries.length === 1;
  const groups = entries.flatMap(({ agent, result, tasks, label }) => {
    if (result.isSuccess && !tasks.length) {
      idle.push(label);
      return [];
    }
    const more = result.data?.nextCursor;
    const count = more ? `${tasks.length}+` : tasks.length;
    const load = () => {
      if (!result.isError)
        pages.current.set(agent.id, Math.ceil(tasks.length / 50) + 1);
      void result.refetch();
    };
    const footer = result.isPending ? (
      <LoadingRows key={agent.id} />
    ) : (
      (result.isError || more) && (
        <div key={agent.id} className="mt-2 flex gap-2 text-sm">
          {result.isError && "Could not load tasks"}
          <Button disabled={result.isFetching} onClick={load}>
            {result.isError ? "Retry" : "Show more"}
          </Button>
        </div>
      )
    );
    return [
      {
        key: agent.id,
        heading:
          single && !agent.deactivatedAt
            ? null
            : { kind: "text" as const, label },
        count: !single && result.isSuccess ? count : "",
        accessibleName: result.isSuccess
          ? `${label}, ${more ? `at least ${tasks.length}` : tasks.length} visible open ${tasks.length === 1 ? "task" : "tasks"}`
          : label,
        rows: taskRows(tasks, statuses, me),
        footer,
      },
    ];
  });
  if (!entries.length && results.some(({ isPending }) => isPending))
    return <LoadingRows />;
  return (
    <>
      <Link
        to="/my-tasks/assigned"
        search={{ holder: "me" }}
        hash="waiting"
        className="mx-2 mt-2 inline-block text-sm text-ink-muted underline"
      >
        Waiting for you
        {waiting === undefined ? "" : ` (${waiting})`}
      </Link>
      <TaskList
        groups={groups}
        presentation={{
          fields: { ...displayViews.myTasks.builtIn, fieldTimeInStatus: false },
          statusInHeading: false,
          holder: "group",
        }}
        empty={idle.length <= 1 && <EmptyState title="No visible open tasks" />}
      />
      {!single && idle.length > 0 && (
        <p className="mt-6 px-2 text-sm text-ink-muted">
          No visible open tasks: {idle.join(", ")}
        </p>
      )}
    </>
  );
}
