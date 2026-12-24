import type { ListedTask, Project, ProjectId } from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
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
  localActivityDate,
  taskRows,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import {
  type DisplayOptions,
  useDisplayOptions,
} from "../ui/use-display-options.ts";
import { NotFound } from "./not-found.tsx";

const allTasksOf = (project: Project) =>
  ({ viewType: "allTasks", project: project.key }) as const;

export async function loadProject(
  queryClient: QueryClient,
  project: Project,
): Promise<void> {
  await Promise.all([
    queryClient
      .ensureQueryData(viewPreferencesQuery(allTasksOf(project)))
      .then((records) => {
        const { viewOrdering } = resolveDisplay(
          "allTasks",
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
  layout,
}: {
  projectId: ProjectId | null;
  layout: Layout | undefined;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  if (!project) return <NotFound />;
  return <ProjectTasks key={project.id} project={project} layout={layout} />;
}

function ProjectTasks({
  project,
  layout,
}: {
  project: Project;
  layout: Layout | undefined;
}) {
  const navigate = useNavigate();
  useComposeProject(project.id);
  const saved = useDisplayOptions(
    allTasksOf(project),
    layout === undefined ? {} : { layout },
  );
  const options: DisplayOptions = {
    ...saved,
    change: (key, value) => {
      if (key === "layout" && layout !== undefined) {
        void navigate({
          to: "/teams/$key",
          params: { key: project.key },
          search: {},
          replace: true,
        });
      }
      saved.change(key, value);
    },
  };
  const tasks = useQuery(
    projectTasksQuery(project.key, sortOf[options.display.viewOrdering]),
  );
  return (
    <div className="px-4 py-6">
      <ProjectTaskHeader
        project={project}
        count={tasks.data?.length}
        options={options}
      />
      {tasks.data !== undefined ? (
        <ProjectTaskResults
          project={project}
          tasks={tasks.data}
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

function ProjectTaskHeader({
  project,
  count,
  options,
}: {
  project: Project;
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
        <NewTask project={project} />
      </div>
    </div>
  );
}

function ProjectTaskResults({
  project,
  tasks,
  display,
}: {
  project: Project;
  tasks: ListedTask[];
  display: Display;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { openComposer } = useCommandHost();
  const onBoard = display.layout === "board";
  const showEmptyGroups = display[emptyGroupsKey[display.layout]];
  if (tasks.length === 0 && !(onBoard && showEmptyGroups)) {
    return (
      <EmptyState
        title="No tasks yet"
        action={<NewTask project={project} label="Create task" />}
      >
        Create the first task of {project.name}.
      </EmptyState>
    );
  }
  const rows = taskRows(tasks, statuses, me.id);
  const grouping = onBoard
    ? boardGrouping(display.taskGrouping)
    : display.taskGrouping;
  const allGroups = groupRows(rows, grouping, {
    statuses,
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
  label = "New task",
}: {
  project: Project;
  label?: string;
}) {
  const { openComposer } = useCommandHost();
  return (
    <Button
      variant="primary"
      onClick={() => openComposer({ projectId: project.id })}
    >
      {label}
    </Button>
  );
}
