import { getAgentTaskCountsRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  focusManager,
  useQuery,
  useQueryErrorResetBoundary,
  useSuspenseQueries,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  CatchBoundary,
  type ErrorComponentProps,
  Link,
  Outlet,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  Suspense,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  api,
  everyActorQuery,
  holderMentionsQuery,
  labelsQuery,
  meQuery,
  myTasksQuery,
  projectsQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "../api.ts";
import { connectivity } from "../connectivity.ts";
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
import { useCommandHost } from "../shell/command-host.tsx";
import { headerLink, ListHeader } from "../shell/list-header.tsx";
import { filtersFromSearch, type TaskFilters } from "../task-filters.ts";
import {
  groupRows,
  inDisplayOrder,
  localActivityDate,
  taskRows,
  waitingFirst,
  withoutEmptyGroups,
} from "../task-list.ts";
import { useAgentMentions } from "../ui/agent-mention.tsx";
import { Button, buttonStyles } from "../ui/button.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { SwitchTrack } from "../ui/switch-track.tsx";
import { TaskFilterChips, TaskFilterMenu } from "../ui/task-filters.tsx";
import { TaskList } from "../ui/task-views.tsx";
import { useDisplayOptions } from "../ui/use-display-options.ts";
import { useOnline } from "../ui/use-online.ts";
import { useSnoozed } from "./inbox.tsx";
import { NotFound } from "./not-found.tsx";

export async function loadMyTasks(
  queryClient: QueryClient,
  view: MyTasksView,
  q?: string,
): Promise<void> {
  if (q && connectivity.current() === "offline") return;
  const { viewType } = myTasksViews[view];
  const mentions =
    view === "assigneeOrDelegate" &&
    queryClient
      .ensureQueryData({ ...holderMentionsQuery, retry: false })
      .catch(() => {});
  let showLabels = false;
  const loaded = Promise.all([
    queryClient
      .ensureQueryData(viewPreferencesQuery({ viewType }))
      .then((records) => {
        const d = resolveDisplay(viewType, storedDisplay(records), untouched);
        showLabels = d.fieldLabels;
        return queryClient.ensureQueryData(myTasksQuery(view, d, q));
      }),
    queryClient.ensureQueryData(projectsQuery),
  ]);
  if (q) return void loaded.catch(() => {});
  const [tasks, projects] = await loaded;
  const keys = projectKeysOf(tasks, projects);
  if (showLabels) {
    for (const key of keys) {
      void queryClient.prefetchQuery({ ...labelsQuery(key), retry: false });
    }
  }
  await Promise.all([
    mentions,
    ...keys.map((key) => queryClient.ensureQueryData(statusesQuery(key))),
  ]);
}

const DisplayContext = createContext<Display | null>(null);

function MyTasksDisplay({
  viewType,
  controls,
  children,
}: {
  viewType: (typeof myTasksViews)[MyTasksView]["viewType"];
  controls: HTMLElement | null;
  children: ReactNode;
}) {
  const options = useDisplayOptions({ viewType });
  return (
    <>
      {controls && createPortal(<DisplayMenu options={options} />, controls)}
      <DisplayContext value={options.display}>{children}</DisplayContext>
    </>
  );
}

function NoTeam({ pageTitle }: { pageTitle?: string }) {
  const { canCreateTeam, openTeamCreate } = useCommandHost();
  if (pageTitle || canCreateTeam !== undefined) {
    return (
      <div className={pageTitle ? "mx-auto max-w-5xl px-4 py-6" : undefined}>
        {pageTitle && (
          <h1 className="flex min-h-8 items-center px-2 text-base font-semibold">
            {pageTitle}
          </h1>
        )}
        {canCreateTeam !== undefined && (
          <EmptyState
            title="You are not in a team yet"
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Link to="/teams" className={buttonStyles("primary")}>
                  Browse teams
                </Link>
                {canCreateTeam && (
                  <Button onClick={openTeamCreate}>Create team</Button>
                )}
              </div>
            }
          >
            {canCreateTeam
              ? "Tasks live in teams. Join one, or create your own."
              : "Tasks live in teams. Join one, or ask an admin to add you."}
          </EmptyState>
        )}
      </div>
    );
  }
  return null;
}

export function MyTasksLayout() {
  const { pathname, search } = useLocation();
  const online = useOnline();
  const filters = useTextFilter();
  const normalized = pathname.replace(/\/+$/, "");
  const current = myTasksTabs.find((tab) => tab.path === normalized);
  const [controls, setControls] = useState<HTMLElement | null>(null);
  const { canCreate } = useCommandHost();
  if (!canCreate) return <NoTeam pageTitle="My tasks" />;
  const view =
    !current || current.tab === "assigned" ? "assigneeOrDelegate" : current.tab;
  const { viewType } = myTasksViews[view];

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <ListHeader
        title="My tasks"
        note={null}
        controls={
          <div ref={setControls} className="contents">
            <TaskFilterMenu {...filters} />
          </div>
        }
        links={myTasksTabs.map(({ tab, label, path }) => (
          <Link
            key={tab}
            to={path}
            search={{ q: search.q }}
            activeOptions={{ includeSearch: false }}
            className={headerLink}
          >
            {label}
          </Link>
        ))}
      />
      {current?.tab === "assigned" && (
        <div className="mt-3 grid min-h-8 grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-2">
          <OnlyWhatIHold on={search.holder === "me"} />
          {online && <AgentTaskCounts />}
          <p
            id="only-what-i-hold-description"
            className="col-span-2 hidden px-2 text-xs text-ink-muted peer-focus:block peer-aria-checked:block"
          >
            Shows tasks assigned to you with no current delegate, plus tasks
            delegated to you.
          </p>
        </div>
      )}
      <CatchBoundary getResetKey={() => viewType} errorComponent={MyTasksError}>
        <Suspense fallback={<LoadingRows />}>
          <MyTasksDisplay
            key={viewType}
            viewType={viewType}
            controls={controls}
          >
            <Outlet />
          </MyTasksDisplay>
        </Suspense>
      </CatchBoundary>
    </div>
  );
}

function OnlyWhatIHold({ on }: { on: boolean }) {
  const navigate = useNavigate();
  const { q } = useLocation().search;
  const search = { q, ...(on ? {} : { holder: "me" as const }) };
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-describedby="only-what-i-hold-description"
      onClick={() => navigate({ to: "/my-tasks/assigned", search })}
      className="peer inline-flex h-7 items-center gap-2 rounded-md px-2 text-[13px] font-medium hover:bg-hover"
    >
      Only what I hold
      <SwitchTrack on={on} />
    </button>
  );
}

function AgentTaskCounts() {
  const visible = useSyncExternalStore(focusManager.subscribe, () =>
    focusManager.isFocused(),
  );
  const { data, isSuccess, isFetchedAfterMount } = useQuery({
    queryKey: ["agent-task-counts"],
    queryFn: () =>
      api
        .request(getAgentTaskCountsRoute, {
          signal: AbortSignal.timeout(10_000),
        })
        .catch((error: unknown) => {
          if (isProblem(error, "not-found")) return null;
          throw error;
        }),
    enabled: visible,
    staleTime: 0,
    retry: false,
    refetchInterval: visible ? 30_000 : false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (!isSuccess || !isFetchedAfterMount || !data?.open) return null;
  const { open, blocked } = data;
  const openLabel = `${open} open ${open === 1 ? "task" : "tasks"}`;
  const blockedLabel = `${blocked} blocked ${blocked === 1 ? "task" : "tasks"}`;
  return (
    <p className="justify-self-start text-[13px] leading-4 text-ink-muted max-[420px]:flex max-[420px]:flex-wrap max-[420px]:items-center max-[420px]:gap-x-1 [&_a]:underline max-[420px]:[&_a]:grid max-[420px]:[&_a]:min-h-6 max-[420px]:[&_a]:content-center">
      <Link
        to="/agents"
        search={{ scope: "all" }}
        aria-label={`All agents, ${openLabel}`}
      >
        All agents <span className="whitespace-nowrap">· {open} open</span>
      </Link>
      {blocked > 0 && (
        <>
          {" "}
          <span className="whitespace-nowrap max-[420px]:flex max-[420px]:items-center max-[420px]:gap-x-1">
            ·{" "}
            <Link
              to="/agents"
              search={{ blocked: true, scope: "all" }}
              aria-label={blockedLabel}
            >
              {blocked} blocked
            </Link>
          </span>
        </>
      )}
    </p>
  );
}

function useTextFilter() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const onChange = ({ q }: TaskFilters) =>
    void navigate({ to: ".", search: { ...search, q }, resetScroll: false });
  return { filters: filtersFromSearch({ q: search.q }), onChange };
}

export function MyTasksError({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const { reset: resetQueries } = useQueryErrorResetBoundary();
  const online = useOnline();
  const retry = () => {
    resetQueries();
    reset();
    void router.invalidate();
  };
  if (!online) {
    return (
      <div className="grid justify-items-center">
        <EmptyState title="Not available offline">
          Only the tasks in Assigned are saved for offline use.
        </EmptyState>
        <Button className="mt-4" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  }
  if (isProblem(error, "not-found")) return <NotFound />;
  return <LoadError error={error} onRetry={retry} />;
}

export function MyTasksList({ view }: { view: MyTasksView }) {
  const display = useContext(DisplayContext);
  if (display === null) return null;
  return (
    <Suspense fallback={<LoadingRows />}>
      <MyTasksResults view={view} display={display} />
    </Suspense>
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
  const groupByHolder = display.taskGrouping === "holder";
  const directory = useQuery({
    ...everyActorQuery,
    enabled: groupByHolder,
  });
  const loadingHolders =
    groupByHolder && directory.isPending && directory.errorUpdatedAt === 0;
  const filters = useTextFilter();
  const q = filters.filters.q;
  const offline = !useOnline() && !!q;
  const result = useQuery({
    ...myTasksQuery(view, display, q),
    enabled: !offline,
    throwOnError: (_, query) => !offline && !query.state.data,
  });
  const tasks = offline ? [] : (result.data ?? []);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useSuspenseQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
    combine: (results) => results.flatMap((result) => result.data),
  });
  const { byTask, problem } = useAgentMentions(view === "assigneeOrDelegate");
  const waits = myTasksViews[view].viewType === "myTasks";
  const snoozed = useSnoozed(waits);
  const shown = inDisplayOrder(tasks, display).filter(
    (task) => view !== "holder" || task.holderId === me.id,
  );
  const rows = taskRows(shown, statuses, me.id).filter(
    (row) =>
      display.showCompletedTasks !== "none" ||
      (row.status?.type !== "completed" && row.status?.type !== "canceled"),
  );
  const grouped = (some: typeof rows) =>
    groupRows(some, display.taskGrouping, {
      finishedFirst: display.orderByRecentlyFinished,
      statuses,
      activityDate: localActivityDate,
      assignee: { me: me.id, actors: directory.data ?? [] },
    });
  const mentionsFirst = (others: typeof rows) => [
    {
      key: "mentions",
      heading: { kind: "text", label: "Mentions from agents" } as const,
      rows: [...byTask].flatMap(([id, mention]) =>
        others
          .filter(({ task }) => task.id === id)
          .map((row) => ({ ...row, mention })),
      ),
    },
    ...grouped(others.filter(({ task }) => !byTask.has(task.id))),
  ];
  const atWaiting = useLocation().hash === "waiting";
  const groups = withoutEmptyGroups(
    waits
      ? waitingFirst(rows, me.id, mentionsFirst, atWaiting, snoozed)
      : grouped(rows),
    atWaiting ? "waiting" : undefined,
  );
  const elsewhere = [...byTask.keys()].filter((id) =>
    shown.every((task) => task.id !== id),
  ).length;
  const more = elsewhere > 0 && (
    <Link to="/inbox" className="mx-2 mt-2 inline-block text-sm underline">
      {elsewhere} more in the Inbox
    </Link>
  );
  const named = groups.some(({ key }) => key === "mentions");
  const empty = q
    ? { title: "No tasks match these filters", body: undefined }
    : myTasksViews[view].empty;
  const emptyPanel = <EmptyState title={empty.title}>{empty.body}</EmptyState>;
  const noTeam = !q && projects.every(({ myRole }) => myRole === null);
  const count = !offline && result.data ? rows.length : undefined;
  return (
    <>
      <TaskFilterChips {...filters} count={count} />
      {problem}
      {!named && more && (
        <p className="px-2 text-sm">Mentions from agents:{more}</p>
      )}
      {offline ? (
        <EmptyState title="Connect to search" />
      ) : result.isPending || loadingHolders ? (
        <LoadingRows />
      ) : (
        <TaskList
          empty={noTeam ? <NoTeam /> : emptyPanel}
          groups={groups.map((group) =>
            group.key === "mentions" ? { ...group, footer: more } : group,
          )}
          presentation={{
            fields: { ...display, fieldLastHandoff: true },
            statusInHeading: false,
            holder: "role",
            q,
          }}
        />
      )}
    </>
  );
}
