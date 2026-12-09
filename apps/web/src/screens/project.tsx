import {
  createTaskRoute,
  type ListedTask,
  type Project,
  type ProjectId,
} from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import {
  actorsQuery,
  api,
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
  resolveDisplay,
  sortOf,
  storedDisplay,
  untouched,
} from "../display-options.ts";
import { fieldErrors, textOf } from "../forms.ts";
import {
  groupRows,
  localActivityDate,
  taskRows,
  withoutEmptyGroups,
} from "../task-list.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { DisplayMenu } from "../ui/display-menu.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { LoadError } from "../ui/load-error.tsx";
import { LoadingRows } from "../ui/loading-rows.tsx";
import { useMentionSource } from "../ui/markdown.tsx";
import { priorities } from "../ui/priority.tsx";
import { TaskBoard, TaskList } from "../ui/task-views.tsx";
import { TextField } from "../ui/text-field.tsx";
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
    <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-2">
      <span className="font-mono text-xs text-ink-muted">{project.key}</span>
      <h1 className="text-base font-semibold">{project.name}</h1>
      {count === undefined ? null : (
        <span className="text-ink-muted">{count}</span>
      )}
      <div className="ml-auto flex gap-2">
        {managesProject(project, me) ? (
          <Link
            to="/projects/$key/settings"
            params={{ key: project.key }}
            className={buttonStyles("ghost")}
          >
            Settings
          </Link>
        ) : null}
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
  if (tasks.length === 0) {
    return (
      <EmptyState title="No tasks yet">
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

function NewTask({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="primary">New task</Button>
      </DialogTrigger>
      {open ? <NewTaskForm project={project} /> : null}
    </Dialog>
  );
}

function NewTaskForm({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const mentions = useMentionSource(project);
  const create = useMutation({
    mutationFn: (form: FormData) => {
      const assigneeId = members.find(
        ({ actor }) => actor.id === textOf(form, "assigneeId"),
      )?.actor.id;
      return api.request(createTaskRoute, {
        body: {
          projectId: project.id,
          title: textOf(form, "title"),
          description: textOf(form, "description"),
          priority: Number(textOf(form, "priority")),
          ...(assigneeId === undefined ? {} : { assigneeId }),
        },
      });
    },
    onSuccess: async ({ task }) => {
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
      await navigate({
        to: "/tasks/$identifier",
        params: { identifier: task.identifier },
      });
    },
  });
  const errors = fieldErrors(create.error);
  return (
    <DialogContent title={`New task in ${project.name}`}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          create.mutate(new FormData(event.currentTarget));
        }}
      >
        <TextField
          label="Title"
          name="title"
          required
          maxLength={500}
          autoComplete="off"
          error={errors.get("/title")}
        />
        <MarkdownField
          label="Description"
          name="description"
          placeholder="Add description…"
          mentions={mentions}
          error={errors.get("/description")}
        />
        <div className="grid grid-cols-2 gap-3">
          <SelectField label="Priority" name="priority" defaultValue="0">
            {priorities.map((priority) => (
              <option key={priority.value} value={priority.value}>
                {priority.label}
              </option>
            ))}
          </SelectField>
          <SelectField label="Assignee" name="assigneeId" defaultValue="">
            <option value="">No assignee</option>
            {members
              .filter(({ actor }) => actor.deactivatedAt === null)
              .map(({ actor }) => (
                <option key={actor.id} value={actor.id}>
                  {actor.displayName}
                </option>
              ))}
          </SelectField>
        </div>
        <ErrorAlert error={create.error} />
        <Button type="submit" variant="primary" disabled={create.isPending}>
          Create task
        </Button>
      </form>
    </DialogContent>
  );
}
