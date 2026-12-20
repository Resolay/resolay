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
  type Grouping,
  type Layout,
  projectLayouts,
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
import { PageHeader } from "../ui/page-header.tsx";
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
          to: "/projects/$key",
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
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={project.name}
        prefix={
          <span className="font-mono text-xs text-ink-muted">
            {project.key}
          </span>
        }
        details={
          count === undefined ? null : (
            <span className="text-ink-muted">{count}</span>
          )
        }
        actions={
          <>
            {managesProject(project, me) ? (
              <Link
                to="/projects/$key/settings"
                params={{ key: project.key }}
                className={buttonStyles("ghost")}
              >
                Settings
              </Link>
            ) : null}
            <fieldset
              aria-label="Layout"
              className="flex items-center gap-0.5 rounded-md bg-surface ring-1 ring-line ring-inset"
            >
              {projectLayouts.map(({ value, label }) => (
                <Button
                  key={value}
                  variant="ghost"
                  aria-pressed={options.display.layout === value}
                  className="relative aria-pressed:bg-tint aria-pressed:text-ink aria-pressed:before:absolute aria-pressed:before:inset-x-2 aria-pressed:before:bottom-0 aria-pressed:before:h-0.5 aria-pressed:before:bg-primary"
                  onClick={() => options.change("layout", value)}
                >
                  {label}
                </Button>
              ))}
            </fieldset>
            <DisplayMenu options={options} />
            <NewTask project={project} />
          </>
        }
      />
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
  if (tasks.length === 0 && display.layout === "list") {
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
  const context = { statuses, activityDate: localActivityDate };
  const presentation = (grouping: Grouping) => ({
    fields: display,
    statusInHeading: grouping === "status",
    holder: "name" as const,
  });
  if (display.layout === "board") {
    const grouping = boardGrouping(display.taskGrouping);
    return (
      <TaskBoard
        groups={groupRows(rows, grouping, context)}
        presentation={presentation(grouping)}
        onNewTaskIn={(status) =>
          openComposer({ projectId: project.id, statusId: status.id })
        }
      />
    );
  }
  return (
    <div className="mx-auto max-w-6xl">
      <TaskList
        groups={withoutEmptyGroups(
          groupRows(rows, display.taskGrouping, context),
        )}
        presentation={presentation(display.taskGrouping)}
      />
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
