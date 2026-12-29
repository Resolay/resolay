import {
  type ListedTask,
  type Project,
  type ProjectId,
  type SavedView,
  type Status,
  TeamViewType,
} from "@resolay/schema";
import type { QueryClient, UseQueryResult } from "@tanstack/react-query";
import {
  isCancelledError,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import {
  everyActorQuery,
  exactTaskQuery,
  labelsQuery,
  managesProject,
  membersQuery,
  meQuery,
  networkFailures,
  projectById,
  projectByKey,
  projectsQuery,
  projectTasksQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "../api.ts";
import { earlierTeamTaskRef } from "../commands.ts";
import { type ComposeContext, defaultStatusOf } from "../compose-draft.ts";
import { connectivity } from "../connectivity.ts";
import {
  boardGrouping,
  type Display,
  emptyGroupsKey,
  layoutChange,
  resolveDisplay,
  shownLayout,
  showsHandoffLine,
  storedDisplay,
  taskSort,
  untouched,
} from "../display-options.ts";
import { teamListSaveLimit } from "../offline.ts";
import { sameDisplay } from "../saved-view.ts";
import { useCommandHost, useComposeProject } from "../shell/command-host.tsx";
import { headerLink, ListHeader, NewTask } from "../shell/list-header.tsx";
import {
  filtersFromSearch,
  filterTasks,
  forReader,
  hasFilters,
  searchWithFilters,
  startOf,
  type TaskFilters,
  type TeamSearch,
} from "../task-filters.ts";
import {
  groupRows,
  inDisplayOrder,
  inTeamView,
  localActivityDate,
  taskRows,
  teamViews,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button } from "../ui/button.tsx";
import { DisplayMenu, LayoutSwitch } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { useFavorite } from "../ui/favorite-button.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { useManualOrder } from "../ui/manual-order.tsx";
import { SaveView } from "../ui/save-view.tsx";
import { TaskAxis } from "../ui/task-axis.tsx";
import {
  focusFilterButton,
  TaskFilterChips,
  TaskFilterMenu,
  useFilterProjects,
} from "../ui/task-filters.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import {
  type DisplayOptions,
  useDisplayOptions,
} from "../ui/use-display-options.ts";
import { useOfflineTeam } from "../ui/use-offline-team.ts";
import { useOnline } from "../ui/use-online.ts";
import { entryOf, saveRow } from "../ui/use-return-focus.ts";
import { useToday } from "../ui/when.tsx";
import { LeaveTeam } from "./leave-team.tsx";
import { NotFound } from "./not-found.tsx";
import { JoinTeam } from "./teams.tsx";

export type TeamView = { project: Project; viewType: TeamViewType };

let switchedFromTab = false;

export function loadTeam(queryClient: QueryClient, { key }: Project) {
  const reads = [
    queryClient.ensureQueryData(statusesQuery(key)),
    queryClient.ensureQueryData(membersQuery(key)),
  ];
  return Promise.all(
    reads.map((read) =>
      read.catch((error) => {
        if (!isCancelledError(error)) throw error;
      }),
    ),
  );
}

export async function loadProject(
  queryClient: QueryClient,
  project: Project,
  viewType: TeamViewType,
  q?: string,
): Promise<void> {
  await Promise.all([
    queryClient
      .ensureQueryData(viewPreferencesQuery({ viewType, project: project.key }))
      .then((records) => {
        const d = resolveDisplay(viewType, storedDisplay(records), untouched);
        const labels = labelsQuery(project.key);
        if (d.fieldLabels) void queryClient.prefetchQuery(labels);
        if (d.fieldLastHandoff || (q && connectivity.current() === "offline"))
          return;
        const tasks = projectTasksQuery(
          project.key,
          taskSort(d),
          false,
          q,
          viewType,
        );
        if (q) return void queryClient.prefetchQuery(tasks);
        return queryClient.ensureQueryData(tasks).catch(() => {});
      }),
    loadTeam(queryClient, project),
  ]);
}

export function ProjectScreen({
  projectId,
  teamKey,
  ...view
}: {
  projectId: ProjectId | null;
  teamKey: string;
  viewType: TeamViewType;
  search: TeamSearch;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project =
    projectId === null
      ? projectByKey(projects, teamKey)
      : projectById(projects, projectId);
  if (!project) return <NotFound />;
  return <ProjectTasks key={project.id} project={project} {...view} />;
}

function ProjectTasks({ search, ...view }: TeamView & { search: TeamSearch }) {
  const { project, viewType } = view;
  const navigate = useNavigate();
  const { view: layout, newView } = search;
  const filters = filtersFromSearch(search);
  const saved = useDisplayOptions(
    { viewType, project: project.key },
    layout === undefined ? {} : { layout, showTimeline: false },
  );
  const setFilters = (next: TaskFilters) =>
    void navigate({
      to: ".",
      search: { ...searchWithFilters(next, layout), newView },
      resetScroll: false,
    });
  const clearFilters = () => {
    setFilters(filtersFromSearch({}));
    focusFilterButton();
  };
  const options: DisplayOptions = {
    ...saved,
    change: (changes) => {
      if (changes.layout && layout !== undefined) {
        void navigate({
          to: ".",
          search: { ...searchWithFilters(filters), newView },
          replace: true,
        });
      }
      saved.change(changes);
    },
  };
  const sort = taskSort(options.display);
  const live = showsHandoffLine(options.display);
  const tasks = useQuery({
    ...projectTasksQuery(project.key, sort, live, filters.q, viewType),
    enabled: useOnline() || !filters.q,
  });
  const whole =
    !live && !filters.q && tasks.isSuccess && !tasks.isPlaceholderData;
  useOfflineTeam(
    { viewType, project: project.key },
    sort,
    whole ? tasks.data.length > teamListSaveLimit : undefined,
  );
  return (
    <TeamTasks
      {...view}
      tasks={tasks}
      filters={filters}
      today={useToday()}
      display={options.display}
      onLayout={options.change}
      onClearFilters={hasFilters(filters) ? clearFilters : undefined}
      controls={(statuses) => (
        <>
          {tasks.isPlaceholderData && <span role="status">Updating</span>}
          <LayoutSwitch options={options} />
          <TaskFilterMenu
            projectKey={project.key}
            filters={filters}
            statuses={statuses}
            tasks={tasks.data ?? []}
            onChange={setFilters}
          />
          <DisplayMenu options={options} />
        </>
      )}
      conditions={(statuses, count) => (
        <TaskFilterChips
          projectKey={project.key}
          filters={filters}
          statuses={statuses}
          count={count}
          onChange={setFilters}
          {...(newView && {
            start: "Use Filter or Display, then choose Save view.",
          })}
        >
          {(newView ||
            hasFilters(filters) ||
            !sameDisplay(saved.chosen, saved.shared)) && (
            <SaveView {...view} filters={filters} display={saved.chosen} />
          )}
        </TaskFilterChips>
      )}
    />
  );
}

type Results = {
  display: Display;
  onClearFilters?: (() => void) | undefined;
  noMatch?: ReactNode;
  timeZone?: string;
  onLayout: (change: Partial<Display>) => void;
};

export function TeamTasks({
  savedView,
  tasks,
  filters,
  shownFilters = filters,
  today,
  controls,
  conditions,
  ...results
}: TeamView &
  Results & {
    savedView?: SavedView;
    tasks: UseQueryResult<ListedTask[]>;
    filters: TaskFilters;
    shownFilters?: TaskFilters;
    today: string;
    controls?: (statuses: readonly Status[]) => ReactNode;
    conditions: (statuses: readonly Status[], count?: number) => ReactNode;
  }) {
  const { project, viewType } = results;
  const offlineSearch = !useOnline() && !!filters.q;
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const status =
    viewType === "activeTasks" &&
    statuses.find(({ type }) => type === "unstarted");
  const hasProjects = filters.project.length || shownFilters.project.length;
  const projects = useFilterProjects(hasProjects ? project.key : undefined);
  const projectIds = projects && new Set(projects.map(({ id }) => id));
  const scope = [statuses, today, results.timeZone, projectIds] as const;
  const resolved = forReader(filters, me.id);
  const start = startOf(resolved);
  const filterHasStatus = statuses.some(({ id }) => id === start.statusId);
  if (status && !filterHasStatus) start.statusId = status.id;
  const shown = inTeamView(viewType, tasks.data ?? [], statuses);
  const newTask: ComposeContext = {
    projectId: project.id,
    start,
    hidden(draft) {
      if (filters.q || draft.projectId !== project.id) return true;
      const statusId =
        draft.statusId ??
        defaultStatusOf(statuses, project.myRole !== null)?.id;
      if (!statusId) return false;
      const holderId = draft.delegateId ?? draft.assigneeId;
      const task = { ...draft, statusId, holderId };
      if (!shown.statuses.some((s) => s.id === statusId)) return true;
      return !filterTasks([task], resolved, ...scope).length;
    },
  };
  useComposeProject(project.id, newTask);
  const filtered = filterTasks(
    shown.tasks,
    forReader(shownFilters, me.id),
    ...scope,
  );
  const count = offlineSearch || !tasks.data ? undefined : filtered.length;
  return (
    <div className="px-4 py-6" data-focus-tab={!hasFilters(shownFilters)}>
      <ProjectTaskHeader
        project={project}
        savedView={savedView}
        count={count}
        controls={controls?.(shown.statuses)}
        newTask={newTask}
      />
      {conditions(statuses, count)}
      {results.display.orderManually &&
        shownLayout(results.display) === "board" && (
          <p className="mx-auto max-w-248 text-sm text-ink-muted">
            Switch to List to reorder
          </p>
        )}
      {offlineSearch ? (
        <EmptyState title="Connect to search" />
      ) : tasks.data !== undefined ? (
        <ProjectTaskResults
          {...results}
          tasks={filtered}
          updating={tasks.isPlaceholderData}
          groupStatuses={shown.statuses}
          q={shownFilters.q}
          newTask={newTask}
        />
      ) : tasks.isError ? (
        <LoadError error={tasks.error} onRetry={() => void tasks.refetch()} />
      ) : (
        <div className="mx-auto max-w-248">
          <LoadingRows />
        </div>
      )}
    </div>
  );
}

const teamHeaderLink = `${headerLink} min-w-6 text-center md:max-lg:px-1`;

function TeamViewTabs({ project }: { project: Project }) {
  const router = useRouter();
  const group = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const tabs = group.current;
    if (switchedFromTab) {
      tabs?.querySelector<HTMLElement>("[aria-current]")?.focus();
    }
    return () => {
      const team = `/teams/${project.key}`;
      const sameTeam =
        location.pathname === team || location.pathname.startsWith(`${team}/`);
      const active = document.activeElement;
      switchedFromTab = sameTeam && tabs?.contains(active) === true;
      if (!sameTeam || !active?.matches("a[data-row]")) return;
      const identifier = active.getAttribute("href")?.split("/").pop();
      if (identifier) saveRow(entryOf(router.state.location), identifier, 0);
    };
  }, [project.key, router]);
  return (
    <fieldset
      ref={group}
      aria-label="Team views"
      className="flex flex-wrap gap-1"
    >
      {TeamViewType.options.map((each) => (
        <Link
          key={each}
          to={teamViews[each].to}
          params={{ key: project.key }}
          activeOptions={{ exact: true, includeSearch: false }}
          className={teamHeaderLink}
        >
          {teamViews[each].label}
        </Link>
      ))}
      <Link
        to="/teams/$key/views/{-$id}"
        params={{ key: project.key, id: undefined }}
        activeOptions={{ includeSearch: false }}
        className={teamHeaderLink}
      >
        Views
      </Link>
      <Link
        to="/teams/$key/members"
        params={{ key: project.key }}
        activeOptions={{ includeSearch: false }}
        className={`${teamHeaderLink} max-md:hidden`}
      >
        Members
      </Link>
    </fieldset>
  );
}

export function ProjectTaskHeader({
  project,
  savedView,
  count,
  newTask = { projectId: project.id },
  controls,
}: {
  project: Project;
  savedView?: SavedView | undefined;
  count?: number | undefined;
  newTask?: ComposeContext;
  controls?: ReactNode;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const shown = savedView ?? project;
  const { star, alert } = useFavorite(savedView ? "view" : "team", shown.id);
  return (
    <div className="mx-auto grid max-w-248 grid-cols-1 gap-3">
      <ListHeader
        title={shown.name}
        star={star}
        prefix={<span className="font-mono text-xs">{project.key}</span>}
        note={count}
        newTask={newTask}
        controls={
          <>
            {project.myRole === null ? <JoinTeam team={project} /> : null}
            {controls}
          </>
        }
        links={
          <>
            <TeamViewTabs project={project} />
            <div className="flex flex-wrap gap-1 md:ml-1 md:border-l md:border-line md:pl-2 max-md:[&>a]:hidden">
              {managesProject(project, me) ? (
                <Link
                  to="/teams/$key/settings/{-$section}"
                  params={{ key: project.key, section: "general" }}
                  className={teamHeaderLink}
                >
                  Team settings
                </Link>
              ) : null}
              <Link
                to="/projects"
                search={{ team: project.key }}
                className={teamHeaderLink}
              >
                Projects
              </Link>
              <LeaveTeam team={project} showPages />
            </div>
          </>
        }
      />
      {!savedView && project.description ? (
        <p className="px-2 wrap-anywhere text-[13px] text-ink-muted">
          {project.description}
        </p>
      ) : null}
      {alert}
    </div>
  );
}

function ProjectTaskResults({
  project,
  viewType,
  tasks,
  groupStatuses,
  updating,
  display,
  newTask,
  onClearFilters,
  q,
  noMatch,
  timeZone,
  onLayout,
}: TeamView &
  Results & {
    tasks: ListedTask[];
    q?: string | undefined;
    groupStatuses: readonly Status[];
    updating: boolean;
    newTask: ComposeContext;
  }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: actors = [] } = useQuery({
    ...everyActorQuery,
    throwOnError: (error, query) =>
      query.state.data === undefined && !networkFailures.has(error),
  });
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { openComposer } = useCommandHost();
  const online = useOnline();
  const earlierRef = earlierTeamTaskRef(project.key, q);
  const movedTask = useQuery({
    ...exactTaskQuery(me.id, earlierRef),
    enabled:
      online && tasks.length === 0 && !updating && earlierRef !== undefined,
  }).data;
  const moved =
    movedTask &&
    movedTask.projectId !== project.id &&
    movedTask.identifier !== earlierRef
      ? movedTask
      : null;
  const movedLine = moved && (
    <>
      {earlierRef} is now{" "}
      <Link
        to="/tasks/$identifier"
        params={{ identifier: moved.identifier }}
        className="font-mono text-ink underline"
      >
        {moved.identifier}
      </Link>
      .
    </>
  );
  const layout = shownLayout(display);
  const onBoard = layout === "board";
  const showEmptyGroups = display[emptyGroupsKey[layout]];
  const { label, types } = teamViews[viewType];
  const noTasks = noMatch ? (
    <div className="mx-auto max-w-248">
      {noMatch}
      {movedLine && (
        <p className="mt-2 text-center text-ink-muted">{movedLine}</p>
      )}
    </div>
  ) : (
    onClearFilters && (
      <div className="mx-auto max-w-248">
        <EmptyState
          title="No tasks match these filters"
          action={<Button onClick={onClearFilters}>Clear filters</Button>}
        >
          {movedLine ??
            `Change or clear the filters to see tasks in ${project.name}.`}
        </EmptyState>
      </div>
    )
  );
  const empty = noTasks || (
    <EmptyState
      title={types ? `No ${label.toLowerCase()} tasks` : "No tasks yet"}
      action={<NewTask context={newTask} variant="secondary" />}
    >
      {types ? "Create a task in" : "Create the first task of"} {project.name}.
    </EmptyState>
  );
  const order = useManualOrder(project.key, tasks);
  const manual = display.orderManually;
  const rows = taskRows(
    manual ? order.rows : inDisplayOrder(tasks, display),
    statuses,
    me.id,
  );
  const grouping = onBoard
    ? boardGrouping(display.taskGrouping)
    : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    statuses: groupStatuses,
    finishedFirst: display.orderByRecentlyFinished,
    activityDate: localActivityDate,
    assignee: { me: me.id, actors, members, visibility: project.visibility },
  });
  const groups =
    showEmptyGroups && (tasks.length > 0 || (onBoard && !noTasks))
      ? allGroups
      : withoutEmptyGroups(allGroups);
  const presentation = {
    fields: {
      ...display,
      fieldLastHandoff: online && display.fieldLastHandoff,
    },
    statusInHeading: grouping === "status",
    holder: "name" as const,
    timeZone,
    q,
  };
  if (onBoard) {
    return (
      <TaskBoard
        groups={groups}
        presentation={presentation}
        empty={empty}
        onNewTaskIn={(column) => openComposer({ ...newTask, column })}
      />
    );
  }
  return (
    <div className="mx-auto max-w-248">
      {layout === "timeline" ? (
        <TaskAxis
          groups={groups}
          presentation={presentation}
          empty={empty}
          onList={() => onLayout(layoutChange("list", display))}
        />
      ) : (
        <TaskList
          groups={groups}
          presentation={presentation}
          empty={empty}
          move={
            manual &&
            !updating &&
            (project.myRole !== null || me.workspaceRole === "owner")
              ? order.move
              : undefined
          }
        />
      )}
    </div>
  );
}
