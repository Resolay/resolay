import {
  type ActorId,
  type ChangeTimelineItem,
  createCommentRoute,
  type DiscussionComment,
  type Label,
  type Project,
  type ProjectId,
  subscribeToTaskRoute,
  type TaskDetail,
  type TimelineItem,
  type UpdateTask,
  unsubscribeFromTaskRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { isHiddenTask } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  useMutation,
  useQueryClient,
  useSuspenseQueries,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { lazy, type ReactNode, Suspense, useRef, useState } from "react";
import {
  actorsQuery,
  api,
  labelsQuery,
  membersQuery,
  meQuery,
  projectById,
  projectsQuery,
  statusesQuery,
  taskQuery,
  taskSubscribersQuery,
  timelineQuery,
} from "../api.ts";
import { describeChange, type Names } from "../changes.ts";
import { textOf } from "../forms.ts";
import { useActorNames } from "../names.ts";
import { rowsOf, type TimelineRow } from "../timeline.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { ErrorAlert } from "../ui/form-alert.tsx";
import {
  Markdown,
  type MarkdownEditorHandle,
  type MentionSource,
  useMentionSource,
} from "../ui/markdown.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu.tsx";
import { PriorityIcon, priorities, priorityOf } from "../ui/priority.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { When } from "../ui/when.tsx";
import { NotFound } from "./not-found.tsx";

const TaskDescription = lazy(async () => ({
  default: (await import("./task-description.tsx")).TaskDescription,
}));

export async function loadTask(
  queryClient: QueryClient,
  identifier: string,
): Promise<TaskDetail> {
  const [task, projects, timeline] = await Promise.all([
    queryClient.ensureQueryData(taskQuery(identifier)),
    queryClient.ensureQueryData(projectsQuery),
    queryClient.ensureQueryData(timelineQuery(identifier)),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(taskSubscribersQuery(identifier)),
  ]);
  const project = projectById(projects, task.projectId);
  if (!project) return task;
  await Promise.all([
    queryClient.ensureQueryData(membersQuery(project.key)),
    ...projectsOfHistory(task, timeline, projects).flatMap(({ key }) => [
      queryClient.ensureQueryData(statusesQuery(key)),
      queryClient.ensureQueryData(labelsQuery(key)),
    ]),
  ]);
  return task;
}

export function TaskScreen({ identifier }: { identifier: string }) {
  const { data: task } = useSuspenseQuery(taskQuery(identifier));
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const project = projectById(projects, task.projectId);
  if (!project) return <NotFound />;
  return <TaskDetailView task={task} project={project} />;
}

function projectsOfHistory(
  task: TaskDetail,
  timeline: readonly TimelineItem[],
  projects: readonly Project[],
): Project[] {
  const ids = new Set<ProjectId>([task.projectId]);
  for (const item of timeline) {
    const earlier =
      item.kind === "change" ? item.change.changes.projectId?.from : null;
    if (earlier) ids.add(earlier);
  }
  return projects.filter((project) => ids.has(project.id));
}

function useNames(task: TaskDetail): Names {
  const actor = useActorNames();
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: timeline } = useSuspenseQuery(timelineQuery(task.identifier));
  const homes = projectsOfHistory(task, timeline, projects);
  const statuses = useSuspenseQueries({
    queries: homes.map(({ key }) => statusesQuery(key)),
  });
  const labels = useSuspenseQueries({
    queries: homes.map(({ key }) => labelsQuery(key)),
  });
  const statusNames = new Map(
    statuses.flatMap(({ data }) =>
      data.map((each) => [each.id, each.name] as const),
    ),
  );
  const labelNames = new Map(
    labels.flatMap(({ data }) =>
      data.map((each) => [each.id, each.name] as const),
    ),
  );
  const taskNames = new Map(
    (task.graph?.nodes ?? []).flatMap((node) =>
      isHiddenTask(node) ? [] : [[node.id, node.identifier] as const],
    ),
  );
  return {
    actor,
    status: (id) => statusNames.get(id) ?? "a deleted status",
    label: (id) => labelNames.get(id) ?? "a deleted label",
    task: (id) => taskNames.get(id),
  };
}

function useTaskWrite(task: TaskDetail) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateTask) =>
      api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        body,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["tasks"] }),
  });
}

function TaskDetailView({
  task,
  project,
}: {
  task: TaskDetail;
  project: Project;
}) {
  const names = useNames(task);
  const write = useTaskWrite(task);
  const mentions = useMentionSource(project);
  return (
    <div className="mx-auto grid max-w-6xl gap-8 px-6 py-8 lg:grid-cols-[1fr_18rem]">
      <article className="min-w-0">
        <p className="flex items-center gap-2 font-mono text-xs text-ink-muted">
          <Link
            to="/projects/$key"
            params={{ key: project.key }}
            className="hover:text-ink"
          >
            {project.name}
          </Link>
          <span aria-hidden>›</span>
          {task.identifier}
        </p>
        <h1 className="mt-1 text-xl font-semibold tracking-tight">
          {task.title}
        </h1>
        <Suspense fallback={<div className="mt-4 min-h-16" />}>
          <TaskDescription key={task.id} task={task} mentions={mentions} />
        </Suspense>
        <ErrorAlert error={write.error} />
        <Timeline identifier={task.identifier} names={names} />
        <CommentForm
          key={task.id}
          identifier={task.identifier}
          mentions={mentions}
        />
      </article>
      <aside className="grid content-start gap-5">
        <Properties
          task={task}
          project={project}
          write={write}
          mentions={mentions}
        />
        <RelayTrail relay={task.relay ?? []} names={names} />
      </aside>
    </div>
  );
}

type TaskWrite = ReturnType<typeof useTaskWrite>;

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_1fr] items-center gap-2">
      <span className="text-[13px] text-ink-muted">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const pickerTrigger =
  "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-hover";

function Properties({
  task,
  project,
  write,
  mentions,
}: {
  task: TaskDetail;
  project: Project;
  write: TaskWrite;
  mentions: MentionSource;
}) {
  const actorName = useActorNames();
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const status = statuses.find((each) => each.id === task.statusId);
  const activeMembers = members.filter(
    ({ actor }) => actor.deactivatedAt === null,
  );
  return (
    <section aria-label="Properties" className="grid gap-1">
      <Property label="Status">
        <Menu>
          <MenuTrigger className={pickerTrigger} aria-label="Status">
            <StatusDot status={status} />
            {status?.name ?? "Unknown"}
          </MenuTrigger>
          <MenuContent align="start">
            {[...statuses]
              .sort((a, b) => a.position - b.position)
              .map((each) => (
                <MenuItem
                  key={each.id}
                  onSelect={() => write.mutate({ statusId: each.id })}
                >
                  <StatusDot status={each} />
                  {each.name}
                </MenuItem>
              ))}
          </MenuContent>
        </Menu>
      </Property>
      <Property label="Priority">
        <Menu>
          <MenuTrigger className={pickerTrigger} aria-label="Priority">
            <PriorityIcon priority={task.priority} />
            {priorityOf(task.priority).label}
          </MenuTrigger>
          <MenuContent align="start">
            {priorities.map((each) => (
              <MenuItem
                key={each.value}
                onSelect={() => write.mutate({ priority: each.value })}
              >
                <PriorityIcon priority={each.value} />
                {each.label}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </Property>
      <Property label="Assignee">
        <Menu>
          <MenuTrigger className={pickerTrigger} aria-label="Assignee">
            {task.assigneeId === null ? (
              "No assignee"
            ) : (
              <span className="truncate">
                <ActorName id={task.assigneeId} />
              </span>
            )}
          </MenuTrigger>
          <MenuContent align="start">
            <MenuItem onSelect={() => write.mutate({ assigneeId: null })}>
              No assignee
            </MenuItem>
            {activeMembers.map(({ actor }) => (
              <MenuItem
                key={actor.id}
                onSelect={() => write.mutate({ assigneeId: actor.id })}
              >
                {actor.displayName}
              </MenuItem>
            ))}
          </MenuContent>
        </Menu>
      </Property>
      <Property label="Delegate">
        <div className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate px-2 text-[13px]">
            {task.delegateId === null ? (
              "None"
            ) : (
              <ActorName id={task.delegateId} />
            )}
          </span>
          {task.delegateId === null ? null : (
            <Handoff
              task={task}
              mentions={mentions}
              title="Hand back"
              description={`The task goes back to ${task.assigneeId === null ? "nobody" : actorName(task.assigneeId)}.`}
              delegateId={null}
            />
          )}
        </div>
      </Property>
      <Property label="Labels">
        <LabelPicker task={task} project={project} write={write} />
      </Property>
      <div className="mt-2 flex flex-wrap gap-2">
        <Handoff
          task={task}
          mentions={mentions}
          title="Delegate to…"
          candidates={activeMembers
            .map(({ actor }) => actor)
            .filter(
              (actor) =>
                actor.id !== task.assigneeId && actor.id !== task.delegateId,
            )}
        />
        <MoveTask task={task} project={project} />
      </div>
    </section>
  );
}

function MoveTask({ task, project }: { task: TaskDetail; project: Project }) {
  const [open, setOpen] = useState(false);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const targets = projects.filter((each) => each.id !== project.id);
  if (targets.length === 0) return null;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button>Move to project…</Button>
      </DialogTrigger>
      {open ? (
        <MoveTaskForm
          task={task}
          project={project}
          targets={targets}
          onDone={() => setOpen(false)}
        />
      ) : null}
    </Dialog>
  );
}

function MoveTaskForm({
  task,
  project,
  targets,
  onDone,
}: {
  task: TaskDetail;
  project: Project;
  targets: Project[];
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const move = useMutation({
    mutationFn: (form: FormData) => {
      const target = targets.find(
        (each) => each.id === textOf(form, "projectId"),
      );
      if (target === undefined) throw new Error("Choose a project.");
      return api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        body: { projectId: target.id },
      });
    },
    onSuccess: async ({ task: moved }) => {
      await navigate({
        to: "/tasks/$identifier",
        params: { identifier: moved.identifier },
        replace: true,
      });
      queryClient.removeQueries({ queryKey: ["tasks", task.identifier] });
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  return (
    <DialogContent
      title={`Move ${task.identifier}`}
      description={`The task takes the next number of the project you choose, and ${task.identifier} keeps opening it. Labels of ${project.name} come off, and an assignee or delegate who is not a member there is cleared. Its sub-tasks move with it when all of them are in ${project.name}.`}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          move.mutate(new FormData(event.currentTarget), { onSuccess: onDone });
        }}
      >
        <SelectField label="Project" name="projectId" required defaultValue="">
          <option value="" disabled>
            Choose a project
          </option>
          {targets.map((each) => (
            <option key={each.id} value={each.id}>
              {each.name} ({each.key})
            </option>
          ))}
        </SelectField>
        <ErrorAlert error={move.error} />
        <Button type="submit" variant="primary" disabled={move.isPending}>
          Move
        </Button>
      </form>
    </DialogContent>
  );
}

function LabelPicker({
  task,
  project,
  write,
}: {
  task: TaskDetail;
  project: Project;
  write: TaskWrite;
}) {
  const { data: labels } = useSuspenseQuery(labelsQuery(project.key));
  const applied = labels.filter((label) => task.labelIds.includes(label.id));
  function toggle(label: Label) {
    const labelIds = task.labelIds.includes(label.id)
      ? task.labelIds.filter((id) => id !== label.id)
      : [
          ...applied
            .filter(
              (each) =>
                label.groupId === null || each.groupId !== label.groupId,
            )
            .map((each) => each.id),
          label.id,
        ];
    write.mutate({ labelIds });
  }
  return (
    <Menu>
      <MenuTrigger className={pickerTrigger} aria-label="Labels">
        {applied.length === 0 ? (
          <span className="text-ink-faint">No labels</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {applied.map((label) => (
              <LabelChip key={label.id} label={label} />
            ))}
          </span>
        )}
      </MenuTrigger>
      <MenuContent align="start">
        {labels.length === 0 ? (
          <MenuItem disabled>No labels in this project</MenuItem>
        ) : (
          labels.map((label) => (
            <MenuItem key={label.id} onSelect={() => toggle(label)}>
              <span
                aria-hidden
                className="size-2.5 rounded-full"
                style={{ backgroundColor: label.color }}
              />
              <span className="flex-1">{label.name}</span>
              {task.labelIds.includes(label.id) ? <span>✓</span> : null}
            </MenuItem>
          ))
        )}
      </MenuContent>
    </Menu>
  );
}

function LabelChip({ label }: { label: Label }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs">
      <span
        aria-hidden
        className="size-2 rounded-full"
        style={{ backgroundColor: label.color }}
      />
      {label.name}
    </span>
  );
}

type HandoffProps = {
  task: TaskDetail;
  title: string;
  mentions: MentionSource;
} & (
  | {
      delegateId: null;
      description: string;
    }
  | {
      candidates: { id: ActorId; displayName: string }[];
    }
);

function Handoff(props: HandoffProps) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant={"candidates" in props ? "secondary" : "ghost"}>
          {props.title}
        </Button>
      </DialogTrigger>
      {open ? <HandoffForm {...props} onDone={() => setOpen(false)} /> : null}
    </Dialog>
  );
}

function HandoffForm(props: HandoffProps & { onDone: () => void }) {
  const write = useTaskWrite(props.task);
  const candidates = "candidates" in props ? props.candidates : null;
  return (
    <DialogContent
      title={props.title}
      {...("description" in props ? { description: props.description } : {})}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const note = textOf(form, "note").trim();
          const delegateId =
            candidates === null
              ? null
              : (candidates.find((actor) => actor.id === textOf(form, "to"))
                  ?.id ?? null);
          write.mutate(
            { delegateId, ...(note === "" ? {} : { handoffNote: note }) },
            { onSuccess: props.onDone },
          );
        }}
      >
        {candidates === null ? null : (
          <SelectField label="Delegate" name="to" required defaultValue="">
            <option value="" disabled>
              Choose a member
            </option>
            {candidates.map((actor) => (
              <option key={actor.id} value={actor.id}>
                {actor.displayName}
              </option>
            ))}
          </SelectField>
        )}
        <MarkdownField
          label="Hand-off note"
          name="note"
          placeholder="What they need to know. Optional."
          mentions={props.mentions}
        />
        <ErrorAlert error={write.error} />
        <Button type="submit" variant="primary" disabled={write.isPending}>
          {candidates === null ? "Hand back" : "Delegate"}
        </Button>
      </form>
    </DialogContent>
  );
}

function HandoffNote({ item }: { item: ChangeTimelineItem }) {
  if (item.handoff === null) return null;
  return item.handoff.deletedAt === null ? (
    <div className="mt-1.5 rounded-md border-line border-l-2 bg-hover/60 px-3 py-2 text-[13px]">
      <Markdown source={item.handoff.body} />
    </div>
  ) : (
    <p className="mt-1.5 text-xs text-ink-faint">The note was deleted.</p>
  );
}

function RelayTrail({
  relay,
  names,
}: {
  relay: ChangeTimelineItem[];
  names: Names;
}) {
  return (
    <section aria-label="Relay trail">
      <h2 className="text-[13px] font-medium text-ink-muted">Relay trail</h2>
      {relay.length === 0 ? (
        <p className="mt-2 text-[13px] text-ink-faint">No hand-offs yet.</p>
      ) : (
        <ol className="mt-2 grid gap-3 border-line border-l pl-3">
          {relay.map((item) => (
            <li key={item.change.id} className="text-[13px]">
              <ChangeLine item={item} names={names} />
              <HandoffNote item={item} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function ChangeLine({
  item,
  names,
}: {
  item: ChangeTimelineItem;
  names: Names;
}) {
  return (
    <p>
      <span className="font-medium">{names.actor(item.change.actorId)}</span>{" "}
      <span className="text-ink-muted">
        {describeChange(item.change.changes, names).join(", ")}
      </span>{" "}
      <When at={item.change.createdAt} />
    </p>
  );
}

function Timeline({ identifier, names }: { identifier: string; names: Names }) {
  const { data: items } = useSuspenseQuery(timelineQuery(identifier));
  return (
    <section aria-label="Timeline" className="mt-10">
      <Subscription identifier={identifier} />
      <ol className="mt-3 grid gap-3">
        {rowsOf(items).map((row) => (
          <li key={keyOf(row)} className="text-[13px]">
            {row.kind === "change" ? (
              <>
                <ChangeLine item={row} names={names} />
                <HandoffNote item={row} />
              </>
            ) : row.kind === "comment" ? (
              <CommentCard comment={row.comment} names={names} />
            ) : (
              <ProgressRun comments={row.comments} names={names} />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Subscription({ identifier }: { identifier: string }) {
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: subscribers } = useSuspenseQuery(
    taskSubscribersQuery(identifier),
  );
  const subscribed = subscribers.some((person) => person.id === me.id);
  const toggle = useMutation({
    mutationFn: (subscribe: boolean) => {
      const params = { ref: identifier, userId: "me" as const };
      return subscribe
        ? api.request(subscribeToTaskRoute, { params })
        : api.request(unsubscribeFromTaskRoute, { params });
    },
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: taskSubscribersQuery(identifier).queryKey,
      }),
  });
  return (
    <>
      <div className="flex items-center gap-3">
        <h2 className="text-[13px] font-medium text-ink-muted">Activity</h2>
        <ul aria-label="Subscribers" className="ml-auto flex -space-x-1">
          {subscribers.map((person) => (
            <li
              key={person.id}
              title={person.displayName}
              className="grid size-6 place-items-center rounded-full border-2 border-canvas bg-hover text-[10px] font-semibold text-ink-muted"
            >
              <span aria-hidden>
                {person.displayName.slice(0, 1).toUpperCase()}
              </span>
              <span className="sr-only">{person.displayName}</span>
            </li>
          ))}
        </ul>
        <Button
          variant="ghost"
          disabled={toggle.isPending}
          onClick={() => toggle.mutate(!subscribed)}
        >
          {subscribed ? "Unsubscribe" : "Subscribe"}
        </Button>
      </div>
      <ErrorAlert error={toggle.error} />
    </>
  );
}

function CommentCard({
  comment,
  names,
}: {
  comment: DiscussionComment;
  names: Names;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
      <p className="flex items-baseline gap-2">
        <span className="font-medium">{names.actor(comment.authorId)}</span>
        <When at={comment.createdAt} />
      </p>
      {comment.deletedAt === null ? (
        <div className="mt-1">
          <Markdown source={comment.body} />
        </div>
      ) : (
        <p className="mt-1 text-ink-faint">The comment was deleted.</p>
      )}
    </div>
  );
}

function ProgressRun({
  comments,
  names,
}: {
  comments: [DiscussionComment, ...DiscussionComment[]];
  names: Names;
}) {
  const authors = [
    ...new Set(comments.map((comment) => names.actor(comment.authorId))),
  ];
  const latest = comments[comments.length - 1] ?? comments[0];
  return (
    <details className="group rounded-lg border border-line border-dashed px-3 py-2">
      <summary className="flex cursor-pointer items-baseline gap-2 text-ink-muted">
        <span>
          <span className="font-medium text-ink">{authors.join(", ")}</span>{" "}
          posted{" "}
          {comments.length === 1
            ? "a progress update"
            : `${comments.length} progress updates`}
        </span>
        <When at={latest.createdAt} />
      </summary>
      <ol className="mt-2 grid gap-2">
        {comments.map((comment) => (
          <li key={comment.id}>
            <CommentCard comment={comment} names={names} />
          </li>
        ))}
      </ol>
    </details>
  );
}

function keyOf(row: TimelineRow): string {
  if (row.kind === "change") return row.change.id;
  if (row.kind === "comment") return row.comment.id;
  return `progress-${row.comments[0].id}`;
}

function CommentForm({
  identifier,
  mentions,
}: {
  identifier: string;
  mentions: MentionSource;
}) {
  const queryClient = useQueryClient();
  const editor = useRef<MarkdownEditorHandle>(null);
  const typed = useRef("");
  const [body, setBody] = useState("");
  const edit = (markdown: string) => {
    typed.current = markdown;
    setBody(markdown);
  };
  const comment = useMutation({
    mutationFn: (text: string) =>
      api.request(createCommentRoute, {
        params: { ref: identifier },
        body: { body: text },
      }),
    onSuccess: async (_, sent) => {
      if (typed.current === sent) {
        editor.current?.setMarkdown("");
        edit("");
      }
      await queryClient.invalidateQueries({ queryKey: ["tasks", identifier] });
    },
  });
  const send = () => {
    const text = typed.current;
    if (!comment.isPending && text.trim() !== "") comment.mutate(text);
  };
  return (
    <form
      className="mt-6 grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <MarkdownField
        ref={editor}
        label="Comment"
        onChange={edit}
        onSubmit={send}
        mentions={mentions}
        placeholder="Leave a comment…"
      />
      <ErrorAlert error={comment.error} />
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary"
          disabled={comment.isPending || body.trim() === ""}
        >
          Comment
        </Button>
      </div>
    </form>
  );
}
