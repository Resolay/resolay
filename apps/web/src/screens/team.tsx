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
import { useLayoutEffect, useRef } from "react";
import {
  actorsQuery,
  managesProject,
  membersQuery,
  meQuery,
  projectById,
  projectsQuery,
  projectTasksQuery,
  statusesQuery,
  viewPreferencesQuery,
} from "../api.ts";
import {
  boardGrouping,
  type Display,
  emptyGroupsKey,
  type Layout,
  resolveDisplay,
  sortOf,
  storedDisplay,
  untouched,
} from "../display-options.ts";
import { useCommandHost, useComposeProject } from "../shell/command-host.tsx";
import {
  groupRows,
  inTeamView,
  localActivityDate,
  taskRows,
  teamViews,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { tabLink } from "../ui/tab-link.ts";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import {
  type DisplayOptions,
  useDisplayOptions,
} from "../ui/use-display-options.ts";
import { NotFound } from "./not-found.tsx";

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
  layout: Layout | undefined;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  if (!project) return <NotFound />;
  return <ProjectTasks key={project.id} project={project} {...view} />;
}

function ProjectTasks({
  layout,
  ...view
}: TeamView & { layout: Layout | undefined }) {
  const { project, viewType } = view;
  const navigate = useNavigate();
  useComposeProject(project.id);
  const saved = useDisplayOptions(
    { viewType, project: project.key },
    layout === undefined ? {} : { layout },
  );
  const options: DisplayOptions = {
    ...saved,
    change: (key, value) => {
      if (key === "layout" && layout !== undefined) {
        void navigate({ to: ".", search: {}, replace: true });
      }
      saved.change(key, value);
    },
  };
  const tasks = useQuery(
    projectTasksQuery(project.key, sortOf[options.display.viewOrdering]),
  );
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const shown = inTeamView(viewType, tasks.data ?? [], statuses);
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader
        {...view}
        count={tasks.data && shown.tasks.length}
        options={options}
      />
      <TeamViewTabs project={project} />
      {tasks.data !== undefined ? (
        <ProjectTaskResults
          {...view}
          tasks={shown.tasks}
          groupStatuses={shown.statuses}
          display={options.display}
        />
      ) : tasks.isError ? (
        <LoadError error={tasks.error} onRetry={() => void tasks.refetch()} />
      ) : (
        <div className="mx-auto max-w-6xl">
          <LoadingRows />
        </div>
      )}
    </div>
  );
}

function TeamViewTabs({ project }: { project: Project }) {
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const tabs = nav.current;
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
    <nav
      ref={nav}
      aria-label="Team views"
      className="mx-auto mt-3 flex max-w-6xl flex-wrap gap-1 px-1"
    >
      {TeamViewType.options.map((each) => (
        <Link
          key={each}
          to={teamViews[each].to}
          params={{ key: project.key }}
          activeOptions={{ exact: true, includeSearch: false }}
          className={tabLink}
        >
          {teamViews[each].label}
        </Link>
      ))}
    </nav>
  );
}

function ProjectTaskHeader({
  project,
  viewType,
  count,
  options,
}: TeamView & {
  count: number | undefined;
  options: DisplayOptions;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  return (
    <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-2">
      <span className="font-mono text-xs text-ink-muted">{project.key}</span>
      <h1 className="text-base font-semibold">{project.name}</h1>
      {count === undefined ? null : (
        <span className="text-ink-muted">{count}</span>
      )}
      <div className="ml-auto flex gap-2">
        {managesProject(project, me) ? (
          <Link
            to="/teams/$key/settings"
            params={{ key: project.key }}
            className={buttonStyles("ghost")}
          >
            Settings
          </Link>
        ) : null}
        <Link
          to="/projects"
          search={{ team: project.key }}
          className={buttonStyles("ghost")}
        >
          Projects
        </Link>
        <DisplayMenu options={options} />
        <NewTask project={project} viewType={viewType} />
      </div>
    </div>
  );
}

function ProjectTaskResults({
  project,
  viewType,
  tasks,
  groupStatuses,
  display,
}: TeamView & {
  tasks: readonly ListedTask[];
  groupStatuses: readonly Status[];
  display: Display;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { openComposer } = useCommandHost();
  const onBoard = display.layout === "board";
  const showEmptyGroups = display[emptyGroupsKey[display.layout]];
  if (tasks.length === 0 && !(onBoard && showEmptyGroups)) {
    const { label, types } = teamViews[viewType];
    return (
      <EmptyState
        title={types ? `No ${label.toLowerCase()} tasks` : "No tasks yet"}
        action={
          <NewTask project={project} viewType={viewType} label="Create task" />
        }
      >
        {types ? "Create a task in" : "Create the first task of"} {project.name}
        .
      </EmptyState>
    );
  }
  const rows = taskRows(tasks, statuses, me.id);
  const grouping = onBoard
    ? boardGrouping(display.taskGrouping)
    : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    statuses: groupStatuses,
    activityDate: localActivityDate,
  });
  const groups = showEmptyGroups ? allGroups : withoutEmptyGroups(allGroups);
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
        onNewTaskIn={(status) =>
          openComposer({ projectId: project.id, statusId: status.id })
        }
      />
    );
  }
  return (
    <div className="mx-auto max-w-6xl">
      <TaskList groups={groups} presentation={presentation} />
    </div>
  );
}

function NewTask({
  project,
  viewType,
  label = "New task",
}: TeamView & { label?: string }) {
  const { openComposer } = useCommandHost();
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const status =
    viewType === "activeTasks" &&
    statuses.find(({ type }) => type === "unstarted");
  return (
    <Button
      variant="primary"
      onClick={() =>
        openComposer({
          projectId: project.id,
          ...(status && { statusId: status.id }),
        })
      }
    >
      {label}
    </Button>
  );
}
