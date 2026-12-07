import {
  createTaskRoute,
  type Project,
  type ProjectId,
  type Status,
  type Task,
} from "@resolay/schema";
import type { QueryClient } from "@tanstack/react-query";
import {
  useMutation,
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
} from "../api.ts";
import { fieldErrors, textOf } from "../forms.ts";
import { useActorNames } from "../names.ts";
import { Button, buttonStyles } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import { useMentionSource } from "../ui/markdown.tsx";
import { PriorityIcon, priorities } from "../ui/priority.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useRowNavigation } from "../ui/use-row-navigation.ts";
import { NotFound } from "./not-found.tsx";

export type ProjectView = "list" | "board";

export async function loadProject(
  queryClient: QueryClient,
  project: Project,
): Promise<void> {
  await Promise.all([
    queryClient.ensureQueryData(projectTasksQuery(project.key)),
    queryClient.ensureQueryData(statusesQuery(project.key)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(membersQuery(project.key)),
  ]);
}

type StatusGroup = { status: Status; tasks: Task[] };

function groupByStatus(
  tasks: readonly Task[],
  statuses: readonly Status[],
): StatusGroup[] {
  return [...statuses]
    .sort((a, b) => a.position - b.position)
    .map((status) => ({
      status,
      tasks: tasks.filter((task) => task.statusId === status.id),
    }));
}

export function ProjectScreen({
  projectId,
  view,
}: {
  projectId: ProjectId | null;
  view: ProjectView;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project =
    projectId === null ? undefined : projectById(projects, projectId);
  if (!project) return <NotFound />;
  return <ProjectTasks project={project} view={view} />;
}

function ProjectTasks({
  project,
  view,
}: {
  project: Project;
  view: ProjectView;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: tasks } = useSuspenseQuery(projectTasksQuery(project.key));
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const groups = groupByStatus(tasks, statuses);
  const viewTab =
    "rounded-md px-2 py-1 text-[13px] font-medium text-ink-muted hover:bg-hover hover:text-ink aria-[current=page]:bg-hover aria-[current=page]:text-ink";

  return (
    <div className="px-4 py-6">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-2">
        <span className="font-mono text-xs text-ink-muted">{project.key}</span>
        <h1 className="text-base font-semibold">{project.name}</h1>
        <span className="text-ink-muted">{tasks.length}</span>
        <nav aria-label="Views" className="ml-4 flex gap-1">
          <Link
            to="/projects/$key"
            params={{ key: project.key }}
            search={{}}
            activeOptions={{ includeSearch: true }}
            className={viewTab}
          >
            List
          </Link>
          <Link
            to="/projects/$key"
            params={{ key: project.key }}
            search={{ view: "board" }}
            activeOptions={{ includeSearch: true }}
            className={viewTab}
          >
            Board
          </Link>
        </nav>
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
          <NewTask project={project} />
        </div>
      </div>
      {tasks.length === 0 ? (
        <div className="mt-24 text-center">
          <p className="font-medium">No tasks yet</p>
          <p className="mt-1 text-ink-muted">
            Create the first task of {project.name}.
          </p>
        </div>
      ) : view === "board" ? (
        <Board groups={groups} />
      ) : (
        <TaskList groups={groups.filter((group) => group.tasks.length > 0)} />
      )}
    </div>
  );
}

function TaskList({ groups }: { groups: StatusGroup[] }) {
  const listRef = useRowNavigation<HTMLDivElement>();
  return (
    <div ref={listRef} className="mx-auto mt-4 grid max-w-6xl gap-6">
      {groups.map(({ status, tasks }) => (
        <section key={status.id} aria-label={status.name}>
          <h2 className="flex items-center gap-2 px-2 pb-1 text-[13px] font-medium text-ink-muted">
            <StatusDot status={status} />
            {status.name}
            <span className="text-ink-faint">{tasks.length}</span>
          </h2>
          <ul className="overflow-hidden rounded-lg border border-line bg-surface">
            {tasks.map((task) => (
              <li
                key={task.id}
                className="border-line border-b last:border-b-0"
              >
                <TaskLink task={task} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function TaskLink({ task }: { task: Task }) {
  const actorName = useActorNames();
  return (
    <Link
      to="/tasks/$identifier"
      params={{ identifier: task.identifier }}
      data-row
      className="flex h-10 items-center gap-3 px-3 text-[13px] outline-offset-[-2px] hover:bg-hover focus-visible:bg-hover"
    >
      <PriorityIcon priority={task.priority} />
      <span className="w-20 shrink-0 font-mono text-xs text-ink-muted">
        {task.identifier}
      </span>
      <span className="min-w-0 flex-1 truncate">{task.title}</span>
      {task.isBlocked ? (
        <span className="shrink-0 text-xs text-danger">Blocked</span>
      ) : null}
      <span className="w-32 shrink-0 truncate text-right text-xs text-ink-muted">
        {task.holderId === null ? "Unassigned" : actorName(task.holderId)}
      </span>
    </Link>
  );
}

function Board({ groups }: { groups: StatusGroup[] }) {
  const actorName = useActorNames();
  return (
    <div className="mt-4 flex gap-3 overflow-x-auto px-2 pb-4">
      {groups.map(({ status, tasks }) => (
        <section
          key={status.id}
          aria-label={status.name}
          className="flex w-72 shrink-0 flex-col gap-2 rounded-lg bg-hover/60 p-2"
        >
          <h2 className="flex items-center gap-2 px-1 text-[13px] font-medium">
            <StatusDot status={status} />
            {status.name}
            <span className="text-ink-faint">{tasks.length}</span>
          </h2>
          <ul className="grid gap-2">
            {tasks.map((task) => (
              <li key={task.id}>
                <Link
                  to="/tasks/$identifier"
                  params={{ identifier: task.identifier }}
                  className="grid gap-1.5 rounded-md border border-line bg-surface p-2.5 text-[13px] shadow-xs hover:border-ink-faint"
                >
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-xs text-ink-muted">
                      {task.identifier}
                    </span>
                    {task.isBlocked ? (
                      <span className="text-xs text-danger">Blocked</span>
                    ) : null}
                  </span>
                  <span className="line-clamp-2">{task.title}</span>
                  <span className="flex items-center gap-2 text-xs text-ink-muted">
                    <PriorityIcon priority={task.priority} />
                    <span className="truncate">
                      {task.holderId === null
                        ? "Unassigned"
                        : actorName(task.holderId)}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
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
