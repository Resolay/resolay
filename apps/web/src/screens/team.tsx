import {
  type ListedTask,
  type Project,
  type ProjectId,
  type Status,
  TeamViewType,
  type ViewId,
} from "@resolay/schema";
import type { QueryClient, UseQueryResult } from "@tanstack/react-query";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import {
  actorsQuery,
  everyActorQuery,
  managesProject,
  membersQuery,
  meQuery,
  projectById,
  projectsQuery,
  projectTasksQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "../api.ts";
import type { ComposeContext, ComposeStart } from "../compose-draft.ts";
import {
  boardGrouping,
  type Display,
  emptyGroupsKey,
  layoutChange,
  resolveDisplay,
  shownLayout,
  sortOf,
  storedDisplay,
  untouched,
} from "../display-options.ts";
import { calendarDay } from "../due.ts";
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
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { SaveView } from "../ui/save-view.tsx";
import { TaskAxis } from "../ui/task-axis.tsx";
import {
  focusFilterButton,
  TaskFilterChips,
  TaskFilterMenu,
} from "../ui/task-filters.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import {
  type DisplayOptions,
  useDisplayOptions,
} from "../ui/use-display-options.ts";
import { LeaveTeam } from "./leave-team.tsx";
import { NotFound } from "./not-found.tsx";
import { JoinTeam } from "./teams.tsx";

export type TeamView = { project: Project; viewType: TeamViewType };

let switchedFromTab = false;

export const loadTeam = (queryClient: QueryClient, { key }: Project) =>
  Promise.all([
    queryClient.ensureQueryData(statusesQuery(key)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(membersQuery(key)),
  ]);

export async function loadProject(
  queryClient: QueryClient,
  project: Project,
  viewType: TeamViewType,
): Promise<void> {
  await Promise.all([
    queryClient
      .ensureQueryData(viewPreferencesQuery({ viewType, project: project.key }))
      .then((records) => {
        const { viewOrdering } = resolveDisplay(
          viewType,
          storedDisplay(records),
          untouched,
        );
        return queryClient
          .ensureQueryData(projectTasksQuery(project.key, sortOf[viewOrdering]))
          .catch(() => {});
      }),
    loadTeam(queryClient, project),
  ]);
}

export function ProjectScreen({
  projectId,
  ...view
}: {
  projectId: ProjectId | null;
  viewType: TeamViewType;
  search: TeamSearch;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  if (!project) return <NotFound />;
  return <ProjectTasks key={project.id} project={project} {...view} />;
}

function ProjectTasks({ search, ...view }: TeamView & { search: TeamSearch }) {
  const { project, viewType } = view;
  const navigate = useNavigate();
  const layout = search.view;
  const { data: me } = useSuspenseQuery(meQuery);
  const filters = filtersFromSearch(search);
  const saved = useDisplayOptions(
    { viewType, project: project.key },
    layout === undefined ? {} : { layout, showTimeline: false },
  );
  const setFilters = (next: TaskFilters) =>
    void navigate({
      to: ".",
      search: searchWithFilters(next, layout),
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
          search: searchWithFilters(filters),
          replace: true,
        });
      }
      saved.change(changes);
    },
  };
  const tasks = useQuery(
    projectTasksQuery(project.key, sortOf[options.display.viewOrdering]),
  );
  return (
    <TeamTasks
      {...view}
      tasks={tasks}
      filters={filters}
      start={startOf(forReader(filters, me.id))}
      display={options.display}
      onLayout={options.change}
      onClearFilters={hasFilters(filters) ? clearFilters : undefined}
      controls={(statuses) => (
        <>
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
        >
          <SaveView {...view} filters={filters} display={options.display} />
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
  viewId?: ViewId | undefined;
  onLayout: (change: Partial<Display>) => void;
};

export function TeamTasks({
  title,
  tasks,
  filters,
  start = {},
  controls,
  conditions,
  ...results
}: TeamView &
  Results & {
    title?: string;
    tasks: UseQueryResult<ListedTask[]>;
    filters: TaskFilters;
    start?: ComposeStart;
    controls?: (statuses: readonly Status[]) => ReactNode;
    conditions: (statuses: readonly Status[], count?: number) => ReactNode;
  }) {
  const { project, viewType, timeZone } = results;
  const { data: me } = useSuspenseQuery(meQuery);
  useComposeProject(project.id, start);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const status =
    viewType === "activeTasks" &&
    statuses.find(({ type }) => type === "unstarted");
  const filterHasStatus = statuses.some(({ id }) => id === start.statusId);
  const newTask: ComposeContext = {
    projectId: project.id,
    ...(status && !filterHasStatus && { statusId: status.id }),
    start,
  };
  const shown = inTeamView(viewType, tasks.data ?? [], statuses);
  const filtered = filterTasks(
    shown.tasks,
    forReader(filters, me.id),
    statuses,
    calendarDay(new Date(), timeZone),
  );
  const count = tasks.data && filtered.length;
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader
        project={project}
        title={title}
        count={count}
        controls={controls?.(shown.statuses)}
        newTask={newTask}
      />
      {conditions(statuses, count)}
      {tasks.data !== undefined ? (
        <ProjectTaskResults
          {...results}
          tasks={filtered}
          groupStatuses={shown.statuses}
          start={start}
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

function TeamViewTabs({ project }: { project: Project }) {
  const group = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const tabs = group.current;
    if (switchedFromTab) {
      tabs?.querySelector<HTMLElement>("[aria-current]")?.focus();
    }
    return () => {
      switchedFromTab =
        location.pathname.startsWith(`/teams/${project.key}`) &&
        tabs?.contains(document.activeElement) === true;
    };
  }, [project.key]);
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
          className={headerLink}
        >
          {teamViews[each].label}
        </Link>
      ))}
      <Link
        to="/teams/$key/views/{-$id}"
        params={{ key: project.key, id: undefined }}
        activeOptions={{ includeSearch: false }}
        className={headerLink}
      >
        Views
      </Link>
      <Link
        to="/teams/$key/members"
        params={{ key: project.key }}
        activeOptions={{ includeSearch: false }}
        className={headerLink}
      >
        Members
      </Link>
    </fieldset>
  );
}

export function ProjectTaskHeader({
  project,
  title = project.name,
  count,
  newTask = { projectId: project.id },
  controls,
}: {
  project: Project;
  title?: string | undefined;
  count?: number | undefined;
  newTask?: ComposeContext;
  controls?: ReactNode;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  return (
    <div className="mx-auto max-w-248">
      <ListHeader
        title={title}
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
            <div className="ml-1 flex flex-wrap gap-1 border-l border-line pl-2">
              {managesProject(project, me) ? (
                <Link
                  to="/teams/$key/settings"
                  params={{ key: project.key }}
                  className={headerLink}
                >
                  Settings
                </Link>
              ) : null}
              <Link
                to="/projects"
                search={{ team: project.key }}
                className={headerLink}
              >
                Projects
              </Link>
              {project.myRole === null ? null : <LeaveTeam team={project} />}
            </div>
          </>
        }
      />
    </div>
  );
}

function ProjectTaskResults({
  project,
  viewType,
  tasks,
  groupStatuses,
  display,
  start,
  newTask,
  onClearFilters,
  noMatch,
  timeZone,
  viewId,
  onLayout,
}: TeamView &
  Results & {
    tasks: readonly ListedTask[];
    groupStatuses: readonly Status[];
    start: ComposeStart;
    newTask: ComposeContext;
  }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: actors } = useSuspenseQuery(everyActorQuery);
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { openComposer } = useCommandHost();
  const layout = shownLayout(display);
  const onBoard = layout === "board";
  const showEmptyGroups = display[emptyGroupsKey[layout]];
  const { label, types } = teamViews[viewType];
  if (noMatch && tasks.length === 0) return noMatch;
  if (onClearFilters && tasks.length === 0)
    return (
      <div className="mx-auto max-w-248">
        <EmptyState
          title="No tasks match these filters"
          action={<Button onClick={onClearFilters}>Clear filters</Button>}
        >
          Change or clear the filters to see tasks in {project.name}.
        </EmptyState>
      </div>
    );
  const empty = (
    <EmptyState
      title={types ? `No ${label.toLowerCase()} tasks` : "No tasks yet"}
      action={<NewTask context={newTask} label="Create task" />}
    >
      {types ? "Create a task in" : "Create the first task of"} {project.name}.
    </EmptyState>
  );
  const rows = taskRows(inDisplayOrder(tasks, display), statuses, me.id);
  const grouping = onBoard
    ? boardGrouping(display.taskGrouping)
    : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    statuses: groupStatuses,
    activityDate: localActivityDate,
    assignee: { me: me.id, actors, members, visibility: project.visibility },
  });
  const groups =
    showEmptyGroups && (onBoard || tasks.length > 0)
      ? allGroups
      : withoutEmptyGroups(allGroups);
  const presentation = {
    fields: display,
    statusInHeading: grouping === "status",
    holder: "name" as const,
    timeZone,
  };
  if (onBoard) {
    return (
      <TaskBoard
        groups={groups}
        presentation={presentation}
        empty={empty}
        onNewTaskIn={(start) => openComposer({ ...newTask, ...start })}
      />
    );
  }
  if (layout === "timeline" && tasks.length > 0) {
    const types = new Set(groupStatuses.map(({ type }) => type));
    const ofTeam = {
      project: project.key,
      status: start.statusId ?? undefined,
      assignee: start.assigneeId ?? undefined,
      priority: start.priority,
      label: start.labelIds?.[0],
      statusType: types.size === 1 ? groupStatuses[0]?.type : undefined,
      open: viewType === "activeTasks" ? ("true" as const) : undefined,
    };
    const { orderByTimeInStatus, viewOrdering } = display;
    const sort = orderByTimeInStatus ? "statusSince" : sortOf[viewOrdering];
    return (
      <div className="mx-auto max-w-248">
        <TaskAxis
          filter={{ sort, ...(viewId ? { view: viewId } : ofTeam) }}
          groups={groups}
          presentation={presentation}
          onList={() => onLayout(layoutChange("list", display))}
        />
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-248">
      <TaskList groups={groups} presentation={presentation} empty={empty} />
    </div>
  );
}
