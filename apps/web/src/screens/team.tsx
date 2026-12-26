import {
  type ListedTask,
  type Project,
  type ProjectId,
  type Status,
  TeamViewType,
} from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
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
import type { ComposeContext } from "../compose-draft.ts";
import {
  boardGrouping,
  type Display,
  emptyGroupsKey,
  resolveDisplay,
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

type TeamView = { project: Project; viewType: TeamViewType };

let switchedFromTab = false;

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
    queryClient.ensureQueryData(statusesQuery(project.key)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(membersQuery(project.key)),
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
  const resolved = forReader(filters, me.id);
  const start = startOf(resolved);
  useComposeProject(project.id, start);
  const saved = useDisplayOptions(
    { viewType, project: project.key },
    layout === undefined ? {} : { layout },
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
    change: (key, value) => {
      if (key === "layout" && layout !== undefined) {
        void navigate({
          to: ".",
          search: searchWithFilters(filters),
          replace: true,
        });
      }
      saved.change(key, value);
    },
  };
  const tasks = useQuery(
    projectTasksQuery(project.key, sortOf[options.display.viewOrdering]),
  );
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
    resolved,
    statuses,
    calendarDay(new Date()),
  );
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader
        project={project}
        count={tasks.data && filtered.length}
        options={options}
        newTask={newTask}
        filterControl={
          <TaskFilterMenu
            projectKey={project.key}
            filters={filters}
            statuses={shown.statuses}
            tasks={tasks.data ?? []}
            onChange={setFilters}
          />
        }
      />
      <TaskFilterChips
        projectKey={project.key}
        filters={filters}
        statuses={statuses}
        count={tasks.data && filtered.length}
        onChange={setFilters}
      />
      {tasks.data !== undefined ? (
        <ProjectTaskResults
          {...view}
          tasks={filtered}
          groupStatuses={shown.statuses}
          display={options.display}
          newTask={newTask}
          onClearFilters={hasFilters(filters) ? clearFilters : undefined}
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
    </fieldset>
  );
}

function ProjectTaskHeader({
  project,
  count,
  options,
  newTask,
  filterControl,
}: {
  project: Project;
  count: number | undefined;
  options: DisplayOptions;
  newTask: ComposeContext;
  filterControl: ReactNode;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  return (
    <div className="mx-auto max-w-248">
      <ListHeader
        title={project.name}
        prefix={<span className="font-mono text-xs">{project.key}</span>}
        note={count}
        newTask={newTask}
        controls={
          <>
            {project.myRole === null ? <JoinTeam team={project} /> : null}
            <LayoutSwitch options={options} />
            {filterControl}
            <DisplayMenu options={options} />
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
  newTask,
  onClearFilters,
}: TeamView & {
  tasks: readonly ListedTask[];
  groupStatuses: readonly Status[];
  display: Display;
  newTask: ComposeContext;
  onClearFilters: (() => void) | undefined;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: actors } = useSuspenseQuery(everyActorQuery);
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { openComposer } = useCommandHost();
  const onBoard = display.layout === "board";
  const showEmptyGroups = display[emptyGroupsKey[display.layout]];
  const { label, types } = teamViews[viewType];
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
  const rows = taskRows(tasks, statuses, me.id);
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
  return (
    <div className="mx-auto max-w-248">
      <TaskList groups={groups} presentation={presentation} empty={empty} />
    </div>
  );
}
