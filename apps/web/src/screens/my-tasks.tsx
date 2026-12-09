import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import { useSuspenseQueries, useSuspenseQuery } from "@tanstack/react-query";
import {
  type ErrorComponentProps,
  Link,
  Outlet,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useRef } from "react";
import { meQuery, myTasksQuery, projectsQuery, statusesQuery } from "../api.ts";
import {
  assignedView,
  groupMyTasks,
  type HoldingRole,
  type MyTaskRow,
  type MyTasksView,
  myTaskRows,
  myTasksTabs,
  myTasksViews,
  projectKeysOf,
} from "../my-tasks.ts";
import { Button } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { PriorityIcon } from "../ui/priority.tsx";
import { rows } from "../ui/section.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { useRowNavigation } from "../ui/use-row-navigation.ts";
import { NotFound } from "./not-found.tsx";

export async function loadMyTasks(
  queryClient: QueryClient,
  view: MyTasksView,
): Promise<void> {
  const [tasks, projects] = await Promise.all([
    queryClient.ensureQueryData(myTasksQuery(view)),
    queryClient.ensureQueryData(projectsQuery),
  ]);
  await Promise.all(
    projectKeysOf(tasks, projects).map((key) =>
      queryClient.ensureQueryData(statusesQuery(key)),
    ),
  );
}

export function MyTasksLayout() {
  const { pathname, search } = useLocation();
  const current = myTasksTabs.find((tab) => tab.path === pathname);
  const holderIsMe =
    current?.tab === "assigned" && assignedView(search) === "holder";
  const assignedTab = useRef<HTMLAnchorElement>(null);
  const navigate = useNavigate();

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <header className="flex items-baseline gap-1.5 px-2">
        <h1 className="text-base font-semibold">My tasks</h1>
        <span aria-hidden className="text-ink-faint">
          ›
        </span>
        <span className="text-ink-muted">{current?.label}</span>
      </header>
      <nav aria-label="My tasks" className="mt-3 flex flex-wrap gap-1 px-1">
        {myTasksTabs.map(({ tab, label, path }) => (
          <Link
            key={tab}
            ref={tab === "assigned" ? assignedTab : undefined}
            to={path}
            activeOptions={{ includeSearch: false }}
            className="rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink"
          >
            {label}
          </Link>
        ))}
      </nav>
      {holderIsMe ? (
        <fieldset aria-label="Filters" className="mt-3 flex px-1">
          <span className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface pr-0.5 pl-2 text-[13px]">
            Holder is me
            <button
              type="button"
              aria-label="Remove filter Holder is me"
              className="grid size-6 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
              onClick={() => {
                void navigate({
                  to: "/my-tasks/assigned",
                  search: { holder: "any" },
                });
                assignedTab.current?.focus();
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
                <path
                  d="m4.5 4.5 7 7m0-7-7 7"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </span>
        </fieldset>
      ) : null}
      <Outlet />
    </div>
  );
}

export function MyTasksError({ error }: ErrorComponentProps) {
  const router = useRouter();
  if (!navigator.onLine) {
    return (
      <div className="grid justify-items-center">
        <EmptyState title="Not available offline">
          Only the open tasks you hold are saved for offline use.
        </EmptyState>
        <Button className="mt-4" onClick={() => router.invalidate()}>
          Try again
        </Button>
      </div>
    );
  }
  if (isProblem(error, "not-found")) return <NotFound />;
  return (
    <div role="alert" className="mt-24 grid place-items-center text-center">
      <p className="font-medium">Something went wrong</p>
      <p className="mt-1 text-ink-muted">
        {error instanceof Error ? error.message : "The list could not load."}
      </p>
      <Button className="mt-4" onClick={() => router.invalidate()}>
        Try again
      </Button>
    </div>
  );
}

const activityDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

export function MyTasksList({ view }: { view: MyTasksView }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: tasks } = useSuspenseQuery(myTasksQuery(view));
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useSuspenseQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
    combine: (results) => results.flatMap((result) => result.data),
  });
  const { grouping, empty } = myTasksViews[view];
  const groups = groupMyTasks(
    myTaskRows(tasks, statuses, me.id),
    grouping,
    activityDate,
  );
  const listRef = useRowNavigation<HTMLDivElement>();

  if (groups.length === 0) {
    return <EmptyState title={empty.title}>{empty.body}</EmptyState>;
  }
  return (
    <div ref={listRef} className="mt-4 grid grid-cols-1 gap-6">
      {groups.map((group) =>
        group.label === null ? (
          <TaskRows key="ungrouped" rows={group.rows} />
        ) : (
          <section key={group.label} aria-label={group.label}>
            <h2 className="flex items-baseline gap-2 px-2 pb-1 text-[13px] font-medium text-ink-muted">
              {group.label}
              <span className="text-ink-faint">{group.rows.length}</span>
            </h2>
            <TaskRows rows={group.rows} />
          </section>
        ),
      )}
    </div>
  );
}

function TaskRows({ rows: taskRows }: { rows: readonly MyTaskRow[] }) {
  return (
    <ul className={rows}>
      {taskRows.map((row) => (
        <TaskRow key={row.task.id} row={row} />
      ))}
    </ul>
  );
}

const roleLabels: Record<HoldingRole, string> = {
  assignee: "Assignee",
  delegate: "Delegate",
};

function TaskRow({ row: { task, status, role } }: { row: MyTaskRow }) {
  return (
    <li className="border-line border-b last:border-b-0">
      <Link
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        data-row
        className="flex h-10 items-center gap-3 px-3 text-[13px] outline-offset-[-2px] hover:bg-hover focus-visible:bg-hover"
      >
        <PriorityIcon priority={task.priority} />
        <span className="shrink-0 font-mono text-xs text-ink-muted sm:w-20">
          {task.identifier}
        </span>
        <StatusDot status={status ?? undefined} />
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        {status === null ? null : (
          <span className="sr-only shrink-0 text-xs text-ink-muted sm:not-sr-only">
            {status.name}
          </span>
        )}
        {role === null ? null : (
          <span className="w-18 shrink-0 rounded-full border border-line px-2 py-0.5 text-center text-xs text-ink-muted">
            {roleLabels[role]}
          </span>
        )}
      </Link>
    </li>
  );
}
