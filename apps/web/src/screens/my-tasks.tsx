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
import {
  createContext,
  type RefObject,
  Suspense,
  useContext,
  useRef,
} from "react";
import {
  meQuery,
  myTasksQuery,
  projectsQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "../api.ts";
import {
  type Display,
  resolveDisplay,
  storedDisplay,
  untouched,
} from "../display-options.ts";
import {
  type MyTasksView,
  myTasksTabs,
  myTasksViews,
  projectKeysOf,
} from "../my-tasks.ts";
import {
  groupRows,
  localActivityDate,
  taskRows,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { PageHeader } from "../ui/page-header.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useDisplayOptions } from "../ui/use-display-options.ts";
import { useOnline } from "../ui/use-online.ts";
import { NotFound } from "./not-found.tsx";

export async function loadMyTasks(
  queryClient: QueryClient,
  view: MyTasksView,
): Promise<void> {
  const { viewType } = myTasksViews[view];
  const [tasks, projects] = await Promise.all([
    queryClient
      .ensureQueryData(viewPreferencesQuery({ viewType }))
      .then((records) =>
        queryClient.ensureQueryData(
          myTasksQuery(
            view,
            resolveDisplay(viewType, storedDisplay(records), untouched),
          ),
        ),
      ),
    queryClient.ensureQueryData(projectsQuery),
  ]);
  await Promise.all(
    projectKeysOf(tasks, projects).map((key) =>
      queryClient.ensureQueryData(statusesQuery(key)),
    ),
  );
}

const AssignedTab = createContext<RefObject<HTMLAnchorElement | null>>({
  current: null,
});

export function MyTasksLayout() {
  const { pathname } = useLocation();
  const current = myTasksTabs.find((tab) => tab.path === pathname);
  const assignedTab = useRef<HTMLAnchorElement>(null);

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <PageHeader
        title="My tasks"
        details={
          <>
            <span aria-hidden className="text-ink-faint">
              ›
            </span>
            <span className="text-ink-muted">{current?.label}</span>
          </>
        }
      />
      <div className="mt-3 flex flex-wrap items-center gap-x-2">
        <nav
          aria-label="My tasks"
          className="flex min-h-8 flex-wrap items-center gap-1 px-1 max-md:w-full md:max-lg:gap-0.5 md:max-lg:px-0"
        >
          {myTasksTabs.map(({ tab, label, path }) => (
            <Link
              key={tab}
              ref={tab === "assigned" ? assignedTab : undefined}
              to={path}
              activeOptions={{ includeSearch: false }}
              className="relative rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-tint aria-[current=page]:text-ink aria-[current=page]:before:absolute aria-[current=page]:before:inset-x-2 aria-[current=page]:before:bottom-0 aria-[current=page]:before:h-0.5 aria-[current=page]:before:bg-primary md:max-lg:px-0.5"
            >
              {label}
            </Link>
          ))}
        </nav>
        <AssignedTab.Provider value={assignedTab}>
          <div className="contents [&>:last-child]:w-full">
            <Outlet />
          </div>
        </AssignedTab.Provider>
      </div>
    </div>
  );
}

function HolderIsMe() {
  const assignedTab = useContext(AssignedTab);
  const navigate = useNavigate();
  return (
    <fieldset aria-label="Filters" className="flex">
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
  );
}

export function MyTasksError({ error }: ErrorComponentProps) {
  const router = useRouter();
  const online = useOnline();
  if (!online) {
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
  return <LoadError error={error} onRetry={() => router.invalidate()} />;
}

export function MyTasksList({ view }: { view: MyTasksView }) {
  const options = useDisplayOptions({ viewType: myTasksViews[view].viewType });
  return (
    <>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2 px-1 max-md:mt-2 md:max-lg:px-0">
        {view === "holder" ? <HolderIsMe /> : null}
        <DisplayMenu options={options} />
      </div>
      <div>
        <Suspense fallback={<LoadingRows />}>
          <MyTasksResults view={view} display={options.display} />
        </Suspense>
      </div>
    </>
  );
}

function MyTasksResults({
  view,
  display,
}: {
  view: MyTasksView;
  display: Display;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: tasks } = useSuspenseQuery(myTasksQuery(view, display));
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useSuspenseQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
    combine: (results) => results.flatMap((result) => result.data),
  });
  const groups = withoutEmptyGroups(
    groupRows(taskRows(tasks, statuses, me.id), display.taskGrouping, {
      statuses,
      activityDate: localActivityDate,
    }),
  );
  if (groups.length === 0) {
    const { empty } = myTasksViews[view];
    return <EmptyState title={empty.title}>{empty.body}</EmptyState>;
  }
  return (
    <TaskList
      groups={groups}
      presentation={{ fields: display, statusInHeading: false, holder: "role" }}
    />
  );
}
