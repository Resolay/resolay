import {
  type ActorId,
  CreateTask,
  createTaskRoute,
  type GraphNode,
  type Label,
  type LabelId,
  type Project,
  type Status,
  type StatusId,
  type TaskDetail,
  type TaskId,
  type TaskIdentifier,
  type UpdateTask,
} from "@resolay/schema";
import { idempotencyKey, isHiddenTask, isProblem } from "@resolay/sdk";
import {
  type Mutation,
  useMutation,
  useMutationState,
  useQueries,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  api,
  captureSession,
  invalidateOutcomeProgress,
  labelsQuery,
  meQuery,
  projectsQuery,
  statusesQuery,
  subTasksQuery,
} from "../api.ts";
import {
  keepCommentDraft,
  keptCommentDraft,
  keptDetail,
} from "../comment-draft.ts";
import { memberStatusId } from "../compose-draft.ts";
import { connectivity } from "../connectivity.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { useActorNames } from "../names.ts";
import { problemMessage } from "../problem-message.ts";
import {
  usePageCommands,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import { composing } from "../shell-keys.ts";
import { inTurn } from "../task-writes.ts";
import { ActorName } from "../ui/actor-name.tsx";
import { Button } from "../ui/button.tsx";
import { CommandPalette } from "../ui/command-palette.tsx";
import { Dialog, DialogClose, DialogContent } from "../ui/dialog.tsx";
import { isClosed } from "../ui/elapsed.tsx";
import { DraftWarning, ErrorAlert, FormAlert } from "../ui/form-alert.tsx";
import { LabelChoices, toggledLabel } from "../ui/label-choices.tsx";
import { useWriteTrigger } from "../ui/menu.tsx";
import { StatusDot } from "../ui/status-dot.tsx";
import { PropertyChip } from "../ui/task-compose-dialog.tsx";
import { BlockedSign, DueDate } from "../ui/task-views.tsx";
import { useOnline } from "../ui/use-online.ts";
import { useTaskWrite } from "./task.tsx";

const relations = {
  "Sub-task of": ["parent", "from", "to", null],
  "Sub-tasks": ["parent", "to", "from", null],
  "Blocked by": ["blocks", "from", "to", "removeBlockedBy"],
  Blocks: ["blocks", "to", "from", "removeBlocks"],
} as const;

type Listed = { task: TaskDetail; label: keyof typeof relations };

function related({ task: { id, graph }, label }: Listed): GraphNode[] {
  const [kind, far, near] = relations[label];
  const ids = graph?.edges.map((edge) =>
    edge.kind === kind && edge[near] === id ? edge[far] : null,
  );
  return graph?.nodes.filter((node) => ids?.includes(node.id)) ?? [];
}

function TaskHolder({ node }: { node: GraphNode }) {
  if (isHiddenTask(node)) return null;
  return (
    <span className="min-w-0 truncate text-xs max-md:min-w-16 max-md:shrink-[9999]">
      {node.delegateId ? (
        <DelegatedTo id={node.delegateId} words="max-md:sr-only" />
      ) : node.holderId ? (
        <ActorName id={node.holderId} />
      ) : (
        "Unassigned"
      )}
    </span>
  );
}

export function BlockingTasks({ task }: { task: TaskDetail }) {
  if (!task.isBlocked) return null;
  return (
    <div className="text-ink-muted">
      Blocked by
      {related({ task, label: "Blocked by" })
        .filter((node) => isHiddenTask(node) || !isClosed(node.statusType))
        .map((node) => (
          <TaskLink key={node.id} node={node} hideStatus>
            <TaskHolder node={node} />
          </TaskLink>
        ))}
    </div>
  );
}

export function ParentLink({ task }: { task: TaskDetail }) {
  return related({ task, label: "Sub-task of" }).map((parent) => (
    <p key={parent.id} className="flex items-center text-[13px] text-ink-muted">
      <span className="shrink-0">Sub-task of</span> <TaskLink node={parent} />
    </p>
  ));
}

type Picker = {
  title: string;
  choose: (ref: TaskIdentifier) => void;
  focus: () => void;
  exclude?: readonly TaskId[];
};

type Open = (focus: () => void) => void;
export const BlockerOpener = createContext<Open | null>(null);

export function useRelations(task: TaskDetail) {
  const queryClient = useQueryClient();
  const editable = useOnline();
  const offline = useWriteTrigger();
  const trigger = useRef<HTMLButtonElement>(null);
  const { mutate, record, error, isPending } = useTaskWrite(task);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [original, setOriginal] = useState<TaskIdentifier | null>(null);
  const focusActions = () => trigger.current?.focus();
  const restoreFocus = (event: Event, focus = focusActions) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    focus();
  };
  const open = (
    title: string,
    choose: Picker["choose"],
    focus = focusActions,
    exclude?: readonly TaskId[],
  ) => setPicker({ title, choose, focus, ...(exclude && { exclude }) });
  const pick = (
    title: string,
    change: (ref: TaskIdentifier) => UpdateTask,
  ) => ({
    id: title,
    label: `${title}…`,
    run: () => open(title, (ref) => mutate(() => change(ref))),
  });
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
  const addRelated = task.archivedAt === null && {
    id: "add-related",
    label: "Add related task…",
    run: () =>
      open(
        "Add related task",
        (ref) => {
          const body = { related: [ref] };
          void record(body, () => body, refresh);
        },
        focusActions,
        [task.id, ...(task.related ?? []).map(({ id }) => id)],
      ),
  };
  const duplicateTitle = "Mark as duplicate of";
  const duplicate = task.archivedAt === null && {
    id: "mark-duplicate",
    label: `${duplicateTitle}…`,
    run: () => open(duplicateTitle, setOriginal),
  };
  const gated = [addRelated, duplicate].filter((item) => item !== false);
  const id = "Remove parent";
  const remove = () => mutate(() => ({ parentId: null }));
  const commands = [
    pick("Set parent", (parentId) => ({ parentId })),
    ...(task.parentId === null ? [] : [{ id, label: id, run: remove }]),
    pick("Add blocker", (ref) => ({ blockedBy: [ref] })),
    pick("Add blocked task", (ref) => ({ blocks: [ref] })),
  ].filter(() => editable);
  usePageCommands("Relations", () =>
    editable ? [...commands, ...gated] : commands,
  );
  return {
    trigger,
    commands,
    gated,
    addBlocker: (focus: () => void) =>
      open("Add blocker", (ref) => mutate(() => ({ blockedBy: [ref] })), focus),
    duplicateLink: task.duplicateOf && (
      <div className="mb-3 flex flex-col items-start gap-2 text-[13px] sm:flex-row sm:items-center">
        <Link
          to="/tasks/$identifier"
          params={{ identifier: task.duplicateOf }}
          className="text-accent-text underline"
        >
          Duplicate of {task.duplicateOf}
        </Link>
        {duplicate && (
          <Button
            {...offline}
            disabled={isPending}
            onClick={() => {
              focusActions();
              mutate(() => ({ duplicateOf: null }));
            }}
          >
            Remove duplicate
          </Button>
        )}
      </div>
    ),
    dialog: (
      <>
        <Dialog open={picker !== null} onOpenChange={() => setPicker(null)}>
          {picker && (
            <CommandPalette
              title={picker.title}
              groups={() => []}
              exclude={picker.exclude}
              onOpenTask={(ref) => {
                setPicker(null);
                picker.choose(ref);
              }}
              onCloseAutoFocus={(event) => restoreFocus(event, picker.focus)}
            />
          )}
        </Dialog>
        <Dialog open={original !== null} onOpenChange={() => setOriginal(null)}>
          {original && (
            <DialogContent
              title={`Mark ${task.identifier} as a duplicate of ${original}?`}
              {...(task.completedAt
                ? { description: "This cancels the completed task." }
                : !task.canceledAt
                  ? {
                      description:
                        "This cancels the task and can unblock other tasks.",
                    }
                  : {})}
              onCloseAutoFocus={restoreFocus}
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                <DialogClose asChild>
                  <Button>Go back</Button>
                </DialogClose>
                <Button
                  variant="primary"
                  {...offline}
                  disabled={!duplicate || isPending}
                  onClick={() => {
                    setOriginal(null);
                    const body = { duplicateOf: original };
                    void record(body, () => body);
                  }}
                >
                  Mark as duplicate
                </Button>
              </div>
            </DialogContent>
          )}
        </Dialog>
        <div className="basis-full empty:hidden">
          <ErrorAlert error={error} />
        </div>
      </>
    ),
  };
}

export function DelegatedTo({
  id,
  words = "",
}: {
  id: ActorId;
  words?: string;
}) {
  const { data: me } = useSuspenseQuery(meQuery);
  const other = useActorNames()(id, "a former member");
  return (
    <span className="flex min-w-0 gap-1 text-xs text-ink-muted">
      <span className={`shrink-0 ${words}`}>Delegated to</span>{" "}
      <span className="truncate" title={other}>
        {id === me.id ? "you" : other}
      </span>
    </span>
  );
}

type Shown = { task: TaskDetail; project: Project };

export function TaskRelations({ task, project }: Shown) {
  return (
    <section tabIndex={-1} aria-label="Relations" className="mt-6 grid gap-4">
      {!!task.duplicates?.length && (
        <div className="text-[13px]">
          <h2 className="font-medium text-ink-muted">Duplicates</h2>
          <ul
            aria-label="Duplicates"
            className="flex flex-wrap gap-x-3 gap-y-1"
          >
            {task.duplicates.map((identifier) => (
              <li key={identifier}>
                <Link
                  to="/tasks/$identifier"
                  params={{ identifier }}
                  className="text-accent-text underline"
                >
                  {identifier}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <RelatedTasks task={task} label="Sub-tasks" />
      <AddSubtask task={task} project={project} />
      <RelatedTasks task={task} label="Blocked by" />
      <RelatedTasks task={task} label="Blocks" />
      <RelatedLinks task={task} />
      {task.graph?.truncated && (
        <p className="text-[13px]">Some related tasks are not shown.</p>
      )}
    </section>
  );
}

function useSubTaskStatuses({ identifier }: TaskDetail, enabled: boolean) {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: tasks = [] } = useQuery({
    ...subTasksQuery(identifier),
    enabled,
  });
  const statuses = useQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
  }).flatMap(({ data }) => data ?? []);
  return (id: TaskId) => {
    const statusId = tasks.find((task) => task.id === id)?.statusId;
    return statuses.find((status) => status.id === statusId);
  };
}

function RelatedTasks({ task, label }: Listed) {
  const removal = relations[label][3];
  const { completed, canceled, ...open } = task.childCounts;
  const finished = completed + canceled;
  const total = Object.values(open).reduce((sum, n) => sum + n, finished);
  const editable = useOnline();
  const { mutate, error } = useTaskWrite(task);
  const nodes = related({ task, label });
  const statusOf = useSubTaskStatuses(
    task,
    !removal && !nodes.every(isHiddenTask),
  );
  if (nodes.length === 0) return null;
  return (
    <div className="min-w-0 text-[13px]">
      <h2 className="font-medium text-ink-muted">
        {label} {removal || total === 0 ? null : `${finished} of ${total}`}
      </h2>
      <ErrorAlert error={error} />
      <ul aria-label={label}>
        {nodes.map((node) => (
          <li key={node.id} className="flex items-start gap-1 md:items-center">
            <TaskLink
              node={node}
              status={statusOf(node.id)}
              hideStatus={Boolean(removal)}
            >
              {isHiddenTask(node) ? null : (
                <>
                  {!removal && node.isBlocked && <BlockedSign />}
                  {label === "Sub-tasks" && node.dueOn && (
                    <DueDate
                      dueOn={node.dueOn}
                      status={{ type: node.statusType }}
                      timeZone={undefined}
                    />
                  )}
                  <TaskHolder node={node} />
                </>
              )}
            </TaskLink>
            {removal && editable && !isHiddenTask(node) && (
              <Button
                variant="ghost"
                aria-label={`Remove ${node.identifier}`}
                onClick={({ currentTarget }) => {
                  const section = currentTarget.closest("section");
                  section?.focus({ preventScroll: true });
                  mutate(() => ({ [removal]: [node.id] }));
                }}
              >
                ×
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function keepRelatedFocus(row: HTMLLIElement | null) {
  if (!row) return;
  return () => {
    const link = row.querySelector("a");
    if (!link || link !== document.activeElement) return;
    const section = row.closest("section");
    const links = Array.from(row.parentElement?.querySelectorAll("a") ?? []);
    const index = links.indexOf(link);
    const nearby = links
      .slice(index + 1)
      .concat(links.slice(0, index).reverse());
    whenNothingHasFocus(() => {
      if (row.isConnected || !section?.isConnected) return;
      const target = nearby.find((item) => item.isConnected) ?? section;
      const { scrollX, scrollY } = window;
      target.focus({ preventScroll: true });
      window.scrollTo(scrollX, scrollY);
    });
  };
}

function RelatedLinks({ task }: { task: TaskDetail }) {
  const queryClient = useQueryClient();
  const offline = useWriteTrigger();
  const { record, error, isPending } = useTaskWrite(task);
  const items = task.related ?? [];
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ["tasks"] });
  if (items.length === 0 && !error) return null;
  return (
    <div className="min-w-0 text-[13px]">
      {items.length > 0 && (
        <h2 className="font-medium text-ink-muted">Related</h2>
      )}
      <ErrorAlert error={error} />
      {items.length > 0 && (
        <ul aria-label="Related">
          {items.map((node) => (
            <li
              key={node.id}
              ref={keepRelatedFocus}
              className="flex items-start gap-1 md:items-center"
            >
              <TaskLink node={node} hideStatus>
                <TaskHolder node={node} />
              </TaskLink>
              {task.archivedAt === null && (
                <Button
                  variant="ghost"
                  {...offline}
                  disabled={isPending}
                  className="shrink-0 any-pointer-coarse:size-11 any-pointer-coarse:px-0"
                  aria-label={`Remove ${node.identifier}`}
                  onClick={({ currentTarget }) => {
                    currentTarget
                      .closest("section")
                      ?.focus({ preventScroll: true });
                    const body = { removeRelated: [node.identifier] };
                    void record(body, () => body, refresh);
                  }}
                >
                  ×
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TaskLink({
  node,
  status,
  hideStatus,
  children,
}: {
  node: GraphNode;
  status?: Status | undefined;
  hideStatus?: boolean;
  children?: ReactNode;
}) {
  if (isHiddenTask(node))
    return <span className="px-2 py-1.5">A task you cannot see</span>;
  const { identifier, title, assigneeId } = node;
  const type = status?.type ?? node.statusType;
  const finished = type === "completed" || type === "canceled";
  return (
    <Link
      to="/tasks/$identifier"
      params={{ identifier }}
      className="flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-ink-muted wrap-anywhere hover:bg-hover md:gap-2 any-pointer-coarse:min-h-11"
    >
      <StatusDot status={status ?? { type, color: "var(--ink-muted)" }} />
      <span
        className={
          children && !hideStatus
            ? "shrink-0 text-xs max-md:sr-only md:min-w-20"
            : "sr-only"
        }
      >
        {status?.name ?? (finished ? "Finished" : "Open")}
      </span>{" "}
      <span className="shrink-0 font-mono text-xs">{identifier}</span>{" "}
      <span
        dir="auto"
        className={`wrap-anywhere ${finished ? "line-through" : "font-medium text-ink"}`}
      >
        {title}
      </span>{" "}
      {children ?? (assigneeId && <ActorName id={assigneeId} />)}
    </Link>
  );
}

type Draft = { title: string; labelIds: LabelId[]; dueOn: string | null };
type Submission = Draft & {
  key: string;
  parent?: TaskDetail;
  statusId?: StatusId | null;
  retryKey?: string;
};
type Sent = Mutation<unknown, Error, Submission>;

const draftFields = CreateTask.pick({ labelIds: true, dueOn: true }).required();

function readDraft(text: string, labels: readonly Label[]): Draft | null {
  if (!text) return null;
  try {
    const { title, ...fields } = JSON.parse(text);
    const parsed = draftFields.safeParse(fields);
    if (typeof title !== "string" || !parsed.success) return null;
    const labelIds = parsed.data.labelIds.filter((id) =>
      labels.some((label) => label.id === id),
    );
    return { title, ...parsed.data, labelIds };
  } catch {
    return null;
  }
}

function draftText(draft: Draft | null) {
  return draft && (draft.title.trim() || draft.labelIds.length || draft.dueOn)
    ? JSON.stringify(draft, ["title", "labelIds", "dueOn"])
    : "";
}

function AddSubtask({ task, project }: Shown) {
  const queryClient = useQueryClient();
  const editable = useOnline();
  const openBlocker = useContext(BlockerOpener);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const date = useRef<HTMLInputElement>(null);
  const { data: me } = useSuspenseQuery(meQuery);
  const slot = `sub-task/${task.id}` as const;
  const { data: labels } = useSuspenseQuery(labelsQuery(project.key));
  const { data: teamStatuses } = useSuspenseQuery(statusesQuery(project.key));
  const [draft, setDraft] = useState<Draft | null>(() =>
    readDraft(keptCommentDraft(me.id, slot), labels),
  );
  const [draftSaved, setDraftSaved] = useState(true);
  const key = useRef(keptDetail(me.id, slot) || idempotencyKey());
  const retryRemoval = useRef<string | undefined>(undefined);
  const remove = (sent?: Submission | null) => {
    const stored = keptCommentDraft(me.id, slot);
    const revision = keptDetail(me.id, slot);
    const matches = revision
      ? revision === sent?.key
      : sent && draftText(readDraft(stored, labels)) === draftText(sent);
    if (sent !== null && !matches && stored !== retryRemoval.current) return;
    const saved = keepCommentDraft(me.id, slot, "");
    retryRemoval.current = saved ? undefined : stored;
    if (!saved || !draftText(draft) || sent === null) setDraftSaved(saved);
  };
  const save = (next: Draft | null) => {
    setDraft(next);
    const text = draftText(next);
    if (!text) return remove(null);
    if (retryRemoval.current !== undefined) remove();
    key.current = idempotencyKey();
    const saved = keepCommentDraft(me.id, slot, [text, key.current]);
    if (saved) retryRemoval.current = undefined;
    setDraftSaved(saved);
  };
  const edit = (patch: Partial<Draft>) => draft && save({ ...draft, ...patch });
  const chosen = labels.filter(({ id }) => draft?.labelIds.includes(id));
  const mutationKey = ["add-sub-task", task.id];
  const everyTask = { queryKey: ["tasks"] };
  const create = useMutation({
    mutationKey,
    gcTime: Number.POSITIVE_INFINITY,
    mutationFn: (sent: Submission) =>
      inTurn(`${task.id}/sub-tasks`, async () => {
        const known = queryClient.getQueriesData<TaskDetail>(everyTask);
        const newest = known.reduce(
          (a, [, b]) => (b?.id === a.id && b.version > a.version ? b : a),
          task,
        );
        const parent = sent.parent ?? newest;
        const { projectId, id: parentId, priority, outcomeId } = parent;
        const team =
          project.id === projectId
            ? project
            : queryClient
                .getQueryData(projectsQuery.queryKey)
                ?.find(({ id }) => id === projectId);
        const statuses =
          sent.statusId !== undefined || !team?.myRole
            ? []
            : team.id === project.id
              ? teamStatuses
              : await queryClient
                  .ensureQueryData(statusesQuery(team.key))
                  .catch(() => []);
        const statusId = sent.statusId ?? memberStatusId(statuses, true);
        if (connectivity.current() !== "offline")
          Object.assign(sent, { parent, statusId });
        const me = captureSession(queryClient)?.userId;
        const assigneeId = parent.assigneeId === me ? me : null;
        const sub = { projectId, parentId, priority, outcomeId };
        const headers = { "idempotency-key": sent.retryKey ?? sent.key };
        const { labelIds, dueOn } = sent;
        const title = sent.title.trim();
        const body = {
          ...sub,
          title,
          labelIds,
          dueOn,
          assigneeId,
          ...(statusId && { statusId }),
        };
        return api.request(createTaskRoute, { headers, body });
      }),
    onMutate: () => captureSession(queryClient),
    onSettled: (accepted, _, sent, session) => {
      if (session?.isCurrent()) remove(accepted ? sent : undefined);
    },
    onSuccess: ({ task: { outcomeId } }, _, session) => {
      if (!session?.isCurrent()) return;
      invalidateOutcomeProgress(queryClient, session, outcomeId);
      void queryClient.invalidateQueries(everyTask);
    },
  });
  const unsaved = useMutationState({
    filters: { mutationKey, status: "error" },
    select: (mutation) => mutation as Sent,
  });
  const forget = (mutation: Sent) => {
    queryClient.getMutationCache().remove(mutation);
    (field.current ?? button.current)?.focus();
  };
  const sendAgain = (mutation: Sent) => {
    const sent = mutation.state.variables as Submission;
    const archived = isProblem(mutation.state.error, "outcome-archived");
    const parent = { ...(sent.parent ?? task), outcomeId: null };
    forget(mutation);
    create.mutate(
      archived ? { ...sent, parent, retryKey: idempotencyKey() } : sent,
    );
  };
  const close = () => {
    save(null);
    button.current?.focus();
  };
  const press = () => {
    const title = draft?.title.trim();
    if (date.current?.reportValidity() === false) return;
    if (title === "" && (draft?.labelIds.length || draft?.dueOn))
      return field.current?.focus();
    if (title === "") return create.isPending ? undefined : close();
    flushSync(() => setDraft({ title: "", labelIds: [], dueOn: null }));
    field.current?.focus();
    if (draft && title) create.mutate({ ...draft, key: key.current });
  };
  const add = () => (draft?.title ? field.current?.focus() : press());
  usePageCommands(task.identifier, () =>
    editable ? [{ id: "add-sub-task", label: "Add sub-task", run: add }] : [],
  );
  const onKeyDown = ({ key, nativeEvent }: KeyboardEvent) => {
    if (composing(nativeEvent)) return;
    if (key === "Escape") close();
    if (key !== "Enter") return;
    nativeEvent.preventDefault();
    press();
  };
  return (
    <div className="grid gap-2">
      {draft !== null && (
        <input
          ref={field}
          aria-label="Sub-task title"
          dir="auto"
          placeholder="Sub-task title"
          maxLength={500}
          className="h-9 min-w-0 rounded-md border border-field-boundary bg-surface px-2.5 text-sm placeholder:text-ink-muted"
          value={draft.title}
          onChange={({ target }) => edit({ title: target.value })}
          onKeyDown={onKeyDown}
        />
      )}
      {draft !== null && editable && (
        <div className="flex flex-wrap gap-2">
          <PropertyChip
            field="labelIds"
            label="Labels"
            value={chosen.map(({ name }) => name).join(", ") || "Labels"}
          >
            <LabelChoices
              labels={labels}
              selected={draft.labelIds}
              onToggle={(label) =>
                edit({ labelIds: toggledLabel(draft.labelIds, label, labels) })
              }
            />
          </PropertyChip>
          <input
            ref={date}
            type="date"
            aria-label="Sub-task due date"
            className="h-9 rounded-md border border-field-boundary bg-surface px-2.5 text-sm"
            value={draft.dueOn ?? ""}
            onChange={({ target }) => edit({ dueOn: target.value || null })}
            onKeyDown={onKeyDown}
          />
        </div>
      )}
      <DraftWarning saved={draftSaved} />
      {unsaved.map((sent) => (
        <div key={sent.mutationId} className="wrap-anywhere *:m-1">
          <FormAlert>
            {sent.state.variables?.title}:{" "}
            {sent.state.error && problemMessage(sent.state.error)}
          </FormAlert>
          <Button onClick={() => sendAgain(sent)}>Add again</Button>
          <Button
            onClick={() => {
              remove(sent.state.variables);
              forget(sent);
            }}
          >
            Discard
          </Button>
        </div>
      ))}
      {editable && (
        <div className="flex flex-wrap gap-2">
          <Button ref={button} onClick={press}>
            Add sub-task
          </Button>
          {openBlocker && (
            <Button
              onClick={({ currentTarget }) =>
                openBlocker(() => currentTarget.focus())
              }
            >
              Add blocker
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
