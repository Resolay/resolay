import {
  type ActorId,
  type ChangeTimelineItem,
  type CommentId,
  type DiscussionComment,
  deleteCommentRoute,
  type Label,
  type Outcome,
  type OutcomeId,
  type Project,
  type ProjectId,
  readTaskNotificationsRoute,
  restoreTaskRoute,
  type Status,
  subscribeToTaskRoute,
  type TaskChangeId,
  type TaskDetail,
  type TaskId,
  type Timeline,
  type TimelineItem,
  type UpdateTask,
  unsubscribeFromTaskRoute,
  updateCommentRoute,
  updateTaskRoute,
} from "@resolay/schema";
import { idempotencyKey, isHiddenTask, isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQueries,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  actorsQuery,
  agentsQuery,
  api,
  captureSession,
  connectionEventsQuery,
  discardRefusedOutcome,
  enqueueInbox,
  everyActorQuery,
  inboxScope,
  invalidateOutcomeProgress,
  labelsQuery,
  managesProject,
  membersQuery,
  meQuery,
  offlineMessage,
  outcomeQuery,
  outcomesQuery,
  projectById,
  projectsQuery,
  refreshInbox,
  saveArchived,
  saveChange,
  showSavedTask,
  statusesQuery,
  taskQuery,
  taskSubscribersQuery,
  timelineQuery,
  usersQuery,
  valuesBehind,
} from "../api.ts";
import { describeChange, moveReason, type Names } from "../changes.ts";
import { findComments } from "../commands.ts";
import {
  type DraftSlot,
  keepCommentDraft,
  keptCommentDraft,
  keptCommentDrafts,
  keptDetail,
  keptTaskDrafts,
  restoreCommentDraft,
} from "../comment-draft.ts";
import { readVisitKey } from "../follow-changes.ts";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { handedBack, handOffOnce } from "../hand-back.ts";
import { serverName } from "../inbox.ts";
import { useActorNames } from "../names.ts";
import {
  focusPageHeading,
  useComposeProject,
  usePageCommands,
  watchFocus,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import type { CopyKey, TaskKey } from "../shell-keys.ts";
import type { UndoChange } from "../task-undo.ts";
import { inTurn } from "../task-writes.ts";
import {
  becomesOwner,
  delegateCandidates,
  useTeamActors,
} from "../team-actors.ts";
import {
  ACTIVITY_HEAD_COUNT,
  hiddenHasTarget,
  initialHiddenCount,
  rowsOf,
  sliceActivity,
  type TimelineRow,
} from "../timeline.ts";
import { ActorLink, useActorLookup } from "../ui/actor-name.tsx";
import { ActorChoices, DelegateOptions } from "../ui/actor-picker.tsx";
import { useAgentMentions } from "../ui/agent-mention.tsx";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { DateField } from "../ui/date-field.tsx";
import {
  DetailDisclosure,
  Property,
  pickerTrigger,
} from "../ui/detail-properties.tsx";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog.tsx";
import {
  HolderTime,
  type StatusNames,
  StatusTime,
  TimeInStatus,
} from "../ui/elapsed.tsx";
import { MarkdownField, SelectField } from "../ui/fields.tsx";
import { FindComments } from "../ui/find-comments.tsx";
import { DraftWarning, ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { AgentsIcon } from "../ui/icons.tsx";
import { LabelChoices, toggledLabel } from "../ui/label-choices.tsx";
import {
  AfterMarkdown,
  Markdown,
  type MarkdownEditorHandle,
  MarkdownExcerpt,
  type MentionSource,
  markdownViewQuery,
  TaskDescription,
  useMentionSource,
} from "../ui/markdown.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  useWriteTrigger,
} from "../ui/menu.tsx";
import { NewerVersion } from "../ui/newer-version.tsx";
import { PriorityChoices, PriorityIcon, priorityOf } from "../ui/priority.tsx";
import { PullRequests, RowActions } from "../ui/pull-requests.tsx";
import { useReactions } from "../ui/reactions.tsx";
import { commandShortcut } from "../ui/shortcut-help.tsx";
import { StatusChoices, StatusDot } from "../ui/status-dot.tsx";
import { taskCopyCommands } from "../ui/task-copy.ts";
import { DueDate } from "../ui/task-views.tsx";
import { UnsentTexts } from "../ui/unsent-texts.tsx";
import { useNarrow } from "../ui/use-narrow.ts";
import { useOnline } from "../ui/use-online.ts";
import { useTaskKeys } from "../ui/use-task-keys.ts";
import { ShortWhen } from "../ui/when.tsx";
import {
  changedSince,
  forgetText,
  lostTask,
  sendText,
  useUnsent,
} from "../unsent.ts";
import { AgentMentionBox } from "./agent-mention-box.tsx";
import { CommentThread } from "./comment-thread.tsx";
import { HandedBackBox, useHandedBack } from "./handed-back.tsx";
import { UndoNotice, useOpenedNotification } from "./inbox.tsx";
import { NotFound } from "./not-found.tsx";
import {
  BlockerOpener,
  DelegatedTo,
  ParentLink,
  TaskRelations,
  useRelations,
} from "./task-relations.tsx";
import { TaskTitle } from "./task-title.tsx";

export async function loadTask(
  queryClient: QueryClient,
  identifier: string,
): Promise<TaskDetail> {
  const [task, projects, timeline, me] = await Promise.all([
    queryClient.ensureQueryData(taskQuery(identifier)),
    queryClient.ensureQueryData(projectsQuery),
    queryClient.ensureQueryData(timelineQuery(identifier)),
    queryClient.ensureQueryData(meQuery),
    queryClient.ensureQueryData(actorsQuery),
    queryClient.ensureQueryData(taskSubscribersQuery(identifier)),
  ]);
  const project = projectById(projects, task.projectId);
  if (!project) return task;
  if (task.outcomeId)
    void queryClient.prefetchQuery(outcomeQuery(me.id, task.outcomeId));
  const returned = handedBack(timeline.data, task, me.id);
  await Promise.all([
    returned?.item.handoff?.deletedAt === null &&
      queryClient.prefetchQuery(markdownViewQuery),
    queryClient.ensureQueryData(membersQuery(project.key)),
    ...projectsOfHistory(task, timeline.data, projects).flatMap(({ key }) => [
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
  const context = useCallback((line: HTMLDivElement | null) => {
    if (!line) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    const screen = line.parentElement;
    const check = () => {
      const anchor = screen?.querySelector("[data-task-actions-anchor]");
      const top = anchor?.getBoundingClientRect().top ?? Infinity;
      line.classList.toggle(
        "invisible",
        top > line.getBoundingClientRect().top,
      );
    };
    check();
    const reveal = ({ target }: FocusEvent) => {
      if (target instanceof Element && !line.classList.contains("invisible"))
        target.scrollIntoView({ block: "nearest" });
    };
    screen?.addEventListener("focusin", reveal, { signal });
    window.addEventListener("scroll", check, { signal, passive: true });
    window.addEventListener("resize", check, { signal });
    return () => listeners.abort();
  }, []);
  if (!project)
    return (
      <>
        <NotFound />
        <UnsentComment taskId={task.id} />
      </>
    );
  return (
    <>
      <div
        ref={context}
        data-task-context
        aria-hidden
        className="invisible pointer-events-none sticky top-12 z-20 -mb-8 h-8 truncate border-line border-b bg-surface pr-16 pl-6 text-[13px] leading-8 sidebar:top-0"
      >
        <bdi dir="ltr">{task.identifier}</bdi> · <bdi>{task.title}</bdi>
      </div>
      <TaskDetailView key={task.id} task={task} project={project} />
    </>
  );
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

function useNames(task: TaskDetail): StatusNames {
  const actor = useActorNames();
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: timeline } = useSuspenseQuery({
    ...timelineQuery(task.identifier),
    select: ({ data }) => data,
  });
  const homes = projectsOfHistory(task, timeline, projects);
  const outcomeIds = new Set<OutcomeId>();
  for (const item of timeline) {
    if (item.kind !== "change") continue;
    const change = item.change.changes.outcomeId;
    if (change?.from) outcomeIds.add(change.from);
    if (change?.to) outcomeIds.add(change.to);
  }
  const outcomes = useQueries({
    queries: [...outcomeIds].map((id) => outcomeQuery(me.id, id)),
  });
  const outcomeNames = new Map(
    outcomes.flatMap(({ isSuccess, isFetchedAfterMount, data }) =>
      isSuccess && isFetchedAfterMount ? [[data.id, data.name] as const] : [],
    ),
  );
  const pending = [...outcomeIds].filter((_, i) => outcomes[i]?.isFetching);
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
    knownStatus: (id) => statusNames.get(id),
    label: (id) => labelNames.get(id) ?? "a deleted label",
    task: (id) => taskNames.get(id),
    outcome: (id) =>
      outcomeNames.get(id) ?? (pending.includes(id) ? "" : undefined),
  };
}

type TaskChange = (seen: TaskDetail) => UpdateTask;

export function useTaskWrite(
  task: TaskDetail | undefined,
  project?: Project,
  wait = true,
  save = saveChange,
) {
  const queryClient = useQueryClient();
  const notice = useContext(UndoNotice);
  const [error, setError] = useState<Error | null>(null);
  const write = useMutation({
    mutationFn: (change: TaskChange) => {
      if (!task) throw new Error("No task to change.");
      const session = captureSession(queryClient);
      return inTurn(task.id, async () => {
        const seen =
          queryClient.getQueryData(taskQuery(task.identifier).queryKey) ?? task;
        const body = change(seen);
        try {
          const written = await save(seen, body);
          if (seen.outcomeId !== written.task.outcomeId)
            invalidateOutcomeProgress(queryClient, session, seen.outcomeId);
          if (written.repeated && wait) return written;
          showSavedTask(queryClient, written.task, session);
          return written;
        } catch (caught) {
          await discardRefusedOutcome(
            queryClient,
            session,
            project?.key,
            body.outcomeId,
            caught,
          );
          throw caught;
        }
      });
    },
    onMutate: () => {
      setError(null);
      return captureSession(queryClient);
    },
    onSuccess: async ({ task: saved, repeated }, _, session) => {
      if (!session?.isCurrent()) return;
      const lists = queryClient.invalidateQueries({ queryKey: ["tasks"] });
      if (wait) await lists;
      if (wait && repeated) showSavedTask(queryClient, saved, session);
    },
    onError: (caught, _, session) => {
      if (!task || !session?.isCurrent()) return;
      if (!isProblem(caught, "precondition-failed")) {
        setError(caught);
        return;
      }
      setError(changedSince(task));
      return queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  const { mutate, mutateAsync, isPending } = write;
  const record = (
    change: UndoChange,
    apply: TaskChange,
    refused?: () => void,
  ) => {
    const sent = mutateAsync(apply).then(
      ({ before, task: saved }) => [{ before, saved }],
      () => {
        refused?.();
        return [];
      },
    );
    void notice?.record(change, sent);
    return sent;
  };
  return { mutate, mutateAsync, record, isPending, error };
}

type TaskWrite = ReturnType<typeof useTaskWrite>;

function useReadTaskNotifications(
  identifier: string,
  timeline: Timeline,
  isFetching: boolean,
  refetch: () => Promise<{ isError: boolean }>,
) {
  const queryClient = useQueryClient();
  const changing = useIsMutating({
    predicate: ({ options }) => options.mutationKey !== readVisitKey,
  });
  const attempted = useRef(-1);
  const confirmed = useRef(-1);
  const failed = useRef(false);
  const [ready, setReady] = useState(
    () => document.visibilityState === "visible" && document.hasFocus(),
  );
  const { mutate, isPending } = useMutation({
    mutationKey: readVisitKey,
    scope: inboxScope,
    mutationFn: (eventSeq: number) =>
      enqueueInbox(queryClient, `task:${identifier}`, () =>
        api.request(readTaskNotificationsRoute, {
          params: { ref: identifier },
          body: { upToEventSeq: eventSeq },
        }),
      ),
    onMutate: () => captureSession(queryClient),
    onSuccess: (_, seq) => {
      confirmed.current = seq;
      failed.current = false;
    },
    onError: () => {
      failed.current = true;
    },
    onSettled: (_, error, __, session) => {
      if (!session?.isCurrent()) return;
      if (!error) void queryClient.cancelQueries({ queryKey: [inboxScope.id] });
      void refreshInbox(queryClient);
    },
  });
  useEffect(() => {
    let active = true;
    const onVisible = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus())
        return;
      if (failed.current) attempted.current = confirmed.current;
      failed.current = false;
      setReady(false);
      void refetch().then(({ isError }) => {
        if (active && !isError) setReady(true);
      });
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refetch]);
  useEffect(() => {
    if (
      !ready ||
      isPending ||
      changing > 0 ||
      isFetching ||
      document.visibilityState !== "visible" ||
      !document.hasFocus() ||
      timeline.lastSeq === undefined ||
      timeline.lastSeq <= attempted.current
    )
      return;
    attempted.current = timeline.lastSeq;
    failed.current = false;
    mutate(timeline.lastSeq);
  }, [ready, isPending, changing, isFetching, timeline.lastSeq, mutate]);
}

function TaskDetailView({
  task,
  project,
}: {
  task: TaskDetail;
  project: Project;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const names = useNames(task);
  const {
    data: timeline,
    isFetching,
    refetch,
  } = useSuspenseQuery(timelineQuery(task.identifier));
  useReadTaskNotifications(task.identifier, timeline, isFetching, refetch);
  const mentions = useMentionSource(project);
  const taskCopy = useTaskCopy(task);
  const relations = useRelations(task);
  const returned = useHandedBack(task, project, timeline.data);
  const narrow = useNarrow();
  const notification = useOpenedNotification(task.id, task.identifier, narrow);
  useComposeProject(project.id);
  const unsent = useUnsent().filter(
    ({ taskId, state }) => taskId === task.id && state,
  );
  const [underTitle, setUnderTitle] = useState<HTMLElement | null>(null);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const archive = useArchive(task);
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-6 py-8 lg:grid-cols-[minmax(0,1fr)_var(--spacing-details)] lg:grid-rows-[auto_auto_1fr] lg:gap-x-10">
      <TaskHeader
        task={task}
        project={project}
        archive={archive}
        actionsRef={setActions}
        notificationActions={notification.actions}
      />
      {notification.bar && (
        <div
          data-notification-bar
          className="sticky top-20 z-20 -mx-6 -mt-4 space-y-1 border-line border-b bg-surface px-6 py-1 sidebar:top-8"
        >
          {notification.bar}
        </div>
      )}
      {narrow && (
        <div ref={setUnderTitle} className="-mx-2 -my-4 flex flex-wrap" />
      )}
      <div className="min-w-0 lg:col-start-1 lg:row-start-2">
        <Suspense fallback={null}>
          <HandedBackBox
            {...{ task, mentions, returned, onSent: notification.onGiveBack }}
          />
        </Suspense>
        {relations.duplicateLink}
        <TaskDescription key={task.id} task={task} mentions={mentions} />
        <BlockerOpener value={relations.addBlocker}>
          <TaskRelations task={task} project={project} />
        </BlockerOpener>
      </div>
      <div className="grid min-w-0 grid-cols-1 content-start gap-6 lg:col-start-2 lg:row-span-3 lg:row-start-1">
        <Properties
          task={task}
          project={project}
          mentions={mentions}
          underTitle={underTitle}
          actions={(handoffs) =>
            actions &&
            createPortal(
              <TaskActions
                {...{ task, project, taskCopy, archive, relations, handoffs }}
              />,
              actions,
            )
          }
        />
        <TimeInStatus key={task.id} timeline={timeline.data} names={names} />
        <PullRequests task={task} />
      </div>
      <div className="min-w-0 pt-4 lg:col-start-1 lg:row-start-3">
        <AgentMentionBox key={`mention-${task.id}`} taskId={task.id} />
        <Activity
          key={task.id}
          taskId={task.id}
          identifier={task.identifier}
          names={names}
          mentions={mentions}
        />
        {me.role === "admin" && <AppConnections task={task} names={names} />}
        <UnsentTexts texts={unsent} />
        <CommentForm
          key={task.id}
          taskId={task.id}
          archived={task.archivedAt !== null}
          identifier={task.identifier}
          mentions={mentions}
          hint={returned?.hint}
        />
      </div>
    </div>
  );
}

function TaskHeader({
  task,
  project,
  archive,
  actionsRef,
  notificationActions,
}: {
  task: TaskDetail;
  project: Project;
  archive: ReturnType<typeof useArchive>;
  actionsRef: (element: HTMLDivElement | null) => void;
  notificationActions: ReactNode;
}) {
  usePageCommands(task.identifier, () => [archive, findComments]);
  return (
    <header className="@container grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-2 *:not-[h1,button]:col-span-full lg:col-start-1 lg:row-start-1">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <nav
          aria-label="Breadcrumb"
          className="min-w-0 flex-1 @max-[16rem]:basis-full"
        >
          <ol className="flex min-w-0 items-center gap-2 text-[13px] text-ink-muted">
            <li className="flex min-w-0 items-center gap-2">
              <Link
                to="/teams/$key"
                params={{ key: project.key }}
                className="truncate hover:text-ink"
              >
                {project.name}
              </Link>
              <span aria-hidden>›</span>
            </li>
            <li className="shrink-0">
              <span aria-current="page" className="font-mono text-xs">
                {task.identifier}
              </span>
            </li>
          </ol>
        </nav>
        <button
          type="button"
          onClick={() =>
            document.querySelector<HTMLElement>("[data-new-comment]")?.focus()
          }
          className="inline-flex h-8 items-center text-[13px] text-ink-muted underline @max-[16rem]:grow any-pointer-coarse:h-11 lg:hidden"
        >
          Write a comment
        </button>
        <div
          ref={actionsRef}
          data-task-actions-anchor
          className="flex min-h-8 min-w-8 items-center"
        />
      </div>
      <ParentLink task={task} />
      <TaskTitle task={task} />
      {task.archivedAt === null ? null : (
        <div className="flex items-center gap-3 rounded-md border border-line bg-hover px-3 py-1.5">
          <p className="flex-1">This task is archived.</p>
          <Button
            onClick={() => {
              focusPageHeading();
              archive.run();
            }}
          >
            Restore
          </Button>
        </div>
      )}
      <ErrorAlert error={archive.error} />
      {notificationActions}
    </header>
  );
}

type Picker =
  | Exclude<TaskKey, "take" | "comment" | "move" | CopyKey>
  | "hand-back";
type HandoffAction = { label: string; run: () => void };

function Properties({
  task,
  project,
  mentions,
  underTitle,
  actions,
}: {
  task: TaskDetail;
  project: Project;
  mentions: MentionSource;
  underTitle: HTMLElement | null;
  actions: (handoffs: HandoffAction[]) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [picker, setPicker] = useState<Picker | null>(null);
  const fromActions = useRef(false);
  const dueFrom = useRef<HTMLElement | null>(null);
  if (picker === "hand-back" && task.delegateId === null) setPicker(null);
  const lastDueOn = useRef<string | null>(undefined);
  const write = useTaskWrite(task, project, false);
  const above = useTaskWrite(task, project, false);
  const titled = underTitle ? above : write;
  const [pending, setPending] = useState<Picker[]>([]);
  const set = async (name: Picker, change: UpdateTask) => {
    if (pending.includes(name)) return;
    setPending((all) => [...all, name]);
    await titled.record(change, (seen) => {
      if (valuesBehind(change, seen) !== valuesBehind(change, task))
        throw changedSince(task);
      return change;
    });
    setPending((all) => all.filter((item) => item !== name));
  };
  const trigger = (name: Picker) => ({
    "aria-busy": pending.includes(name),
    "aria-disabled": pending.includes(name),
    className: `${pickerTrigger} aria-busy:cursor-progress! aria-busy:transition-opacity aria-busy:delay-300 aria-busy:opacity-50`,
  });
  const pickerState = (name: Picker) => ({
    open: picker === name,
    onOpenChange: (open: boolean) => {
      if (open && pending.includes(name)) return;
      if (open) {
        fromActions.current = false;
        dueFrom.current = null;
        (document.activeElement as HTMLElement).blur();
      }
      setPicker(open ? name : null);
    },
  });
  const { data: statuses } = useSuspenseQuery(statusesQuery(project.key));
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const status = statuses.find((each) => each.id === task.statusId);
  const statusName = status?.name ?? "Unknown";
  const priorityLabel = priorityOf(task.priority).label;
  const assigneeGroups = useTeamActors(project, members);
  const hasAgent = assigneeGroups.members.some((a) => a.kind === "agent");
  const candidates = delegateCandidates(
    assigneeGroups,
    task.assigneeId,
    task.delegateId,
  );
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: labels } = useSuspenseQuery(labelsQuery(project.key));
  const online = useOnline();
  const people = online ? Object.values(assigneeGroups).flat() : [];
  const canTake =
    task.assigneeId !== me.id && people.some(({ id }) => id === me.id);
  let backLabel = "End delegation";
  if (task.assigneeId === me.id) backLabel = "Take back";
  else if (task.delegateId === me.id && task.assigneeId)
    backLabel = "Hand back";
  const returnToActions = (event: Event) => {
    event.preventDefault();
    document
      .querySelector<HTMLElement>("[data-task-actions-trigger]")
      ?.focus({ preventScroll: true });
  };
  const take = () => set("assignee", { assigneeId: me.id });
  const assign = { id: "take", label: "Assign to me", run: take };
  const openPicker = (name: Picker, scroll = true, event?: Event) => {
    if (pending.includes(name)) return;
    fromActions.current = !scroll;
    const from = event?.target;
    dueFrom.current = from instanceof HTMLElement ? from : null;
    if (!scroll) {
      setPicker(name);
      return;
    }
    const moved = ["status", "priority", "assignee"].includes(name);
    if (!underTitle || !moved) flushSync(() => setExpanded(true));
    const property = name === "hand-back" ? "delegate" : name;
    document
      .querySelector(`[data-property^="${property}" i]`)
      ?.scrollIntoView({ block: "nearest" });
    setPicker(name);
  };
  const choices: [Picker, string, boolean][] = [
    ["status", "Change status…", true],
    ["priority", "Change priority…", true],
    ["due", "Change due date…", true],
    ["assignee", "Change assignee…", people.length > 0],
    ["labels", "Change labels…", online && labels.length > 0],
    ["project", "Change project…", online && task.archivedAt === null],
    [
      "delegate",
      "Delegate to…",
      online && (candidates.members.length > 0 || candidates.others.length > 0),
    ],
    ["hand-back", backLabel, online && task.delegateId !== null],
  ];
  usePageCommands(task.identifier, () => [
    ...choices
      .filter(([, , offered]) => offered)
      .map(([name, label]) => ({
        id: `change-${name}`,
        label,
        ...commandShortcut(name),
        run: () => openPicker(name),
      })),
    ...(canTake ? [{ ...assign, ...commandShortcut(assign.id) }] : []),
  ]);
  useTaskKeys((key, event) => {
    if (!online || task.archivedAt !== null) return;
    const choice = choices.find(([name]) => name === key);
    if (!(choice || key === "take")) return;
    const link =
      event.target instanceof Element &&
      event.target.closest('a[href^="/tasks/"]');
    if (link && link.getAttribute("href") !== `/tasks/${task.identifier}`)
      return;
    event.preventDefault();
    if (choice) openPicker(choice[0], true, event);
    else if (canTake) take();
  });
  const lookup = useActorLookup();
  const row = { task, status: status ?? null };
  const holderTime = <HolderTime row={row} inWords className="px-2" />;
  const dueProblem = errorAt(fieldErrors(write.error), "/dueOn");
  const { actor: assigned, name: assignee } = lookup(
    task.assigneeId,
    task.assigneeId === null ? "Unassigned" : undefined,
  );
  return (
    <DetailDisclosure
      label="Properties"
      summary={
        task.dueOn === null ? null : (
          <DueDate
            dueOn={task.dueOn}
            status={status ?? null}
            timeZone={undefined}
          />
        )
      }
      expanded={expanded}
      onToggle={() => setExpanded((wasExpanded) => !wasExpanded)}
      error={write.error}
    >
      {actions(
        choices.flatMap(([name, label]) =>
          name === "delegate" || (name === "hand-back" && task.delegateId)
            ? [{ label, run: () => openPicker(name, false) }]
            : [],
        ),
      )}
      <Property
        label="Status"
        underTitle={underTitle}
        time={<StatusTime row={row} inWords className="px-2" />}
      >
        <Menu write {...pickerState("status")}>
          <MenuTrigger
            {...trigger("status")}
            aria-label={`Status: ${statusName}`}
          >
            <StatusDot status={status} />
            <span className="min-w-0 wrap-anywhere">{statusName}</span>
          </MenuTrigger>
          <MenuContent align="start">
            <StatusChoices
              statuses={statuses}
              current={task.statusId}
              onChoose={(statusId) => set("status", { statusId })}
            />
          </MenuContent>
        </Menu>
      </Property>
      <Property label="Priority" underTitle={underTitle}>
        <Menu write {...pickerState("priority")}>
          <MenuTrigger
            {...trigger("priority")}
            aria-label={`Priority: ${priorityLabel}`}
          >
            <PriorityIcon priority={task.priority} decorative />
            {priorityLabel}
          </MenuTrigger>
          <MenuContent align="start">
            <PriorityChoices
              current={task.priority}
              onChoose={(priority) => set("priority", { priority })}
            />
          </MenuContent>
        </Menu>
      </Property>
      <Property label="Due date">
        <DateField
          name="Due date"
          date={task.dueOn}
          returnFocus={dueFrom.current}
          {...pickerState("due")}
          onChange={(dueOn, base) =>
            write.record({ dueOn }, (seen) => {
              if (![base, dueOn, lastDueOn.current].includes(seen.dueOn))
                throw new Error("The due date changed while you were editing.");
              lastDueOn.current = dueOn;
              return { dueOn };
            })
          }
        />
        {dueProblem && <p className="text-xs text-danger">{dueProblem}</p>}
      </Property>
      <Property
        label="Assignee"
        underTitle={underTitle}
        time={task.delegateId === null && holderTime}
      >
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center">
          <Menu write {...pickerState("assignee")}>
            <MenuTrigger
              {...trigger("assignee")}
              aria-label={`Assignee: ${assignee}`}
            >
              <span dir="auto" className="truncate" title={assignee}>
                {assignee}
              </span>
            </MenuTrigger>
            <MenuContent
              align="start"
              className="max-w-[min(22rem,calc(100vw-2rem))]"
            >
              <ActorChoices
                groupAgents
                actors={assigneeGroups.members}
                others={assigneeGroups.others}
                current={task.assigneeId}
                emptyMessage="No active people can be assigned here."
                onChoose={(assigneeId) => set("assignee", { assigneeId })}
              />
            </MenuContent>
          </Menu>
          {assigned?.kind === "agent" && (
            <Link
              to="/agents"
              search={{ agent: assigned.id }}
              aria-label={`View ${assignee}`}
              title={`${assignee} @${assigned.handle}`}
              className="grid size-6 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink any-pointer-coarse:size-11"
            >
              <AgentsIcon />
            </Link>
          )}
        </div>
      </Property>
      {underTitle &&
        createPortal(
          <>
            {task.delegateId !== null && (
              <span className="flex min-h-8 max-w-full min-w-0 items-center px-2">
                <DelegatedTo id={task.delegateId} />
              </span>
            )}
            <ErrorAlert error={above.error} />
          </>,
          underTitle,
        )}
      <Property label="Delegate">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1">
          <span
            dir="auto"
            className="truncate px-2 text-[13px]"
            title={task.delegateId ? lookup(task.delegateId).name : undefined}
          >
            {task.delegateId === null ? (
              "None"
            ) : (
              <ActorLink id={task.delegateId} nameIsIsolated truncated />
            )}
          </span>
          {task.delegateId === null ? null : (
            <Handoff
              task={task}
              mentions={mentions}
              title={backLabel}
              description={`Assignee: ${assignee}`}
              delegateId={null}
              dialog={pickerState("hand-back")}
              onCloseAutoFocus={
                fromActions.current ? returnToActions : undefined
              }
            />
          )}
          {task.delegateId !== null && (
            <div className="col-span-full">{holderTime}</div>
          )}
        </div>
      </Property>
      <Property label="Labels">
        <LabelPicker
          task={task}
          project={project}
          write={write}
          menu={pickerState("labels")}
        />
      </Property>
      <Property label="Project">
        <OutcomePicker
          task={task}
          project={project}
          write={write}
          menu={pickerState("project")}
        />
      </Property>
      <div className="mt-2 flex flex-wrap gap-2" data-delegate>
        <Handoff
          task={task}
          mentions={mentions}
          title="Delegate to…"
          reopenTo={statuses.find(({ type }) => type === "started")}
          candidates={candidates}
          dialog={pickerState("delegate")}
          onCloseAutoFocus={fromActions.current ? returnToActions : undefined}
          teamWithoutAgents={hasAgent ? undefined : project}
          isPublic={project.visibility === "public"}
        />
      </div>
    </DetailDisclosure>
  );
}

function OutcomePicker({
  task,
  project,
  write,
  menu,
}: {
  task: TaskDetail;
  project: Project;
  write: TaskWrite;
  menu: { open: boolean; onOpenChange: (open: boolean) => void };
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { open } = menu;
  const options = useQuery({
    ...outcomesQuery(me.id, project.key),
    enabled: open,
  });
  const [confirmation, setConfirmation] = useState<{
    id: OutcomeId | null;
    outcome?: Outcome | null | undefined;
  }>({ id: task.outcomeId });
  if (confirmation.id !== task.outcomeId) {
    setConfirmation({ id: task.outcomeId });
  }
  const linked =
    confirmation.id === task.outcomeId ? confirmation.outcome : undefined;
  const loading = task.outcomeId !== null && linked === undefined;
  const name =
    task.outcomeId === null ? "No project" : (linked?.name ?? "Project");
  const choose = (outcomeId: OutcomeId | null) => {
    if (outcomeId !== task.outcomeId)
      void write.record({ outcomeId }, () => ({ outcomeId }));
  };
  return (
    <div className="flex items-center gap-1">
      {task.outcomeId !== null ? (
        <ConfirmedOutcome
          key={task.outcomeId}
          outcomeId={task.outcomeId}
          onConfirmed={setConfirmation}
        />
      ) : null}
      {linked ? (
        <Link
          to="/project/$id"
          params={{ id: linked.id }}
          className="min-w-0 flex-1 truncate px-2 text-[13px] hover:underline"
        >
          {linked.name}
        </Link>
      ) : null}
      <Menu {...menu}>
        <MenuTrigger
          className={
            linked ? "rounded-md px-2 py-1 hover:bg-hover" : pickerTrigger
          }
          aria-label={`Project: ${loading ? "loading" : name}`}
        >
          {linked ? (
            <span aria-hidden>▾</span>
          ) : (
            <span className="truncate">{loading ? "" : name}</span>
          )}
        </MenuTrigger>
        <MenuContent
          align="start"
          collisionPadding={8}
          className="min-w-0! max-w-[min(16rem,var(--radix-dropdown-menu-content-available-width))]"
        >
          <MenuItem onSelect={() => choose(null)}>No project</MenuItem>
          {options.data?.map((outcome) => (
            <MenuItem key={outcome.id} onSelect={() => choose(outcome.id)}>
              <span className="min-w-0 truncate">{outcome.name}</span>
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
    </div>
  );
}

function ConfirmedOutcome({
  outcomeId,
  onConfirmed,
}: {
  outcomeId: OutcomeId;
  onConfirmed: (confirmation: {
    id: OutcomeId;
    outcome?: Outcome | null | undefined;
  }) => void;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const selected = useQuery(outcomeQuery(me.id, outcomeId));
  const fallback = selected.isFetching ? undefined : null;
  const confirmed =
    selected.isSuccess && selected.isFetchedAfterMount
      ? selected.data
      : fallback;
  useEffect(() => {
    onConfirmed({ id: outcomeId, outcome: confirmed });
  }, [confirmed, onConfirmed, outcomeId]);
  return null;
}

function useTaskCopy(task: TaskDetail) {
  const [copied, setCopied] = useState("");
  const copies = taskCopyCommands([task], setCopied);
  usePageCommands(task.identifier, () => copies);
  useTaskKeys((key, event) => {
    const copy = copies.find(({ id }) => id === key);
    if (!copy) return;
    event.preventDefault();
    void copy.run();
  });
  return { copied, copies };
}

type TaskCopy = ReturnType<typeof useTaskCopy>;

function useArchive(task: TaskDetail) {
  const { id, identifier, archivedAt } = task;
  const queryClient = useQueryClient();
  const notice = useContext(UndoNotice);
  const { mutateAsync, error } = useMutation({
    onMutate: () => captureSession(queryClient),
    mutationFn: (archivedAt: TaskDetail["archivedAt"]) =>
      inTurn(id, async () => {
        const params = { ref: identifier };
        const key = taskQuery(identifier).queryKey;
        const before = queryClient.getQueryData(key) ?? task;
        if (!archivedAt)
          return { before, ...(await saveArchived(before, true)) };
        const restored = await api.request(restoreTaskRoute, { params });
        return { before, task: restored, changed: true };
      }),
    onSuccess: ({ task: saved }, archivedAt, session) => {
      showSavedTask(queryClient, saved, session);
      if (archivedAt) notice?.forgetArchive(id);
    },
    onSettled: (_saved, _error, _, session) => {
      if (session?.isCurrent())
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
  const label = archivedAt ? "Restore task" : "Archive task";
  const run = () => {
    const sent = mutateAsync(archivedAt).then(
      ({ before, task: saved, changed }) =>
        changed ? [{ before, saved }] : [],
      () => [],
    );
    if (!archivedAt) void notice?.record("archivedAt", sent);
  };
  const command = { id: "archive", label, run };
  const stale = isProblem(error, "precondition-failed");
  return { ...command, error: stale ? changedSince(task) : error };
}

function TaskActions({
  task,
  project,
  taskCopy,
  archive,
  relations,
  handoffs,
}: {
  task: TaskDetail;
  project: Project;
  taskCopy: TaskCopy;
  archive: ReturnType<typeof useArchive>;
  relations: ReturnType<typeof useRelations>;
  handoffs: HandoffAction[];
}) {
  const online = useOnline();
  const reason = !online
    ? "You're offline"
    : task.archivedAt
      ? "This task is archived"
      : undefined;
  const afterMenu = useRef<(() => void) | null>(null);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const targets = projects.filter((each) => each.id !== project.id);
  const { copied, copies } = taskCopy;
  const find = () => findComments.run(relations.trigger.current);
  const defer = (run: () => void) => () => {
    afterMenu.current = run;
  };
  const items = [...relations.commands, ...copies, archive];
  const move = {
    id: "move",
    label: "Move to team…",
    ...commandShortcut("move"),
    run: () => setOpen(true),
  };
  useTaskKeys((key, event) => {
    if (key !== "move" || !targets.length || reason) return;
    event.preventDefault();
    move.run();
  });
  usePageCommands(task.identifier, () => (targets.length ? [move] : []));
  return (
    <>
      <span role="status" className="text-xs text-ink-muted">
        {copied}
      </span>
      <Menu>
        <MenuTrigger
          ref={relations.trigger}
          aria-label="Task actions"
          data-task-actions-trigger
          className="grid size-8 place-items-center rounded-md text-base text-ink-muted hover:bg-hover hover:text-ink"
        >
          <span aria-hidden>⋯</span>
        </MenuTrigger>
        <MenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (!afterMenu.current) return;
            event.preventDefault();
            afterMenu.current();
            afterMenu.current = null;
          }}
        >
          {targets.length > 0 && (
            <MenuItem onSelect={defer(move.run)}>{move.label}</MenuItem>
          )}
          <MenuItem onSelect={defer(find)}>{findComments.label}</MenuItem>
          {handoffs.map(({ label, run }) => (
            <MenuItem
              key={label}
              disabled={Boolean(reason)}
              title={reason}
              aria-description={reason}
              onSelect={run}
            >
              {label}
            </MenuItem>
          ))}
          {items.map(({ id, label, run }) => (
            <MenuItem key={id} onSelect={run}>
              {label}
            </MenuItem>
          ))}
          {relations.gated.map((item) => (
            <MenuItem
              key={item.id}
              disabled={!online}
              title={reason}
              aria-description={reason}
              onSelect={defer(item.run)}
            >
              {item.label}
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <Dialog open={open} onOpenChange={setOpen}>
        {open ? (
          <MoveTaskForm
            title={`Move ${task.identifier}`}
            description={`The task takes the next number of the team you choose, and ${task.identifier} keeps opening it. Labels of ${project.name} come off, and an assignee or delegate who is not a member of that team is cleared. Its sub-tasks move with it when all of them are in ${project.name}, and the same happens to them.`}
            targets={targets}
            warning={(targetId) =>
              task.outcomeId && (
                <MoveProjectWarning
                  outcomeId={task.outcomeId}
                  targetId={targetId}
                />
              )
            }
            onMove={async (target) => {
              const session = captureSession(queryClient);
              const { task: moved } = await api.request(updateTaskRoute, {
                params: { ref: task.identifier },
                body: { projectId: target.id },
              });
              if (!session?.isCurrent()) return;
              invalidateOutcomeProgress(queryClient, session, task.outcomeId);
              if (moved.outcomeId !== task.outcomeId)
                invalidateOutcomeProgress(
                  queryClient,
                  session,
                  moved.outcomeId,
                );
              await navigate({
                to: "/tasks/$identifier",
                params: { identifier: moved.identifier },
                replace: true,
              });
              if (!session.isCurrent()) return;
              queryClient.removeQueries({
                queryKey: ["tasks", task.identifier],
              });
              await queryClient.invalidateQueries({ queryKey: ["tasks"] });
            }}
            onDone={() => setOpen(false)}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              relations.trigger.current?.focus();
            }}
          />
        ) : null}
      </Dialog>
      {relations.dialog}
    </>
  );
}

export function MoveTaskForm({
  title,
  description,
  targets,
  warning,
  disabled,
  onMove,
  onDone,
  onCloseAutoFocus,
}: {
  title: string;
  description: string;
  targets: Project[];
  warning: (id: string, target: Project | undefined) => ReactNode;
  disabled?: boolean;
  onMove: (target: Project) => Promise<void>;
  onDone: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [targetId, setTargetId] = useState("");
  const target = targets.find(({ id }) => id === targetId);
  const move = useMutation({ mutationFn: onMove });
  return (
    <DialogContent
      title={title}
      description={description}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (target) move.mutate(target, { onSuccess: onDone });
        }}
      >
        <SelectField
          label="Team"
          name="projectId"
          required
          value={targetId}
          onChange={(event) => setTargetId(event.target.value)}
        >
          <option value="" disabled>
            Choose a team
          </option>
          {targets.map((each) => (
            <option key={each.id} value={each.id}>
              {each.name} ({each.key})
            </option>
          ))}
        </SelectField>
        {warning(targetId, target)}
        <ErrorAlert error={move.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={disabled || move.isPending}
          >
            Move
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

type WarningProps = { outcomeId: OutcomeId; targetId: string };
function MoveProjectWarning({ outcomeId, targetId }: WarningProps) {
  const { data: me } = useSuspenseQuery(meQuery);
  const outcome = useQuery(outcomeQuery(me.id, outcomeId));
  const project = outcome.isError ? undefined : outcome.data;
  const warning = !targetId
    ? ""
    : outcome.isError
      ? "The task may leave its project if the destination team does not participate."
      : project && !project.teams.some((team) => team.id === targetId)
        ? `The task leaves the project ${project.name}.`
        : "";
  return <p role="status">{warning}</p>;
}

type OpenState = { open: boolean; onOpenChange: (open: boolean) => void };

function LabelPicker({
  task,
  project,
  write,
  menu,
}: {
  task: TaskDetail;
  project: Project;
  write: TaskWrite;
  menu: OpenState;
}) {
  const { data: labels } = useSuspenseQuery(labelsQuery(project.key));
  const applied = labels.filter((label) => task.labelIds.includes(label.id));
  function toggle(label: Label) {
    write.record(
      "labelIds",
      ({ labelIds }) => ({ labelIds: toggledLabel(labelIds, label, labels) }),
      () => menu.onOpenChange(false),
    );
  }
  const shown =
    applied.length === 0
      ? "No labels"
      : applied.map(({ name }) => name).join(", ");
  return (
    <Menu write {...menu}>
      <MenuTrigger className={pickerTrigger} aria-label={`Labels: ${shown}`}>
        {applied.length === 0 ? (
          <span className="text-ink-muted">No labels</span>
        ) : (
          <span className="flex flex-wrap gap-1">
            {applied.map((label) => (
              <LabelChip key={label.id} label={label} />
            ))}
          </span>
        )}
      </MenuTrigger>
      <MenuContent align="start">
        <LabelChoices
          labels={labels}
          selected={task.labelIds}
          onToggle={toggle}
        />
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
  title: string;
  mentions: MentionSource;
  reopenTo?: Status | undefined;
  many?: boolean;
  teamWithoutAgents?: Project | undefined;
  owned?: (to: string) => number;
  total?: number;
  onCloseAutoFocus?: ((event: Event) => void) | undefined;
  onSent?: () => void;
} & (
  | {
      delegateId: ActorId | null;
      description: string;
      returned?: TaskChangeId;
      over?: boolean;
    }
  | { candidates: ReturnType<typeof useTeamActors>; isPublic: boolean }
);

export function Handoff(
  props: HandoffProps & { task: TaskDetail; dialog: OpenState },
) {
  const { task, dialog } = props;
  const returned = "returned" in props ? props.returned : undefined;
  const back = returned ? (`${returned}/give` as const) : "back";
  const slot = "candidates" in props ? "to" : back;
  const draftSlot: DraftSlot =
    slot === "back"
      ? `${task.id}/${task.assigneeId ?? "unassigned"}/back`
      : `${task.id}/${slot}`;
  const offline = useWriteTrigger(slot === "to");
  return (
    <Dialog {...dialog}>
      <DialogTrigger asChild>
        <Button {...offline} variant={slot === "back" ? "ghost" : "secondary"}>
          {props.title}
        </Button>
      </DialogTrigger>
      {dialog.open && (
        <HandoffForm
          key={draftSlot}
          {...props}
          slot={draftSlot}
          onDone={() => dialog.onOpenChange(false)}
        />
      )}
    </Dialog>
  );
}

export function HandoffForm(
  props: HandoffProps & {
    task?: TaskDetail | undefined;
    slot: DraftSlot | undefined;
    initialDraft?: UpdateTask | undefined;
    onRetry?: (change: UpdateTask | null) => void;
    onSend?: (change: UpdateTask) => Promise<boolean>;
    onDone: () => void;
  },
) {
  const { task, slot, initialDraft: draft, teamWithoutAgents: team } = props;
  const [save] = useState(() => task && handOffOnce(task));
  const write = useTaskWrite(task, undefined, false, save);
  const returned = "returned" in props ? props.returned : undefined;
  const queryClient = useQueryClient();
  const giveBack = useMutation({
    mutationFn: async ({ handoffNote: text = "", ...to }: UpdateTask) => {
      if (!task || !slot) return;
      const { id: taskId, identifier } = task;
      const answer = { seen: task, ...to };
      const note = { kind: "note", slot, taskId, identifier, text } as const;
      if (await sendText(queryClient, { ...note, answer })) props.onSent?.();
    },
    onError: () => formRef.current && slot && forgetText(slot),
  });
  const send = async (change: UpdateTask) => {
    if (!task) return props.onSend?.(change);
    if (returned)
      return giveBack.mutateAsync(change).then(
        () => true,
        () => false,
      );
    const saved = (await write.record(change, () => change)).length > 0;
    props.onRetry?.(saved ? null : change);
    return saved;
  };
  const over = "over" in props && props.over;
  const { data: me } = useSuspenseQuery(meQuery);
  const [draftSaved, setDraftSaved] = useState(true);
  const manage = team && slot && draftSaved && managesProject(team, me);
  const members = team && `/teams/${team.key}/settings/members`;
  const how = "Add an agent under Members in team settings.";
  const agentHelp = manage ? <a href={members}>{how}</a> : how;
  const candidates = "candidates" in props ? props.candidates : null;
  const closed = task?.completedAt ?? task?.canceledAt;
  const reopen = closed && !task?.archivedAt && props.reopenTo;
  const [willReopen, setWillReopen] = useState(!draft || !!draft.statusId);
  const isPublic = "candidates" in props && props.isPublic;
  const all = candidates ? [...candidates.members, ...candidates.others] : [];
  const empty = candidates !== null && all.length === 0;
  const [selectedId, setSelectedId] = useState(
    slot ? keptDetail(me.id, slot) : (draft?.delegateId ?? ""),
  );
  const note = slot ? keptCommentDraft(me.id, slot) : draft?.handoffNote;
  const chosenId = all.some((actor) => actor.id === selectedId)
    ? selectedId
    : "";
  useEffect(() => {
    if (!slot) return;
    const text = over ? "" : keptCommentDraft(me.id, slot);
    setDraftSaved(keepCommentDraft(me.id, slot, [text, selectedId]));
  }, [me.id, slot, selectedId, over]);
  const formRef = useRef<HTMLFormElement>(null);
  const path = location.pathname;
  const [blank, setBlank] = useState(!note);
  const needsNote = returned && !("delegateId" in props && props.delegateId);
  const readOnly = write.isPending || giveBack.isPending || over;
  const blocked = readOnly || empty || (needsNote && blank);
  const targets = props.many ? "these tasks" : "this task";
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const home = projects.find(({ id }) => id === task?.projectId);
  const to = "delegateId" in props ? props.delegateId : chosenId;
  const owns = task && to !== null && becomesOwner(task, home, me.id, to);
  const { total = 1, owned = () => Number(owns) } = props;
  const mine = owned(chosenId);
  return (
    <DialogContent
      title={props.title}
      {...("description" in props ? { description: props.description } : {})}
      onCloseAutoFocus={(event) => {
        if (props.onCloseAutoFocus) return props.onCloseAutoFocus(event);
        if (candidates !== null) return;
        whenNothingHasFocus(() => {
          if (location.pathname !== path) return;
          document
            .querySelector<HTMLElement>("[data-delegate] button")
            ?.focus();
          if (document.activeElement === document.body) focusPageHeading();
        });
      }}
    >
      <form
        ref={formRef}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (blocked || !event.currentTarget.querySelector('[role="textbox"]'))
            return;
          if (candidates !== null && chosenId === "") return;
          const form = new FormData(event.currentTarget);
          const note = textOf(form, "note").trim();
          const delegateId =
            "delegateId" in props ? props.delegateId : (chosenId as ActorId);
          const sent = (saved: boolean | undefined) => {
            if (!saved) return;
            const sameRecipient = slot && keptDetail(me.id, slot) === chosenId;
            if (sameRecipient && keptCommentDraft(me.id, slot).trim() === note)
              setDraftSaved(keepCommentDraft(me.id, slot, ""));
            if (formRef.current) props.onDone();
          };
          const change = {
            ...(note && { handoffNote: note }),
            ...(owns && { assigneeId: me.id }),
            ...(reopen && textOf(form, "reopenTo") && { statusId: reopen.id }),
          };
          void send({ delegateId, ...change }).then(sent);
        }}
      >
        {candidates === null ? null : empty ? (
          <p className="text-[13px] text-ink-muted">
            {isPublic
              ? `No other active people can take ${targets}.`
              : `No other active members${props.many ? "" : " of this private team"} can take ${targets}.`}
          </p>
        ) : (
          <SelectField
            label="Delegate"
            name="to"
            required
            disabled={readOnly}
            value={chosenId}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            <option value="" disabled>
              Choose a person or agent
            </option>
            <DelegateOptions {...candidates} />
          </SelectField>
        )}
        {reopen && (
          <SelectField
            label="Status"
            name="reopenTo"
            disabled={readOnly}
            value={willReopen ? reopen.id : ""}
            onChange={(event) => setWillReopen(event.target.value !== "")}
          >
            <option value={reopen.id}>Reopen as {reopen.name}</option>
            <option value="">Keep current status</option>
          </SelectField>
        )}
        {team && <p className="[&_a]:underline">{agentHelp}</p>}
        {!empty && mine > 0 && (
          <p className="text-[13px] text-ink-muted">
            You become the assignee
            {mine < total && ` of ${mine} ${mine > 1 ? "tasks" : "task"}`}.
          </p>
        )}
        <MarkdownField
          onSubmit={() => {
            if (!blocked) formRef.current?.requestSubmit();
          }}
          label="Hand-off note"
          readOnly={readOnly}
          name="note"
          defaultValue={note ?? ""}
          onChange={(note) => {
            setBlank(note.trim() === "");
            if (slot)
              setDraftSaved(keepCommentDraft(me.id, slot, [note, chosenId]));
          }}
          placeholder={`What they need to know.${needsNote ? "" : " Optional."}`}
          mentions={props.mentions}
        />
        <DraftWarning saved={draftSaved} />
        <ErrorAlert
          error={commentProblem(write.error ?? giveBack.error, "note")}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={props.onDone}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={blocked}>
            {candidates
              ? reopen && willReopen
                ? "Reopen and delegate"
                : "Delegate"
              : returned
                ? "Give back"
                : props.title}
          </Button>
        </div>
      </form>
    </DialogContent>
  );
}

type NoteProps = { item: ChangeTimelineItem; id?: string; identifier: string };

function HandoffNote({ item: { handoff }, id, identifier }: NoteProps) {
  const live = handoff !== null && handoff.deletedAt === null;
  const { trigger, bar } = useReactions(
    live ? { id: handoff.id, identifier } : null,
    handoff?.reactions,
  );
  if (handoff === null) return null;
  return live ? (
    <div
      id={id}
      tabIndex={-1}
      className="mt-1.5 scroll-mt-16 rounded-md border-line border-l-2 bg-hover/60 px-3 py-2 text-[13px]"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Markdown source={handoff.body} />
        </div>
        {trigger}
      </div>
      {bar}
    </div>
  ) : (
    <p className="mt-1.5 text-xs text-ink-muted">The note was deleted.</p>
  );
}

function ChangeLine({
  item,
  names,
}: {
  item: ChangeTimelineItem;
  names: Names;
}) {
  const { byServer, actorId, changes } = item.change;
  const reason = moveReason(changes);
  return (
    <p className="wrap-anywhere">
      <span className="font-medium">
        {byServer ? serverName : names.actor(actorId)}
      </span>{" "}
      <span className="text-ink-muted">
        {describeChange(changes, { ...names, actorId }).join(", ")}
        {reason && (
          <>
            {` ${reason.lead} `}
            <a
              href={reason.url}
              target="_blank"
              rel="noreferrer"
              className="underline hover:text-ink"
            >
              {reason.name}
            </a>{" "}
            {reason.words}
          </>
        )}
      </span>{" "}
      <ShortWhen at={item.change.createdAt} />
    </p>
  );
}

function hasLiveComment(items: readonly TimelineItem[], anchor: string) {
  return items.some((item) => {
    const comment = item.kind === "comment" ? item.comment : item.handoff;
    return comment?.deletedAt === null && anchor === `comment-${comment.id}`;
  });
}

function ShowComment({
  anchor,
  focusStayed,
}: {
  anchor: string | { id: string };
  focusStayed?: () => boolean;
}) {
  useEffect(() => {
    const id = typeof anchor === "string" ? anchor : anchor.id;
    const target = document.getElementById(id);
    if (target === null) return;
    const progress = target.closest("details");
    if (progress) progress.open = true;
    if (focusStayed && !focusStayed()) return;
    target.scrollIntoView({
      block:
        anchor === id && !document.querySelector("[data-notification-bar]")
          ? "center"
          : "start",
    });
    target.focus({ preventScroll: true });
  }, [anchor, focusStayed]);
  return null;
}

declare module "@tanstack/react-router" {
  interface HistoryState {
    commentVisit?: number;
  }
}

function Activity({
  taskId,
  identifier,
  names,
  mentions,
}: {
  taskId: TaskId;
  identifier: string;
  names: Names;
  mentions: MentionSource;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: items, refetch } = useSuspenseQuery({
    ...timelineQuery(identifier),
    select: ({ data }) => data,
  });
  const { data: actors } = useSuspenseQuery(everyActorQuery);
  const { byTask } = useAgentMentions();
  const {
    hash,
    state: { commentVisit },
  } = useLocation();
  const anchor = hash.startsWith("comment-") ? hash : null;
  const [jump, setJump] = useState<{ id: string } | null>(null);
  const [checked, setChecked] = useState<{
    identifier: string;
    anchor: string;
    commentVisit: number | undefined;
    focusStayed: () => boolean;
  } | null>(null);
  const rows = rowsOf(items, actors);
  const drafts = keptCommentDrafts(me.id);
  const targetCommentIds = [
    anchor,
    jump?.id,
    byTask.get(taskId)?.commentId,
  ].flatMap((id) => (id ? [id.replace(/^comment-/, "")] : []));
  const [hiddenCount, setHiddenCount] = useState(() => {
    const initial = initialHiddenCount(rows);
    const initialSlice = sliceActivity(rows, initial);
    return initialSlice.folded &&
      hiddenHasTarget(initialSlice.hidden, targetCommentIds, drafts)
      ? 0
      : initial;
  });
  const firstHiddenRef = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    setChecked(null);
    setJump(null);
    if (anchor === null) return;
    const focusStayed = watchFocus();
    let current = true;
    void refetch().then(({ isSuccess, data }) => {
      if (current && isSuccess && hasLiveComment(data, anchor)) {
        setChecked({ identifier, anchor, commentVisit, focusStayed });
      }
    });
    return () => {
      current = false;
    };
  }, [anchor, identifier, refetch, commentVisit]);

  const commentAnchor =
    checked?.identifier === identifier &&
    checked.anchor === anchor &&
    checked.commentVisit === commentVisit &&
    hasLiveComment(items, anchor)
      ? checked
      : null;
  const candidate = sliceActivity(rows, hiddenCount);
  const needsOpen =
    candidate.folded &&
    hiddenHasTarget(candidate.hidden, targetCommentIds, drafts);
  if (needsOpen) setHiddenCount(0);
  const slice = needsOpen ? { folded: false as const, rows } : candidate;
  useEffect(() => {
    if (!slice.folded) return;
    const showAll = () => flushSync(() => setHiddenCount(0));
    const media = window.matchMedia?.("print");
    if (media?.matches) {
      setHiddenCount(0);
      return;
    }
    const onMedia = (event: MediaQueryListEvent) => {
      if (event.matches) showAll();
    };
    window.addEventListener("beforeprint", showAll);
    media?.addEventListener("change", onMedia);
    return () => {
      window.removeEventListener("beforeprint", showAll);
      media?.removeEventListener("change", onMedia);
    };
  }, [slice.folded]);

  const reveal = (button: HTMLButtonElement) => {
    const beforeTop = button.getBoundingClientRect().top;
    flushSync(() => setHiddenCount(0));
    const first = firstHiddenRef.current;
    if (!first) return;
    const delta = first.getBoundingClientRect().top - beforeTop;
    if (Math.abs(delta) > 1) window.scrollBy(0, delta);
    first.focus({ preventScroll: true });
  };

  const renderRow = (row: TimelineRow, focusTarget = false) => (
    <li
      key={keyOf(row)}
      ref={focusTarget ? firstHiddenRef : undefined}
      tabIndex={focusTarget ? -1 : undefined}
      data-thread={row.kind === "comment" ? "" : undefined}
      className={
        row.kind === "change"
          ? "flex gap-2.5 px-3 text-xs focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-focus"
          : "min-w-0 text-[13px] focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-focus"
      }
    >
      {row.kind === "change" ? (
        <>
          <span
            aria-hidden
            className="mt-1.5 size-1.5 shrink-0 rounded-full bg-ink-faint"
          />
          <div className="min-w-0 flex-1">
            <ChangeLine item={row} names={names} />
            <HandoffNote
              item={row}
              id={`comment-${row.handoff?.id}`}
              identifier={identifier}
            />
          </div>
        </>
      ) : row.kind === "comment" ? (
        <CommentThread
          first={row.comment}
          replies={row.replies}
          anchor={jump ?? commentAnchor?.anchor ?? null}
          drafts={drafts}
          names={names}
          mentions={mentions}
          identifier={identifier}
        />
      ) : (
        <ProgressRun
          comments={row.comments}
          names={names}
          identifier={identifier}
        />
      )}
    </li>
  );

  return (
    <section aria-label="Activity">
      <Subscription identifier={identifier} />
      <FindComments items={items} names={names} jump={setJump} />
      <ol className="mt-3 grid gap-3 wrap-anywhere">
        {slice.folded
          ? [
              ...slice.head.map((row) => renderRow(row)),
              <li key="earlier-entries">
                <Button
                  variant="secondary"
                  className="w-full justify-center py-2 font-medium"
                  onClick={({ currentTarget }) => reveal(currentTarget)}
                >
                  {slice.hidden.length === 1
                    ? "Show 1 earlier entry"
                    : `Show ${slice.hidden.length} earlier entries`}
                </Button>
              </li>,
              ...slice.tail.map((row) => renderRow(row)),
            ]
          : slice.rows.map((row, index) =>
              renderRow(row, index === ACTIVITY_HEAD_COUNT),
            )}
      </ol>
      {jump && hasLiveComment(items, jump.id) && <ShowComment anchor={jump} />}
      {commentAnchor && (
        <AfterMarkdown>
          <ShowComment
            anchor={commentAnchor.anchor}
            focusStayed={commentAnchor.focusStayed}
          />
        </AfterMarkdown>
      )}
    </section>
  );
}

function AppConnections({ task, names }: { task: TaskDetail; names: Names }) {
  const [open, setOpen] = useState(false);
  const list = useInfiniteQuery({
    ...connectionEventsQuery(task),
    enabled: open,
  });
  const users = useQuery({ ...usersQuery, enabled: open });
  const agents = useQuery({ ...agentsQuery, enabled: open });
  const bothRead = users.data !== undefined && agents.data !== undefined;
  const nameOf = (id: ActorId) =>
    names.actor(
      id,
      [...(users.data ?? []), ...(agents.data ?? [])].find(
        (actor) => actor.id === id,
      )?.displayName ?? (bothRead ? undefined : id),
    );
  const events = list.isError
    ? undefined
    : list.data?.pages.flatMap((page) => page.data);
  return (
    <details
      className="mt-3 rounded-lg border border-line px-3 py-2 text-[13px]"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-ink-muted">
        App connections
      </summary>
      <ErrorAlert error={list.error ?? users.error ?? agents.error} />
      {list.isLoading && (
        <p role="status" className="mt-2 text-ink-muted">
          Loading…
        </p>
      )}
      {events?.length === 0 && (
        <p className="mt-2 text-ink-muted">
          No recorded change to this task came through an app connection.
        </p>
      )}
      {!!events?.length && (
        <ol aria-label="App connections" className="mt-2 grid gap-3">
          {events.map(({ id, type, occurredAt, actor, connection }) => (
            <li key={id} className="wrap-anywhere">
              <p>
                <span className="font-medium">{nameOf(actor.id)}</span>{" "}
                <code className="font-mono text-xs">{type}</code>{" "}
                <ShortWhen at={occurredAt} />
              </p>
              <p>
                {connection.clientName}
                {connection.agentId && ` as ${nameOf(connection.agentId)}`},
                approved by {nameOf(connection.approvedBy)}
                {!connection.active && " (ended)"}
              </p>
              <p className="text-ink-muted text-xs">
                Client <code className="font-mono">{connection.clientId}</code>,
                connection{" "}
                <code className="font-mono">{connection.grantId}</code>
              </p>
            </li>
          ))}
        </ol>
      )}
      {!list.isError && list.hasNextPage && (
        <Button
          className="mt-3 aria-disabled:opacity-50"
          aria-disabled={list.isFetchingNextPage}
          onClick={() => {
            if (!list.isFetchingNextPage) void list.fetchNextPage();
          }}
        >
          Load more
        </Button>
      )}
    </details>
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
  usePageCommands(identifier, () => [
    {
      id: "subscription",
      label: subscribed ? "Unsubscribe" : "Subscribe",
      run: () => toggle.mutate(!subscribed),
    },
  ]);
  return (
    <>
      <div className="flex items-center gap-3">
        <h2 tabIndex={-1} className="text-[13px] font-medium text-ink-muted">
          Activity
        </h2>
        <ul aria-label="Subscribers" className="ml-auto flex -space-x-1">
          {subscribers.map((person) => (
            <li key={person.id}>
              <span
                role="img"
                aria-label={person.displayName}
                title={person.displayName}
                className="grid size-6 place-items-center rounded-full border-2 border-canvas bg-hover text-[10px] font-semibold text-ink-muted"
              >
                {person.displayName.slice(0, 1).toUpperCase()}
              </span>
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

type ExtraActions = Record<string, (opener: HTMLElement) => void>;

const deletedComment = (
  <p className="mt-1 text-ink-muted">The comment was deleted.</p>
);

export function CommentCard({
  comment,
  names,
  mentions,
  identifier,
  note,
  extraActions,
  drafts,
}: {
  comment: DiscussionComment;
  names: Names;
  mentions?: MentionSource;
  identifier?: string;
  note?: string | null;
  extraActions?: ExtraActions | undefined;
  drafts?: Readonly<Record<string, string>> | undefined;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const live = comment.deletedAt === null;
  const reactions = useReactions(
    live && identifier ? { id: comment.id, identifier } : null,
    comment.reactions,
  );
  const head = (
    <p className="mr-auto flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium">{names.actor(comment.authorId)}</span>
      <ShortWhen at={comment.createdAt} />
      {live && comment.editedAt ? (
        <span className="text-xs text-ink-muted">Edited</span>
      ) : null}
      {note && <span className="text-xs text-ink-muted">{note}</span>}
    </p>
  );
  const own =
    mentions &&
    identifier &&
    comment.type !== "agent_progress" &&
    comment.authorId === me.id;
  return (
    <article
      id={live ? `comment-${comment.id}` : undefined}
      tabIndex={-1}
      className="scroll-mt-16 rounded-lg border border-line bg-surface px-3 py-2.5 [&>.markdown]:mt-1"
    >
      {own ? (
        <OwnComment
          comment={comment}
          mentions={mentions}
          identifier={identifier}
          extraActions={extraActions}
          drafts={drafts}
        >
          {head}
          {reactions.trigger}
        </OwnComment>
      ) : (
        <>
          {live && (reactions.trigger || extraActions) ? (
            <div className="-my-1 flex items-center gap-1">
              {head}
              {reactions.trigger}
              {extraActions && (
                <RowActions label="Comment actions" choices={extraActions} />
              )}
            </div>
          ) : (
            head
          )}
          {live ? <Markdown source={comment.body} /> : deletedComment}
        </>
      )}
      {reactions.bar}
    </article>
  );
}

type CommentEdit = { base: string; text: string | null };

function OwnComment({
  comment,
  mentions,
  identifier,
  extraActions,
  drafts,
  children,
}: {
  comment: DiscussionComment;
  mentions: MentionSource;
  identifier: string;
  extraActions?: ExtraActions | undefined;
  drafts?: Readonly<Record<string, string>> | undefined;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { authorId, id, taskId } = comment;
  const slot: DraftSlot = `${taskId}/${id}/edit`;
  const newest = comment.editedAt ?? comment.createdAt;
  const [edit, setEdit] = useState<CommentEdit>(() => ({
    base:
      (drafts ? drafts[`recipient/${slot}`] : keptDetail(authorId, slot)) ||
      newest,
    text: (drafts ? drafts[slot] : keptCommentDraft(authorId, slot)) || null,
  }));
  const [open, setOpen] = useState<"edit" | "delete" | null>(
    edit.text === null ? null : "edit",
  );
  const opener = useRef<HTMLElement>(null);
  const card = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const editor = useRef<MarkdownEditorHandle>(null);
  const [draftSaved, setDraftSaved] = useState(true);
  const hold = (next: CommentEdit) => {
    setEdit(next);
    const saved = keepCommentDraft(authorId, slot, [
      next.text ?? "",
      next.base,
    ]);
    setDraftSaved(saved);
  };
  const close = () => {
    const wasDelete = open === "delete";
    setOpen(null);
    keepCommentDraft(authorId, slot, "");
    const focused = document.activeElement ?? document.body;
    if (
      !wasDelete &&
      focused !== document.body &&
      !form.current?.contains(focused)
    )
      return;
    card.current ??= form.current?.closest("article") ?? null;
    (opener.current?.isConnected ? opener : card).current?.focus();
  };
  const readAgain = () =>
    queryClient.invalidateQueries({ queryKey: ["tasks", identifier] });
  const write = useMutation({
    onMutate: (sent) => sent && hold(sent),
    mutationFn: async (sent: CommentEdit | null) => {
      const session = captureSession(queryClient);
      const params = { id };
      const saved = sent
        ? await api.request(updateCommentRoute, {
            params,
            headers: { "if-match": `"${sent.base}"` },
            body: { body: sent.text ?? comment.body },
          })
        : await api.request(deleteCommentRoute, { params });
      if (session?.isCurrent()) await readAgain();
      return saved;
    },
    onSuccess: (saved, sent) => {
      const text = form.current ? edit.text : keptCommentDraft(authorId, slot);
      if (!saved || text === sent?.text) close();
      else if (form.current || text)
        hold({ base: saved.editedAt ?? saved.createdAt, text });
    },
    onError: (error) =>
      isProblem(error, "precondition-failed") ? readAgain() : undefined,
  });
  const outdated = open === "edit" && !write.isPending && newest > edit.base;
  const same = edit.text?.trim() === comment.body;
  const conflict = outdated && edit.text !== null && !same;
  const showNewest = () => {
    write.reset();
    if (!same) editor.current?.setMarkdown(comment.body);
    hold({ base: newest, text: null });
  };
  const follow = useEffectEvent(showNewest);
  useEffect(() => {
    if (outdated && !conflict) follow();
  }, [outdated, conflict]);
  const live = comment.deletedAt === null;
  const editingEntry = form.current?.contains(document.activeElement)
    ? form.current.closest("article")
    : null;
  useLayoutEffect(() => {
    if (!live && editingEntry && document.activeElement === document.body)
      editingEntry.focus({ preventScroll: true });
  }, [live, editingEntry]);
  if (!live)
    return (
      <>
        {children}
        {deletedComment}
        {open === "edit" && edit.text?.trim() && (
          <div className="mt-2 grid gap-2">
            <p className="font-medium">Your unsaved text</p>
            <p className="whitespace-pre-wrap wrap-anywhere">{edit.text}</p>
            <Button
              className="justify-self-start"
              onClick={(event) => {
                event.currentTarget
                  .closest("article")
                  ?.focus({ preventScroll: true });
                close();
              }}
            >
              Discard
            </Button>
          </div>
        )}
      </>
    );
  const start = (action: "edit" | "delete") => (trigger: HTMLElement) => {
    opener.current = trigger;
    card.current = trigger.closest("article");
    write.reset();
    setEdit({ base: newest, text: null });
    setDraftSaved(true);
    setOpen(action);
  };
  const blocked = write.isPending || conflict || edit.text?.trim() === "";
  return (
    <>
      <div data-open={open} className="-my-1 flex items-center gap-1">
        {children}
        {open === "edit" ? null : (
          <RowActions
            label="Comment actions"
            choices={{
              "Edit…": start("edit"),
              "Delete…": start("delete"),
              ...extraActions,
            }}
          />
        )}
      </div>
      {open === "edit" ? (
        <form
          ref={form}
          className="mt-1 grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!blocked) write.mutate(edit);
          }}
        >
          <MarkdownField
            ref={editor}
            focusOnMount={edit.text === null}
            label="Edit comment"
            defaultValue={edit.text ?? comment.body}
            onChange={(text) => {
              const current = !write.isPending && edit.base === newest;
              const same = text === editor.current?.normalize(comment.body);
              hold({ ...edit, text: current && same ? null : text });
            }}
            onSubmit={() => form.current?.requestSubmit()}
            mentions={mentions}
          />
          <DraftWarning saved={draftSaved} />
          {conflict ? (
            <NewerVersion
              followChanges
              of="comment"
              blank={!edit.text?.trim()}
              source={comment.body}
              onUse={() => {
                showNewest();
                editor.current?.focus();
              }}
              onKeep={() => write.mutate({ ...edit, base: newest })}
            />
          ) : (
            <ErrorAlert error={write.error} />
          )}
          <div className="flex justify-end gap-2">
            <Button disabled={write.isPending} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={blocked}>
              Save
            </Button>
          </div>
        </form>
      ) : (
        <Markdown source={comment.body} />
      )}
      {open === "delete" && (
        <Dialog open onOpenChange={close}>
          <DialogContent
            title="Delete this comment?"
            description="Its text is removed for everyone, and this cannot be undone. The activity keeps its place and says that the comment was deleted."
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              close();
            }}
          >
            <ErrorAlert error={write.error} />
            <div className="flex justify-end gap-2">
              <Button onClick={close}>Cancel</Button>
              <Button
                variant="primary"
                disabled={write.isPending}
                onClick={() => write.mutate(null)}
              >
                Delete
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function ProgressRun({
  comments,
  names,
  identifier,
}: {
  comments: [DiscussionComment, ...DiscussionComment[]];
  names: Names;
  identifier: string;
}) {
  const authors = [
    ...new Set(comments.map((comment) => names.actor(comment.authorId))),
  ];
  const latest = comments[comments.length - 1] ?? comments[0];
  const newest = comments.findLast(({ body }) => body.trim() !== "");
  return (
    <div className="rounded-lg border border-line border-dashed px-3 py-2">
      <details className="peer">
        <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-2 text-ink-muted">
          <span>
            <span className="font-medium text-ink">{authors.join(", ")}</span>{" "}
            posted{" "}
            {comments.length === 1
              ? "a progress update"
              : `${comments.length} progress updates`}
          </span>
          <ShortWhen at={latest.createdAt} />
        </summary>
        <ol className="mt-2 grid gap-2">
          {comments.map((comment) => (
            <li key={comment.id}>
              <CommentCard
                comment={comment}
                names={names}
                identifier={identifier}
              />
            </li>
          ))}
        </ol>
      </details>
      {newest && (
        <p className="w-0 min-w-full truncate text-ink-muted peer-open:hidden">
          <Suspense fallback={null}>
            <MarkdownExcerpt source={newest.body} />
          </Suspense>
        </p>
      )}
    </div>
  );
}

function keyOf(row: TimelineRow): string {
  if (row.kind === "change") return row.change.id;
  if (row.kind === "comment") return row.comment.id;
  return `progress-${row.comments[0].id}`;
}

function commentProblem(error: Error | null, what = "comment"): Error | null {
  if (error?.message === offlineMessage)
    return new Error(
      `You're offline. Your ${what} may not have been sent. Your text is kept, and sending it again does not post it twice.`,
    );
  return isProblem(error, "not-found") ? new Error(lostTask) : error;
}

function UnsentComment({ taskId }: { taskId: TaskId }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const drafts = keptTaskDrafts(me.id, taskId);
  if (drafts.length === 0) return null;
  const kinds: Record<string, string> = {
    edit: "edit",
    to: "note",
    back: "note",
    give: "note",
  };
  const kindOf = (slot: string) =>
    slot === taskId
      ? "comment"
      : (kinds[slot.split("/").at(-1) ?? ""] ?? "reply");
  return (
    <div className="mx-auto -mt-16 mb-8 grid max-w-xl gap-2 px-6">
      <FormAlert>{lostTask}</FormAlert>
      {drafts.map(([slot, text]) => (
        <div key={slot} className="grid gap-2">
          <textarea
            readOnly
            aria-label={`Unsent ${kindOf(slot)}`}
            rows={6}
            value={text}
            className="min-w-0 rounded-md border border-field-boundary bg-surface p-2.5 text-sm"
          />
          <div className="justify-self-end">
            <CopyButton label={`Copy unsent ${kindOf(slot)}`} value={text} />
          </div>
        </div>
      ))}
    </div>
  );
}

const sendKeys = new Map<string, string>();

export function CommentForm({
  taskId,
  archived = false,
  identifier,
  mentions,
  hint,
  reply,
}: {
  taskId: TaskId;
  archived?: boolean;
  identifier: string;
  mentions: MentionSource;
  hint?: ReactNode;
  reply?: {
    to: CommentId;
    name: string;
    resolved?: boolean;
    focusOnMount: boolean;
    onClose: () => void;
  };
}) {
  const slot: DraftSlot = reply ? `${taskId}/${reply.to}` : taskId;
  const queryClient = useQueryClient();
  const { data: me } = useSuspenseQuery(meQuery);
  const editor = useRef<MarkdownEditorHandle>(null);
  const [jump, setJump] = useState(false);
  const [initial] = useState(() => keptCommentDraft(me.id, slot));
  const typed = useRef(initial);
  const [body, setBody] = useState(initial);
  const [draftSaved, setDraftSaved] = useState(true);
  const edit = (markdown: string) => {
    typed.current = markdown;
    setBody(markdown);
    setDraftSaved(keepCommentDraft(me.id, slot, markdown));
  };
  const comment = useMutation({
    mutationFn: (text: string) => {
      const key = sendKeys.get(`${slot} ${text}`) ?? idempotencyKey();
      sendKeys.set(`${slot} ${text}`, key);
      return sendText(queryClient, {
        id: key,
        kind: reply ? "reply" : "comment",
        slot,
        taskId,
        identifier,
        text,
        parentId: reply?.to ?? null,
      });
    },
    onMutate: () => {
      keepCommentDraft(me.id, slot, "");
    },
    onError: (_, sent) => {
      const inBox = form.current && typed.current.includes(sent);
      if (!inBox) sendKeys.delete(`${slot} ${sent}`);
      if (!form.current) return;
      if (inBox) forgetText(sendKeys.get(`${slot} ${sent}`) ?? "");
      else comment.reset();
      if (typed.current === sent)
        setDraftSaved(restoreCommentDraft(me.id, slot, sent));
    },
    onSuccess: async (_, sent) => {
      sendKeys.delete(`${slot} ${sent}`);
      if (keptCommentDraft(me.id, slot) === sent)
        keepCommentDraft(me.id, slot, "");
      if (typed.current === sent) {
        editor.current?.setMarkdown("");
        typed.current = "";
        setBody("");
        setDraftSaved(true);
      }
      const task = { queryKey: ["tasks", identifier] };
      const refreshed = queryClient.invalidateQueries(task, {
        cancelRefetch: false,
      });
      if (reply) {
        await refreshed;
        if (typed.current === "") reply.onClose();
      }
    },
  });
  usePageCommands(identifier, () =>
    reply
      ? []
      : [
          {
            id: "comment",
            label: "Write a comment",
            ...commandShortcut("comment"),
            worksOffline: true,
            run: () => editor.current?.focus(),
          },
        ],
  );
  const form = useRef<HTMLFormElement>(null);
  const online = useOnline();
  const canJump = !reply && !archived && (online || body.trim());
  useTaskKeys((key, event) => {
    if (key !== "comment" || !canJump) return;
    event.preventDefault();
    form.current?.focus();
  });
  useEffect(() => {
    let before = Number.POSITIVE_INFINITY;
    const page = new ResizeObserver(() => {
      const offset = (form.current?.getBoundingClientRect().top ?? 0) + scrollY;
      const typing = form.current?.contains(document.activeElement);
      if (typing && scrollY === 0 && before < innerHeight)
        scrollBy(0, offset - before);
      before = offset;
    });
    page.observe(document.body);
    return () => page.disconnect();
  }, []);
  const send = () => {
    const text = typed.current;
    if (!comment.isPending && text.trim() !== "") comment.mutate(text);
  };
  const resolvedNote = reply?.resolved ? " (resolved thread)" : "";
  const stayNote = reply?.resolved ? " (thread stays resolved)" : "";
  return (
    <form
      ref={form}
      data-new-comment={reply ? undefined : ""}
      data-reply={reply ? "" : undefined}
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        if (editor.current) editor.current.focus();
        else setJump(true);
      }}
      onBlur={() => setJump(false)}
      className={reply ? "grid gap-2" : "mt-6 grid gap-2"}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <MarkdownField
        ref={editor}
        hint={hint}
        label={reply ? `Reply to ${reply.name}${resolvedNote}` : "Comment"}
        focusOnMount={reply?.focusOnMount ?? jump}
        defaultValue={initial}
        onChange={edit}
        onSubmit={send}
        mentions={mentions}
        placeholder={reply ? `Leave a reply${stayNote}…` : "Leave a comment…"}
        footer={
          <div className="flex flex-wrap items-center justify-end gap-2 px-2.5 pb-2">
            {reply?.resolved && (
              <span className="mr-auto text-xs text-ink-muted">
                This thread is resolved.
              </span>
            )}
            {reply && (
              <Button
                disabled={comment.isPending}
                onClick={() => {
                  keepCommentDraft(me.id, slot, "");
                  reply.onClose();
                }}
              >
                Cancel
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={comment.isPending || body.trim() === ""}
            >
              {reply ? "Reply" : "Comment"}
            </Button>
          </div>
        }
      />
      <DraftWarning saved={draftSaved} />
      <ErrorAlert error={commentProblem(comment.error)} />
    </form>
  );
}
