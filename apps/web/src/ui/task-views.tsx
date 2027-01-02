import {
  type ActorId,
  getTaskRoute,
  type Label,
  type ListedTask,
  type Project,
  type Status,
  type StatusId,
  type Task,
  type UpdateTask,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "radix-ui";
import {
  type ComponentProps,
  type CSSProperties,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  startTransition,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import {
  api,
  captureSession,
  saveArchived,
  saveChange,
  showSavedTask,
} from "../api.ts";
import { taskExcerpt } from "../commands.ts";
import type { Display } from "../display-options.ts";
import { calendarDay, dueOf, shortDay } from "../due.ts";
import { elapsed, millisecondsSince } from "../elapsed.ts";
import { serverName } from "../inbox.ts";
import { useActorNames, useTaskLabels } from "../names.ts";
import { problemMessage } from "../problem-message.ts";
import { showRow, UndoNotice, useRestoredRow } from "../screens/inbox.tsx";
import { currentSession } from "../session-tabs.ts";
import {
  focusPageHeading,
  pageHeading,
  useCommandHost,
  watchFocus,
} from "../shell/command-host.tsx";
import type { Axis } from "../task-axis.ts";
import type {
  CardDrop,
  GroupHeading,
  TaskGroup,
  TaskRowData,
} from "../task-list.ts";
import { cardDropWrite, identifierWidth } from "../task-list.ts";
import { type Written, taskChangeWords as words } from "../task-undo.ts";
import { inTurn, moveInOrder, notChanged, withASlot } from "../task-writes.ts";
import {
  ActorLink,
  ClippedName,
  RowActorLookup,
  useActorLookup,
} from "./actor-name.tsx";
import { MentionLine } from "./agent-mention.tsx";
import {
  heldSince,
  isClosed,
  LastUpdate,
  ShownHolderTime,
  StatusTime,
  Total,
} from "./elapsed.tsx";
import { FormAlert } from "./form-alert.tsx";
import {
  BlockedIcon,
  DueIcon,
  HandoffIcon,
  MenuIcon,
  PullRequestIcon,
} from "./icons.tsx";
import { type OrderGroup, OrderHandle, orderByKey } from "./manual-order.tsx";
import { useWriteTrigger } from "./menu.tsx";
import { PriorityIcon, priorityOf } from "./priority.tsx";
import { AxisMarks, RowSpans } from "./row-spans.tsx";
import { rows as rowsStyle } from "./section.tsx";
import { StatusDot } from "./status-dot.tsx";
import { TaskKeyMenu } from "./task-key-menu.tsx";
import { PeekButton, TaskPeek, useTaskPeek } from "./task-peek.tsx";
import { TaskRowLink } from "./task-row-link.tsx";
import { useOnline } from "./use-online.ts";
import { useHasSavedFocus, useReturnFocus } from "./use-return-focus.ts";
import {
  edgeScroll,
  rowLinkAt,
  useRowNavigation,
  useRowOrder,
} from "./use-row-navigation.ts";
import { type TaskSelection, useTaskSelection } from "./use-task-selection.ts";
import { everyTenSeconds, ShortWhen, SnoozedUntil } from "./when.tsx";

export type TaskPresentation = {
  fields: Pick<
    Display,
    Extract<keyof Display, `field${string}`> | "orderByRecentlyFinished"
  >;
  statusInHeading: boolean;
  workspace?: { teams: Project[]; scope: string };
  holder: "name" | "role" | "group";
  timeZone?: string | undefined;
  axis?: Axis;
  q?: string | undefined;
};

export type TaskChange =
  | UpdateTask
  | ((seen: ListedTask) => { labelIds: ListedTask["labelIds"] } | null)
  | "archive";

export type TaskWrite = {
  available: boolean;
  workspace?: TaskPresentation["workspace"];
  offline: ReturnType<typeof useWriteTrigger>;
  change: (
    tasks: ListedTask[],
    body: TaskChange,
    ownerFor?: (task: ListedTask, to: string) => UpdateTask | null,
    statusName?: string,
  ) => Promise<Set<string>>;
  problem: string | null;
  followFocus: (task: ListedTask, moved?: boolean) => void;
  writtenHere: (task: ListedTask) => boolean;
  revealMoved: (task: ListedTask) => boolean;
  pick?: (k: "status" | "priority", r: TaskRowData, el: HTMLElement) => void;
};

function focusIsLost(): boolean {
  const focused = document.activeElement;
  return focused === null || focused === document.body || !focused.isConnected;
}

const taskLinks = (root: Element | null) =>
  Array.from(root?.querySelectorAll<HTMLAnchorElement>("a[data-row]") ?? []);
function rowsNear(container: HTMLElement | null, path: string) {
  const rows = taskLinks(container);
  const index = rows.findIndex((row) => row.pathname === path);
  if (index < 0) return [];
  const group = rows[index]?.closest("ul");
  const order = rows.slice(index).concat(rows.slice(0, index).reverse());
  const rank = (row: HTMLElement) => Number(!group?.contains(row));
  return order.sort((a, b) => rank(a) - rank(b)).map((row) => row.pathname);
}

function focusTheTask(
  root: HTMLElement,
  order: string[],
  reveal = true,
  control?: string,
) {
  const links = new Map(taskLinks(root).map((row) => [row.pathname, row]));
  const path = order.find((each) => links.has(each));
  const tab = root
    .closest("[data-focus-tab=true]")
    ?.querySelector<HTMLElement>('[aria-current="page"]');
  const target = (path && links.get(path)) || tab || pageHeading();
  if (!target) return;
  const local = target.matches("[data-written-here], [data-reveal-moved]");
  if (control && path === order[0] && !local) {
    const button = target.closest("li")?.querySelector<HTMLElement>(control);
    button?.focus({ preventScroll: true });
    if (button === document.activeElement) return;
  }
  if (!path && !tab) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  if (path === order[0] ? target.dataset.revealMoved : reveal) showRow(target);
}

function focusAfterTheListMoves(
  region: RefObject<HTMLElement | null>,
  order: string[],
  heading: Element | null,
  focusStayed: () => boolean,
): MutationObserver | null {
  if (!focusStayed()) return null;
  const container = region.current;
  if (container === null) {
    if (heading?.isConnected && focusIsLost()) focusPageHeading();
    return null;
  }
  if (focusIsLost()) focusTheTask(container, order);
  const focusedAtSettle = document.activeElement;
  const listUpdated = new MutationObserver(() => {
    if (!focusStayed()) {
      listUpdated.disconnect();
    } else if (focusIsLost()) {
      listUpdated.disconnect();
      focusTheTask(container, order);
    } else if (document.activeElement !== focusedAtSettle) {
      listUpdated.disconnect();
    }
  });
  listUpdated.observe(container, { childList: true, subtree: true });
  return listUpdated;
}

function useFocusOnTheMovedRow(region: Region, selection?: TaskSelection) {
  useRestoredRow(region);
  useLayoutEffect(() => {
    const container = region.current;
    return () => {
      if (container?.contains(document.activeElement))
        queueMicrotask(() => {
          if (!container.isConnected && focusIsLost()) focusPageHeading();
        });
    };
  }, [region]);
  const active = document.activeElement;
  const fromClear =
    active &&
    selection?.clearButton.current === active &&
    selection.ids?.size === 1 &&
    selection.rows.length === 0;
  const row =
    (fromClear
      ? region.current?.querySelector("li[data-selected]")
      : active?.closest("li")) ?? null;
  const focused =
    region.current?.contains(row) &&
    row?.querySelector("a[data-row]")?.getAttribute("href");
  const order = focused ? rowsNear(region.current, focused) : [];
  const picker = active?.getAttribute("data-row-picker");
  const label = active?.matches("button") && active.getAttribute("aria-label");
  const control = picker
    ? `button[data-row-picker=${CSS.escape(picker)}]`
    : label
      ? `button[aria-label=${CSS.escape(label)}]`
      : undefined;
  useLayoutEffect(() => {
    if (fromClear && active.isConnected) return;
    if (focused && region.current && focusIsLost())
      focusTheTask(region.current, order, false, control);
  });
}

async function send(
  seen: ListedTask,
  body: UpdateTask | "archive",
  change: TaskChange,
) {
  if (body === "archive")
    return { ...(await saveArchived(seen, true)), before: seen };
  const changeOf = typeof change === "function" ? change : undefined;
  return { ...(await saveChange(seen, body, changeOf)), changed: true };
}

type Region = RefObject<HTMLElement | null>;
function useTaskWrite(
  region: Region,
  release: () => void,
  workspace: TaskPresentation["workspace"],
  peek?: ListedTask,
  board = false,
): TaskWrite {
  const scope = workspace?.scope;
  const available = useOnline();
  const offline = useWriteTrigger();
  const notice = useContext(UndoNotice);
  const { reportRefusal } = useCommandHost();
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const written = useRef(
    new Map<string, Partial<Task> & { version: number }>(),
  );
  const input = useRef("");
  const revealed = useRef(new Map<string, number>());
  useEffect(() => {
    const ended = new AbortController();
    const options = { capture: true, passive: true, signal: ended.signal };
    const note = (event: Event) => {
      const key = event instanceof KeyboardEvent ? event.key : "";
      input.current =
        event instanceof PointerEvent ? event.pointerType : key && "key";
      if (/^($|Page|Home|End|Arrow| )/.test(key)) revealed.current = new Map();
    };
    for (const type of ["keydown", "pointerdown", "touchmove", "wheel"])
      document.addEventListener(type, note, options);
    return () => ended.abort();
  }, []);
  const revealMoved = (t: ListedTask) =>
    revealed.current.get(t.id) === t.version;
  const followingFocus = useRef<MutationObserver | null>(null);
  const restoreFocus = (
    order: string[],
    heading = pageHeading(),
    focusStayed = watchFocus(),
  ) => {
    followingFocus.current?.disconnect();
    followingFocus.current = focusAfterTheListMoves(
      region,
      order,
      heading,
      focusStayed,
    );
  };
  const lastOrder = useRef<string[]>([]);
  const orderOf = ({ identifier }: ListedTask) => {
    const path = `/tasks/${identifier}`;
    const order = rowsNear(region.current, path);
    if (order.length) lastOrder.current = order;
    return lastOrder.current[0] === path ? lastOrder.current : [path];
  };
  if (peek) orderOf(peek);
  const followFocus = (task: ListedTask, moved = false) => {
    if (moved) {
      const rows = taskLinks(region.current);
      if (!rows.length) return focusPageHeading();
      const saved = rows.find((row) => row.dataset.row === task.id);
      if (saved) return restoreFocus([saved.pathname]);
    }
    restoreFocus(orderOf(task));
  };
  const change: TaskWrite["change"] = async (
    tasks,
    body,
    ownerFor,
    statusName,
  ) => {
    if (
      scope &&
      new Set(tasks.map(({ projectId }) => projectId)).size > 1 &&
      body !== "archive" &&
      (typeof body === "function" ||
        !Object.keys(body).every(
          (key) => key === "priority" || key === "dueOn",
        ))
    ) {
      reportRefusal("Select tasks from one team.");
      return new Set();
    }
    const session = captureSession(queryClient);
    const signedIn = currentSession();
    const heading = pageHeading();
    const focusStayed = watchFocus();
    const order = tasks[0] && orderOf(tasks[0]);
    const byTouch = board && tasks.length === 1 && input.current === "touch";
    const target = typeof body === "object" ? body.projectId : undefined;
    const status = typeof body === "object" && "statusId" in body;
    const reveal =
      input.current === "key" || (byTouch && status) ? revealed.current : null;
    const changed = new Set<string>();
    const reasons = new Set<string>();
    const done: Written[] = [];
    setProblem(null);
    const sendOne = async (task: ListedTask, recheck: boolean) => {
      if (signedIn.ended || !session?.isCurrent())
        throw new Error("Your session ended before this change was sent.");
      const last = written.current.get(task.id);
      const own = last && last.version > task.version ? last : null;
      if (!own) written.current.delete(task.id);
      const seen = { ...task, ...own, version: task.version };
      const now = typeof body === "function" ? body(seen) : body;
      const held =
        typeof now === "object" && now && "delegateId" in now && now.delegateId;
      if (
        now === null ||
        target === task.projectId ||
        (typeof now === "object" &&
          (("assigneeId" in now &&
            Object.keys(now).length === 1 &&
            now.assigneeId === seen.assigneeId) ||
            ("outcomeId" in now &&
              Object.keys(now).length === 1 &&
              now.outcomeId === seen.outcomeId))) ||
        (held && (seen.assigneeId === held || seen.delegateId === held))
      )
        return void changed.add(task.id);
      const owner = held && ownerFor?.(seen, held);
      const sent = owner ? { ...(now as UpdateTask), ...owner } : now;
      const fields = (sent === "archive" ? {} : sent) as Partial<Task>;
      const at = now === "archive" && own ? { ...seen, ...own } : seen;
      const latest =
        recheck &&
        (await api.request(getTaskRoute, {
          params: { ref: task.id },
          query: {},
        }));
      const answer =
        latest && latest.projectId === target
          ? { before: task, task: latest, changed: true }
          : await send(at, sent, body);
      const { before, task: saved } = answer;
      const { assigneeId, delegateId, version } = saved;
      written.current.set(task.id, {
        ...own,
        ...fields,
        ...((target || "assigneeId" in fields || "delegateId" in fields) && {
          assigneeId,
          delegateId,
        }),
        version,
      });
      reveal?.set(task.id, saved.version);
      changed.add(task.id);
      if (answer.changed) done.push({ before, saved });
      release();
      showSavedTask(queryClient, saved, session, task);
    };
    const refuse = (task: ListedTask, error: Error) =>
      reasons.add(
        isProblem(error, "precondition-failed")
          ? `${tasks.length === 1 ? task.identifier : "A task"} changed since the list loaded, so your change was not saved. The list now shows the latest.`
          : problemMessage(error),
      );
    const changeOne = (task: ListedTask, recheck = false) =>
      inTurn(task.id, () => withASlot(() => sendOne(task, recheck))).catch(
        (error: Error) => refuse(task, error),
      );
    const sending =
      target && tasks.length > 1
        ? moveInOrder(tasks, changeOne)
        : Promise.all(tasks.map((task) => changeOne(task)));
    const writing = sending.then(() =>
      tasks.flatMap(({ id }) => done.filter(({ saved }) => saved.id === id)),
    );
    const undo = typeof body === "function" ? "labelIds" : body;
    const step = undo === "archive" ? "archivedAt" : undo;
    if (!target) notice?.record(step, writing, tasks.length, scope, statusName);
    await writing;
    if (!session?.isCurrent() || (scope && !region.current)) return changed;
    const refused = notChanged(tasks, changed, reasons);
    if (refused) {
      if (tasks.length > 1) {
        const keys = typeof step === "string" ? [step] : Object.keys(step);
        const name = Object.entries(words).find(([key]) => keys.includes(key));
        const action = name?.[1] ?? "task";
        reportRefusal(
          target ? refused : `${refused} Could not save the ${action} change.`,
        );
      } else setProblem(refused);
    } else if (!done.length && typeof body === "object" && body.delegateId) {
      setProblem("The selected tasks already have this recipient.");
      return new Set<string>();
    }
    await queryClient.invalidateQueries({ queryKey: ["tasks"] });
    release();
    if (!order || !session.isCurrent() || !focusStayed()) return changed;
    restoreFocus(order, heading, focusStayed);
    const rows = taskLinks(region.current);
    const next = rows.find((row) => row === document.activeElement);
    const near = next && order.includes(next.pathname);
    const gone = !rows.some((row) => row.pathname === order[0]);
    if (near && gone && reveal === revealed.current && done.length)
      showRow(next);
    return changed;
  };
  return {
    available,
    workspace,
    offline,
    change,
    problem,
    followFocus,
    writtenHere: (task) =>
      currentSession().writtenTaskVersions.get(task.id) === task.version,
    revealMoved,
  };
}

const pickerTrigger =
  "relative z-10 grid size-6 shrink-0 place-items-center rounded not-aria-disabled:hover:bg-hover disabled:opacity-50 aria-disabled:cursor-not-allowed";

type PickerProps = {
  id: string;
  kind: "status" | "priority";
  row: TaskRowData;
  write: TaskWrite;
};

function RowPicker({ id, kind, row, write }: PickerProps) {
  const isStatus = kind === "status";
  const label = isStatus
    ? `Status: ${row.status?.name ?? "Unknown"}`
    : `Priority: ${priorityOf(row.task.priority).label}`;
  return (
    <span id={id} className="contents">
      <button
        type="button"
        data-row-picker={kind}
        {...write.offline}
        disabled={
          !write.offline["aria-disabled"] &&
          (!write.available || (isStatus && !row.statusChoices.length))
        }
        aria-haspopup="menu"
        aria-expanded={false}
        aria-label={label}
        onClick={(e) => write.pick?.(kind, row, e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            write.pick?.(kind, row, e.currentTarget);
          }
        }}
        className={pickerTrigger}
      >
        {isStatus ? (
          <StatusDot status={row.status ?? undefined} />
        ) : (
          <PriorityIcon priority={row.task.priority} decorative />
        )}
      </button>
    </span>
  );
}

function useRowIds() {
  const base = useId();
  return {
    identifier: `${base}identifier`,
    title: `${base}title`,
    excerpt: `${base}excerpt`,
    priority: `${base}priority`,
    status: `${base}status`,
    summary: `${base}summary`,
    context: `${base}context`,
    handoff: `${base}handoff`,
    holder: `${base}holder`,
    held: `${base}held`,
    since: `${base}since`,
    labels: `${base}labels`,
    spans: `${base}spans`,
    selected: `${base}selected`,
    mention: `${base}mention`,
  };
}

type RowIds = ReturnType<typeof useRowIds>;

function holderInSpans({ id }: ListedTask, axis: Axis | undefined) {
  const last = axis?.spans.get(id)?.at(-1);
  return !!last && !isClosed(last.statusType);
}

function describedBy(
  ids: RowIds,
  { task, mention }: TaskRowData,
  { fields, holder, axis }: TaskPresentation,
): string {
  const holderShown =
    fields.fieldAssignee &&
    (holder === "name" || (holder === "role" && task.delegateId !== null)) &&
    !holderInSpans(task, axis);
  return [
    ids.selected,
    mention ? ids.mention : null,
    fields.fieldPriority ? ids.priority : null,
    ids.status,
    ids.summary,
    ids.context,
    fields.fieldLabels ? ids.labels : null,
    ids.since,
    !axis || holder === "group" ? ids.held : null,
    axis ? ids.spans : null,
    holderShown ? ids.holder : null,
  ]
    .filter((id) => id !== null)
    .join(" ");
}

const dueLooks = {
  overdue: { words: "overdue", color: "text-danger" },
  soon: { words: "due soon", color: "text-ink" },
  later: { words: "due", color: "text-ink-muted" },
};

export function DueDate({
  dueOn,
  status,
  timeZone,
}: {
  dueOn: string;
  status: Pick<Status, "type"> | null;
  timeZone: string | undefined;
}) {
  const today = calendarDay(new Date(), timeZone);
  const finished = status?.type === "completed" || status?.type === "canceled";
  const due = dueOf(dueOn, today, finished);
  const { words, color } = dueLooks[due];
  return (
    <span className={`flex shrink-0 items-center gap-0.5 text-xs ${color}`}>
      <DueIcon due={due} />
      <span className="sr-only">{words} </span>
      <time dateTime={dueOn}>{shortDay(dueOn, today)}</time>
    </span>
  );
}

export function BlockedSign() {
  return (
    <span
      title="Blocked"
      className="relative z-10 flex shrink-0 items-center text-danger"
    >
      <BlockedIcon />
      <span className="sr-only">Blocked</span>
    </span>
  );
}

export function TaskPropertySummary({
  id,
  row: { task, status, statusChoices },
  presentation: { statusInHeading, timeZone, axis, workspace },
}: {
  id: string;
  row: TaskRowData;
  presentation: TaskPresentation;
}) {
  const team = workspace?.teams.find(({ id }) => id === task.projectId);
  const showStatus = workspace
    ? statusChoices.filter(({ type }) => type === status?.type).length > 1
    : !statusInHeading;
  return (
    <span id={id} className="contents">
      {team && (
        <span className="text-xs text-ink-muted wrap-anywhere">
          {team.name}
        </span>
      )}
      {!showStatus || status === null ? null : (
        <span
          title={status.name}
          className={`min-w-0 truncate text-xs text-ink-muted ${workspace ? "whitespace-normal wrap-anywhere" : "max-sm:sr-only"} ${axis ? "shrink-[99] xl:max-w-20 xl:shrink" : "max-w-48 shrink-[2999] @min-[44rem]/rows:shrink"}`}
        >
          {status.name}
        </span>
      )}
      {task.isBlocked ? <BlockedSign /> : null}
      {task.dueOn === null ? null : (
        <DueDate dueOn={task.dueOn} status={status} timeZone={timeZone} />
      )}
      {task.pullRequestCount === 0 ? null : (
        <span className="flex shrink-0 items-center gap-0.5 text-xs text-ink-muted">
          <PullRequestIcon
            state={task.pullRequestState}
            draft={task.pullRequestDraft}
          />
          {task.pullRequestCount}
          <span className="sr-only">
            {task.pullRequestCount === 1 ? " pull request" : " pull requests"}
            {task.pullRequestState
              ? `, ${task.pullRequestDraft ? "draft" : task.pullRequestState}`
              : null}
          </span>
        </span>
      )}
    </span>
  );
}

function Holder({
  id,
  row: { task, delegatedToMe },
  presentation: { fields, holder, axis },
  inRow = false,
}: {
  id: string;
  row: TaskRowData;
  presentation: TaskPresentation;
  inRow?: boolean;
}) {
  const lookup = useContext(RowActorLookup);
  if (!fields.fieldAssignee || holder === "group") return null;
  if (holder === "name" && task.delegateId === null) {
    return (
      <span
        id={id}
        className={`min-w-0 truncate text-right text-xs text-ink-muted ${inRow ? "max-w-full max-md:text-left md:order-1 md:w-34 md:shrink-[999]" : "w-34"}`}
      >
        <ClippedName
          label={
            task.holderId === null ? "Unassigned" : lookup(task.holderId).name
          }
        />
      </span>
    );
  }
  if (task.delegateId === null) return null;
  const name = delegatedToMe
    ? "you"
    : lookup(task.delegateId, "a former member").name;
  return (
    <span
      id={id}
      title={`Delegated to ${name}`}
      className={`flex h-4 min-w-0 flex-row-reverse flex-wrap overflow-hidden text-xs text-ink-muted ${inRow ? `md:order-1 md:max-w-48 md:shrink-[999] lg:max-w-56 ${axis ? "@min-[60rem]/rows:min-w-6" : ""} ${holder === "name" ? "md:max-lg:w-32" : ""}` : ""}`}
    >
      <span className="order-2 shrink-0 whitespace-nowrap">Delegated to</span>
      <span className="order-1 grow basis-0.5 overflow-hidden whitespace-pre">
        {" "}
      </span>
      <span className="max-w-full truncate">{name}</span>
    </span>
  );
}

const heldInRow =
  "max-md:min-h-6 max-md:min-w-6 md:order-1 md:@max-[44rem]/rows:-ml-2 md:@max-[44rem]/rows:w-0 md:@max-[44rem]/rows:overflow-hidden @min-[44rem]/rows:min-w-18";
const sinceInRow =
  "justify-end max-md:absolute max-md:top-1 max-md:right-2 max-md:h-6 max-md:min-w-6 max-md:@max-[20rem]/rows:static max-md:@max-[20rem]/rows:ml-auto md:order-1 md:@max-[44rem]/rows:-ml-2 md:@max-[44rem]/rows:w-0 md:@max-[44rem]/rows:overflow-hidden @min-[44rem]/rows:min-w-14";
const finishedInRow =
  "justify-end max-md:absolute max-md:top-1 max-md:right-2 max-md:h-6 max-md:min-w-6 max-md:@max-[20rem]/rows:static max-md:@max-[20rem]/rows:ml-auto md:order-1 md:w-18";

function rowContext(
  id: string,
  { row, presentation }: ItemProps,
  inRow = false,
) {
  const { task } = row;
  const { fields } = presentation;
  if (task.parentIdentifier === undefined) return null;
  const parent = fields.fieldParent && task.parentIdentifier;
  const { completed, canceled } = task.childCounts;
  const total = Object.values(task.childCounts).reduce(
    (sum, count) => sum + count,
    0,
  );
  const finished = completed + canceled;
  const ratio = `${finished}/${total}`;
  const words = `${finished} of ${total} sub-tasks ${canceled ? `closed, ${canceled} canceled` : "done"}`;
  if (!parent && (!fields.fieldSubTasks || !total)) return null;
  return (
    <span
      id={id}
      className={`flex h-4 min-w-0 max-w-full shrink-0 flex-wrap content-start gap-2 overflow-hidden whitespace-nowrap text-xs text-ink-muted ${inRow ? "max-md:absolute max-md:inset-x-2 max-md:left-[var(--row-controls,1.25rem)] max-md:bottom-1 md:@max-[44rem]/rows:sr-only md:@min-[44rem]/rows:flex-row-reverse md:@min-[44rem]/rows:justify-end md:@min-[44rem]/rows:before:order-first md:@min-[44rem]/rows:before:h-4 md:@min-[44rem]/rows:before:w-px md:@min-[44rem]/rows:before:shrink-0 md:@min-[44rem]/rows:before:-mr-2 md:@min-[44rem]/rows:before:content-['']" : "absolute inset-x-2.5 bottom-2.5"}`}
    >
      {parent && <span className="shrink-0">Parent {parent}</span>}
      {fields.fieldSubTasks && total > 0 && (
        <span
          className={`flex shrink-0 items-center gap-0.5 pointer-fine:relative pointer-fine:z-10 ${inRow ? "md:@min-[44rem]/rows:-order-1" : ""}`}
          title={words}
        >
          <MenuIcon />
          <span aria-hidden>{ratio}</span>
          <span className="sr-only">{words}</span>
        </span>
      )}
    </span>
  );
}

function HeldTime({
  id,
  row,
  presentation: { fields, holder },
  inRow = false,
}: Parameters<typeof Holder>[0]) {
  if (row.snoozedUntil) return <SnoozedUntil id={id} at={row.snoozedUntil} />;
  if (!fields.fieldAssignee || !fields.fieldTimeWithHolder) return null;
  if (inRow && holder === "name" && heldSince(row) === null)
    return (
      <span className="max-md:hidden md:order-1 md:@max-[44rem]/rows:hidden md:w-18" />
    );
  if (holder === "group" && row.task.holderActedAt !== undefined)
    return <LastUpdate id={id} row={row} className="md:order-1" />;
  return (
    <ShownHolderTime
      id={id}
      row={row}
      onlyWaiting={holder === "role" && row.task.delegateId === null}
      inWords={holder === "group"}
      className={inRow ? (holder === "group" ? "md:order-1" : heldInRow) : ""}
    />
  );
}

const stretchedLink =
  "outline-none in-data-selecting:scroll-mb-40 max-md:in-data-selecting:scroll-mb-48 after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:outline-2 focus-visible:after:outline-focus focus-visible:after:-outline-offset-2";

type ItemProps = {
  row: TaskRowData;
  labels: readonly Label[];
  presentation: TaskPresentation;
  write: TaskWrite;
  onOpen: ReturnType<typeof useReturnFocus>;
  selection: TaskSelection;
  peek: ReturnType<typeof useTaskPeek>;
  set?: readonly [number, number] | undefined;
  departed?: boolean | undefined;
  order?: OrderGroup | null;
};

function DepartedRow({ children, ...props }: ComponentProps<"li">) {
  return (
    <li {...props} data-departed>
      <div className="contents" inert aria-hidden>
        {children}
      </div>
      <span className="pointer-events-none absolute right-2 top-1 z-10 rounded bg-surface px-1 text-xs text-ink-muted">
        No longer in view
      </span>
    </li>
  );
}

function openOrSelect({ row: { task }, onOpen, selection }: ItemProps) {
  return (click: MouseEvent<HTMLAnchorElement>) => {
    if (!click.shiftKey) return onOpen(task.identifier, click);
    click.preventDefault();
    selection.extend(click.currentTarget);
  };
}

function taskLabels(id: string, item: ItemProps, inRow = false) {
  const { row, labels, presentation } = item;
  if (!presentation.fields.fieldLabels || !row.task.labelIds.length)
    return <span id={id} hidden />;
  const size = inRow
    ? "min-w-0 max-w-28 shrink-[999999] overflow-hidden md:max-w-48 lg:max-w-64 xl:shrink-0"
    : "min-w-12";
  return (
    <span id={id} className={`h-4 text-xs ${size}`}>
      <span className="sr-only">
        {labels.map(({ name }) => name).join(", ")}
      </span>
      <span
        aria-hidden
        className={`flex min-w-0 gap-1 ${inRow ? "md:justify-end" : ""}`}
      >
        {labels.slice(0, 2).map(({ id, name, color }, index) => (
          <span
            key={id}
            dir="auto"
            title={name}
            className={`h-4 min-w-0 max-w-28 truncate rounded border-l-4 pl-1 ${inRow && index ? "max-lg:hidden" : ""}`}
            style={{ borderColor: color }}
          >
            {name}
          </span>
        ))}
        {inRow && labels.length > 1 && (
          <span className="shrink-0 lg:hidden">+{labels.length - 1}</span>
        )}
        {labels.length > 2 && (
          <span className={inRow ? "shrink-0 max-lg:hidden" : "shrink-0"}>
            +{labels.length - 2}
          </span>
        )}
      </span>
    </span>
  );
}

function RowTime({
  id,
  row,
  presentation: { fields },
  inRow = false,
}: {
  id: string;
  row: TaskRowData;
  presentation: TaskPresentation;
  inRow?: boolean;
}) {
  const at = row.task.completedAt ?? row.task.canceledAt;
  const className = inRow
    ? fields.orderByRecentlyFinished
      ? finishedInRow
      : sinceInRow
    : "max-md:ml-auto";
  if (fields.orderByRecentlyFinished && at)
    return (
      <span
        id={id}
        className={`relative z-10 flex shrink-0 pointer-coarse:pointer-events-none items-center whitespace-nowrap ${className}`}
      >
        <span className="sr-only">Finished </span>
        <ShortWhen at={at} />
      </span>
    );
  return fields.fieldTimeInStatus ? (
    <StatusTime id={id} row={row} className={className} />
  ) : inRow && fields.orderByRecentlyFinished ? (
    <span aria-hidden className={`shrink-0 ${className}`} />
  ) : null;
}

const axisRow =
  "col-span-full md:@max-[60rem]/rows:block md:@max-[60rem]/rows:contain-inline-size @min-[60rem]/rows:grid @min-[60rem]/rows:grid-cols-subgrid @min-[60rem]/rows:grid-rows-[calc(2.5rem-1px)_auto]";
const rowPadding =
  "pr-2 pl-6 md:pl-5 any-pointer-coarse:md:pr-10 md:@min-[44rem]/rows:pr-10 xl:pr-10";

function HandoffLine({
  id,
  handoff,
  holderId,
}: {
  id: string;
  handoff: NonNullable<ListedTask["lastHandoff"]>;
  holderId: ActorId | null | undefined;
}) {
  const names = useContext(RowActorLookup);
  const { name } = names(handoff.actorId, serverName);
  const age = useSyncExternalStore(everyTenSeconds, () =>
    elapsed(millisecondsSince(handoff.at)),
  );
  const when = age === "now" ? "just now" : `${age} ago`;
  const note = handoff.text ?? "No note";
  const description = `Last hand-off by ${name}, ${when}. ${note}`;
  return (
    <span
      id={id}
      title={description}
      className="relative z-1 col-span-full row-start-3 min-w-0 text-xs text-ink-muted md:row-start-2"
    >
      <span className="sr-only">
        {holderId !== undefined &&
          `Holder: ${holderId ? names(holderId).name : "Unassigned"}. `}
        {description}
      </span>
      <span aria-hidden className="line-clamp-2 wrap-anywhere md:line-clamp-1">
        <HandoffIcon />
        {name} ·{" "}
        <time dateTime={handoff.at} className="whitespace-nowrap">
          {when}
        </time>{" "}
        · {note}
      </span>
    </span>
  );
}

function TaskRow(item: ItemProps & { freeze: () => () => void }) {
  const { row, presentation, write, selection, onOpen, order } = item;
  const Row = item.departed ? DepartedRow : "li";
  const { axis, q } = presentation;
  const selected = selection.ids?.has(row.task.id) ?? false;
  const { task } = row;
  const ids = useRowIds();
  const excerpt = useMemo(() => taskExcerpt(task, q), [task, q]);
  const context = rowContext(ids.context, item, true);
  const handoff =
    !axis && presentation.fields.fieldLastHandoff && task.lastHandoff;
  const description =
    describedBy(ids, row, presentation) + (excerpt ? ` ${ids.excerpt}` : "");
  const titleWidth =
    presentation.holder === "role" ? "md:min-w-24" : "md:min-w-16";
  const handoffColumns = presentation.fields.fieldPriority
    ? "grid-cols-[auto_auto_auto_minmax(0,1fr)] md:grid-cols-[auto_auto_auto_[title]_minmax(8rem,1fr)_[properties]_minmax(0,auto)]"
    : "grid-cols-[auto_auto_minmax(0,1fr)] md:grid-cols-[auto_auto_[title]_minmax(8rem,1fr)_[properties]_minmax(0,auto)]";
  const titleContext = context
    ? "md:@min-[44rem]/rows:flex-wrap md:@min-[44rem]/rows:gap-x-2"
    : "";
  const touchInset = order
    ? "any-pointer-coarse:[--row-controls:4.75rem]"
    : task.archivedAt === null
      ? "any-pointer-coarse:[--row-controls:2.75rem]"
      : "";
  const contents = (
    <>
      {task.archivedAt === null && (
        <Checkbox.Root
          checked={selected}
          onClick={(click) => {
            if (!click.shiftKey) return selection.toggle(task.id);
            click.preventDefault();
            selection.extend(click.currentTarget);
          }}
          aria-label={`Select ${task.identifier}`}
          className="absolute top-1 left-0 z-10 grid h-6 w-6 place-items-center md:top-0 md:w-5 md:h-full opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 in-data-selecting:opacity-100 any-pointer-coarse:top-0 any-pointer-coarse:size-11 any-pointer-coarse:opacity-100"
        >
          <span className="grid size-3.5 place-items-center rounded border border-field-boundary bg-surface text-xs leading-none">
            <Checkbox.Indicator>✓</Checkbox.Indicator>
          </span>
        </Checkbox.Root>
      )}
      {order && <OrderHandle task={task} order={order} freeze={item.freeze} />}
      <span id={ids.selected} hidden>
        {selected && "Selected"}
      </span>
      {presentation.fields.fieldPriority ? (
        <RowPicker id={ids.priority} kind="priority" row={row} write={write} />
      ) : null}
      <span
        id={ids.identifier}
        className="w-[calc(var(--identifier-width)+1px)] shrink-0 whitespace-nowrap font-mono text-xs text-ink-muted"
      >
        {task.identifier}
      </span>
      <RowPicker id={ids.status} kind="status" row={row} write={write} />
      <TaskRowLink
        identifier={task.identifier}
        data-row={item.departed ? undefined : task.id}
        data-written-here={write.writtenHere(task) || undefined}
        data-reveal-moved={write.revealMoved(task) || undefined}
        aria-labelledby={`${ids.identifier} ${ids.title}${task.duplicateOf ? ` ${ids.title}-duplicate` : ""}`}
        aria-describedby={
          handoff ? `${description} ${ids.handoff}` : description
        }
        onClick={openOrSelect(item)}
        onKeyDown={(event) => {
          if (order && write.available) orderByKey(order, task, event);
          if (!event.defaultPrevented) item.peek.onRowKey(task.id)(event);
        }}
        aria-keyshortcuts={
          order && write.available
            ? "Alt+ArrowUp Alt+ArrowDown Alt+Shift+ArrowUp Alt+Shift+ArrowDown"
            : undefined
        }
        className={`after:left-[var(--row-controls,0px)] min-w-0 xl:@min-[44rem]/rows:min-w-28 ${handoff ? "col-span-full row-span-3 row-start-2 grid grid-rows-subgrid md:col-start-[title] md:row-span-2 md:row-start-1 md:grid-cols-subgrid" : `flex w-full items-center md:w-auto ${titleWidth} ${presentation.holder === "group" ? "max-md:w-auto max-md:flex-1 max-md:@max-[20rem]/rows:min-w-full" : ""} ${titleContext} ${context ? "md:@min-[55rem]/rows:basis-80" : ""} md:grow md:shrink-[999] md:basis-60 @min-[60rem]/rows:col-start-4`} ${stretchedLink}`}
      >
        <span
          className={
            handoff ? `flex min-w-0 items-center ${titleContext}` : "contents"
          }
        >
          <span
            dir="auto"
            id={excerpt ? undefined : ids.title}
            className={`min-w-0 max-w-full truncate max-md:@max-[20rem]/rows:whitespace-normal max-md:@max-[20rem]/rows:wrap-anywhere ${context ? "max-md:flex-1 md:@max-[44rem]/rows:flex-1 md:@min-[44rem]/rows:max-w-[min(100%,max(9.5rem,100%_-_10.5rem))]" : task.duplicateOf ? "" : "flex-1"} ${row.status?.type === "canceled" || task.duplicateOf ? "text-ink-muted line-through" : ""}`}
          >
            {excerpt ? <span id={ids.title}>{task.title}</span> : task.title}
            {excerpt && (
              <small id={ids.excerpt} className="block truncate text-ink-muted">
                {excerpt}
              </small>
            )}
          </span>
          {task.duplicateOf && (
            <span
              id={`${ids.title}-duplicate`}
              className="ml-2 shrink-0 text-xs text-ink-muted"
            >
              Duplicate of {task.duplicateOf}
            </span>
          )}
          {context}
        </span>
        {handoff && (
          <HandoffLine
            id={ids.handoff}
            handoff={handoff}
            holderId={
              presentation.fields.fieldAssignee ? undefined : task.holderId
            }
          />
        )}
      </TaskRowLink>
      <PeekButton
        task={task}
        peek={item.peek}
        className="absolute top-2 right-2 max-xl:bg-surface"
      />
      <div
        className={`flex w-full min-w-0 items-center gap-2 ${handoff ? "col-span-full row-start-3 overflow-hidden md:col-start-[properties] md:row-start-1" : "md:contents"} ${axis ? "@min-[60rem]/rows:col-start-5 @min-[60rem]/rows:flex @min-[60rem]/rows:justify-end" : ""}`}
      >
        <span
          className={`contents ${presentation.holder !== "group" && holderInSpans(task, axis) ? "max-md:hidden" : task.delegateId === null && presentation.holder === "name" ? "max-md:flex max-md:min-w-0 max-md:flex-wrap max-md:items-center max-md:gap-x-2" : ""}`}
        >
          <Holder id={ids.holder} row={row} presentation={presentation} inRow />
          <HeldTime id={ids.held} row={row} presentation={presentation} inRow />
        </span>
        {taskLabels(ids.labels, item, true)}
        <TaskPropertySummary
          id={ids.summary}
          row={row}
          presentation={presentation}
        />
        <RowTime id={ids.since} row={row} presentation={presentation} inRow />
      </div>
    </>
  );
  return (
    <Row
      aria-posinset={item.set?.[0]}
      aria-setsize={item.set?.[1]}
      data-selected={selected || undefined}
      className={`group/row relative min-h-10 items-center gap-x-2 gap-y-0 border-line border-b data-selected:bg-tint py-1 text-[13px] last:border-b-0 hover:bg-hover has-[a:focus-visible]:bg-hover ${handoff ? `grid md:py-1.5 ${handoffColumns}` : `flex flex-wrap md:flex-nowrap md:py-0 ${axis ? axisRow : `md:[content-visibility:auto] print:[content-visibility:visible] ${row.mention ? "md:h-16 md:pb-6 md:[contain-intrinsic-size:auto_4rem]" : "md:h-10 md:[contain-intrinsic-size:auto_2.5rem]"}`}`} ${rowPadding} ${touchInset && `${touchInset} any-pointer-coarse:pl-(--row-controls) any-pointer-coarse:min-h-[45px]`} ${order ? "pl-16 md:pl-16 min-h-11 data-dragging:opacity-50 data-[order-gap=before]:before:absolute data-[order-gap=before]:before:inset-x-0 data-[order-gap=before]:before:top-0 data-[order-gap=before]:before:border-t-2 data-[order-gap=before]:before:border-focus data-[order-gap=after]:after:absolute data-[order-gap=after]:after:inset-x-0 data-[order-gap=after]:after:bottom-0 data-[order-gap=after]:after:border-b-2 data-[order-gap=after]:after:border-focus" : ""} ${context ? "max-md:pb-5" : ""}`}
    >
      {axis ? (
        <div
          className={`contents md:@max-[60rem]/rows:flex md:@max-[60rem]/rows:h-14 md:@max-[60rem]/rows:items-center md:@max-[60rem]/rows:gap-2 md:@max-[60rem]/rows:pb-5 ${presentation.holder === "group" ? "md:@max-[44rem]/rows:pr-8" : ""}`}
        >
          {contents}
        </div>
      ) : (
        contents
      )}
      {axis && (
        <RowSpans
          {...{ row, axis, id: ids.spans, onClick: openOrSelect(item) }}
        />
      )}
      {row.mention && (
        <MentionLine
          id={ids.mention}
          mention={row.mention}
          onOpen={onOpen}
          onKeyDown={item.peek.onRowKey(task.id)}
          className={`w-full text-xs ${axis ? "col-span-full row-start-3" : "md:absolute md:bottom-1 md:left-5 md:w-auto md:max-w-[calc(100%-3.75rem)]"}`}
        />
      )}
    </Row>
  );
}

type BoardDrag = { id: string; from: string; over: string | null };

function dropStateOf(drop: CardDrop | null | undefined, over: boolean) {
  if (!drop || drop === "same") return undefined;
  if (drop === "refused") return over ? "refused-over" : "refused";
  return over ? "accept" : undefined;
}

function TaskCard(
  props: ItemProps & {
    active: boolean;
    onDrag: ((on: boolean) => void) | null;
  },
) {
  const { row, presentation, write, selection, peek, active, onDrag } = props;
  const Card = props.departed ? DepartedRow : "li";
  const selected = selection.ids?.has(row.task.id);
  const { task } = row;
  const ids = useRowIds();
  const context = rowContext(ids.context, props);
  return (
    <Card
      aria-posinset={props.set?.[0]}
      aria-setsize={props.set?.[1]}
      draggable={!props.departed && write.available && !!onDrag}
      data-dragging={active ? "" : undefined}
      data-selected={selected || undefined}
      onDragStart={(e) => {
        const src = e.target;
        if (!onDrag || !write.available || !(src instanceof Element)) return;
        if (src !== e.currentTarget && !src.matches("a[data-row]")) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.containsNode(src, true)) return;
        const url = new URL(`/tasks/${task.identifier}`, location.href).href;
        e.dataTransfer.effectAllowed = "all";
        e.dataTransfer.setData("text/uri-list", url);
        e.dataTransfer.setData("text/plain", url);
        onDrag(true);
      }}
      onDragEnd={() => onDrag?.(false)}
      className={`relative grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5 rounded-md border border-field-boundary bg-surface p-2.5 text-[13px] shadow-xs hover:border-ink-muted data-dragging:opacity-40 data-selected:border-focus data-selected:bg-tint ${context ? "pb-8" : ""}`}
    >
      <span id={ids.selected} hidden>
        {selected && "Selected"}
      </span>
      <div className="flex min-w-0 items-center gap-2">
        <span
          id={ids.identifier}
          className="flex-1 whitespace-nowrap font-mono text-xs text-ink-muted"
        >
          {task.identifier}
        </span>
        <Holder id={ids.holder} row={row} presentation={presentation} />
        <HeldTime id={ids.held} row={row} presentation={presentation} />
      </div>
      <TaskRowLink
        identifier={task.identifier}
        data-row={props.departed ? undefined : task.id}
        data-written-here={write.writtenHere(task) || undefined}
        data-reveal-moved={write.revealMoved(task) || undefined}
        aria-labelledby={`${ids.identifier} ${ids.title}${task.duplicateOf ? ` ${ids.title}-duplicate` : ""}`}
        aria-describedby={describedBy(ids, row, presentation)}
        onClick={openOrSelect(props)}
        onKeyDown={peek.onRowKey(task.id)}
        className={stretchedLink}
      >
        <span
          dir="auto"
          id={ids.title}
          className={
            task.duplicateOf
              ? "line-clamp-2 text-ink-muted line-through"
              : "line-clamp-2"
          }
        >
          {task.title}
        </span>
        {task.duplicateOf && (
          <span
            id={`${ids.title}-duplicate`}
            className="text-xs text-ink-muted"
          >
            Duplicate of {task.duplicateOf}
          </span>
        )}
        {context}
      </TaskRowLink>
      {taskLabels(ids.labels, props)}
      <div className="flex flex-wrap items-center gap-1.5">
        {presentation.fields.fieldPriority ? (
          <RowPicker
            id={ids.priority}
            kind="priority"
            row={row}
            write={write}
          />
        ) : null}
        <RowPicker id={ids.status} kind="status" row={row} write={write} />
        <TaskPropertySummary
          id={ids.summary}
          row={row}
          presentation={presentation}
        />
        <PeekButton task={task} peek={peek} className="relative ml-auto" />
        <RowTime id={ids.since} row={row} presentation={presentation} />
      </div>
    </Card>
  );
}

function useHeadingLabel(): (heading: GroupHeading) => string {
  const actorName = useActorNames();
  return (heading) => {
    if (heading.kind === "status") return heading.status.name;
    if (!("actorId" in heading) || !heading.actorId) return heading.label;
    const text = actorName(heading.actorId);
    return heading.handle ? `${text} @${heading.handle}` : text;
  };
}

function GroupTitle({
  heading,
  count,
  accessibleName,
  handle,
}: {
  heading: GroupHeading;
  count: number | string;
  accessibleName?: string | undefined;
  handle?: string | undefined;
}) {
  const shownHandle = "actorId" in heading ? heading.handle : handle;
  return (
    <h2
      aria-label={accessibleName}
      className="flex min-w-0 items-center gap-2 px-2 pb-1 text-[13px] font-medium text-ink-muted"
    >
      {heading.kind === "status" ? <StatusDot status={heading.status} /> : null}
      {heading.kind === "priority" ? (
        <PriorityIcon priority={heading.priority} decorative />
      ) : null}
      <span className="min-w-0 truncate text-ink">
        {heading.kind === "status" ? (
          heading.status.name
        ) : "actorId" in heading && heading.actorId ? (
          <ActorLink id={heading.actorId} truncated />
        ) : heading.kind === "agent" ? (
          heading.link
        ) : (
          heading.label
        )}
      </span>
      {shownHandle ? (
        <span
          className={`max-w-1/2 shrink-0 ${handle ? "wrap-anywhere" : "truncate"}`}
          title={`@${shownHandle}`}
        >
          @{shownHandle}
        </span>
      ) : null}
      <span className="shrink-0 text-ink-muted">
        {count}
        {heading.kind === "text" && heading.oldest ? (
          <>
            {" · oldest "}
            <Total past={0} since={heading.oldest} />
          </>
        ) : null}
      </span>
    </h2>
  );
}

type NewTaskStart = { statusId: StatusId } | { assigneeId: ActorId | null };

function startOf(heading: GroupHeading): NewTaskStart | null {
  if (heading.kind === "status") return { statusId: heading.status.id };
  return "actorId" in heading && heading.startable
    ? { assigneeId: heading.actorId }
    : null;
}

function NewTaskIn({ name, onClick }: { name: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={`New task in ${name}`}
      title={`New task in ${name}`}
      onClick={onClick}
      className="grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
    >
      <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
        <path
          d="M8 3.5v9M3.5 8h9"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );
}

export function WriteProblem({ write }: { write: TaskWrite }) {
  return write.problem === null ? null : <FormAlert>{write.problem}</FormAlert>;
}

type ViewProps = {
  groups: (TaskGroup<TaskRowData> & GroupDetails)[];
  presentation: TaskPresentation;
  keepSelectionFocus?: boolean;
  empty?: ReactNode;
};
type GroupDetails = {
  accessibleName?: string;
  footer?: ReactNode;
  handle?: string | undefined;
};

function useProgressiveLimit(
  total: number,
  init: number,
  step: number,
  sel: boolean,
) {
  const restored = Boolean(useContext(UndoNotice)?.restored);
  const full = useHasSavedFocus() || restored || sel || window.scrollY > 0;
  const [limit, setLimit] = useState(() =>
    full || total <= init ? Number.POSITIVE_INFINITY : init,
  );
  if (full && limit !== Number.POSITIVE_INFINITY)
    setLimit(Number.POSITIVE_INFINITY);
  const shown = full || limit >= total ? Number.POSITIVE_INFINITY : limit;
  useEffect(() => {
    if (shown >= total) return;
    const stop = new AbortController();
    const next = () =>
      setLimit((n) =>
        n + step >= total ? Number.POSITIVE_INFINITY : n + step,
      );
    let timer = 0;
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => startTransition(next), 0);
    });
    const flush = () => flushSync(() => setLimit(Number.POSITIVE_INFINITY));
    const onKey = (e: KeyboardEvent) => {
      const nav = /^(j|k|Arrow|Home|End|Page)/i.test(e.key);
      if (
        nav ||
        rowLinkAt(e.target) ||
        ((e.ctrlKey || e.metaKey) && /^[af]$/i.test(e.key))
      )
        flush();
    };
    document.addEventListener("keydown", onKey, {
      capture: true,
      signal: stop.signal,
    });
    window.addEventListener("beforeprint", flush, { signal: stop.signal });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      stop.abort();
    };
  }, [shown, total, step]);
  return shown;
}

export function TaskList({
  groups: latest,
  presentation,
  keepSelectionFocus,
  empty,
  selected,
  move,
}: Omit<ViewProps, "groups"> & {
  groups: (TaskGroup<TaskRowData> & GroupDetails)[];
  selected?: Parameters<typeof useTaskSelection>[2];
  move?: OrderGroup["move"] | undefined;
}) {
  const [events, groups, release, active, departed, freeze] = useRowOrder(
    latest,
    presentation.fields,
    true,
  );
  const picturedPresentation = useRef(presentation);
  if (!departed) picturedPresentation.current = presentation;
  const lookup = useActorLookup();
  const labelsOf = useTaskLabels(groups, presentation.fields.fieldLabels);
  const selection = useTaskSelection(
    active,
    (task) => write.followFocus(task),
    selected,
  );
  const total = groups.reduce((sum, g) => sum + g.rows.length, 0);
  let left = useProgressiveLimit(
    total,
    25,
    120,
    !!presentation.workspace || selection.rows.length > 0,
  );
  const partial = left < total;
  const peek = useTaskPeek(active);
  const listRef = useRowNavigation<HTMLDivElement>("list", selection.extend);
  const onOpen = useReturnFocus(listRef);
  const write = useTaskWrite(
    listRef,
    release,
    presentation.workspace,
    peek.row?.task,
  );
  useFocusOnTheMovedRow(listRef, keepSelectionFocus ? selection : undefined);
  const headingLabel = useHeadingLabel();
  const rowsOf = (group: TaskGroup<TaskRowData>) => {
    const shown = group.rows.slice(0, Math.max(0, left));
    left -= group.rows.length;
    const order: OrderGroup | null =
      move && shown.length > 1 && selection.rows.length === 0
        ? {
            rows: group.rows.map(({ task }) => task),
            move: (...args) => {
              release();
              return move(...args);
            },
          }
        : null;
    return (
      <ul
        className={`@container/rows ${rowsStyle} ${presentation.axis ? "gap-x-2 md:grid md:grid-cols-[auto_auto_auto_minmax(9.5rem,1fr)_minmax(0,max-content)_min(20.5rem,50%)]" : ""}`}
      >
        {presentation.axis && (
          <AxisMarks days={presentation.axis.days} className={rowPadding} />
        )}
        <RowActorLookup value={lookup}>
          {shown.map((row, index) => (
            <TaskRow
              key={row.task.id}
              row={row}
              departed={departed?.(row.task.id)}
              set={partial ? [index + 1, group.rows.length] : undefined}
              labels={labelsOf(row.task)}
              presentation={picturedPresentation.current}
              write={write}
              onOpen={onOpen}
              selection={selection}
              peek={peek}
              order={departed?.(row.task.id) ? null : order}
              freeze={freeze}
            />
          ))}
        </RowActorLookup>
      </ul>
    );
  };
  const groupContents = (group: (typeof groups)[number]) => (
    <>
      {(group.heading === null || group.rows.length > 0) && rowsOf(group)}
      {group.footer}
    </>
  );
  return (
    <div
      ref={listRef}
      {...(presentation.workspace ? {} : events)}
      data-task-rows
      data-selecting={selection.rows.length > 0 || undefined}
      className="mt-4 grid grid-cols-1 gap-6"
      style={
        {
          "--identifier-width": `${identifierWidth(groups)}ch`,
        } as CSSProperties
      }
    >
      {selection.rows.length === 0 && <WriteProblem write={write} />}
      {groups.length === 0 ? empty : null}
      {groups.map((group) =>
        group.heading === null ? (
          <div key={group.key}>{groupContents(group)}</div>
        ) : (
          <section
            key={group.key}
            aria-label={headingLabel(group.heading)}
            id={group.key === "waiting" ? "waiting" : undefined}
          >
            <GroupTitle
              heading={group.heading}
              count={group.count ?? group.rows.length}
              accessibleName={group.accessibleName}
              handle={group.handle}
            />
            {groupContents(group)}
          </section>
        ),
      )}
      <TaskKeyMenu groups={active} write={write} selection={selection} />
      <TaskPeek peek={peek} onOpen={onOpen} follow={write.followFocus} />
    </div>
  );
}

export function TaskBoard({
  groups: latest,
  presentation,
  keepSelectionFocus,
  empty,
  onNewTaskIn,
}: ViewProps & {
  onNewTaskIn?: ((start: NewTaskStart) => void) | undefined;
}) {
  const [events, groups, release, active, departed] = useRowOrder(
    latest,
    presentation.fields,
    true,
  );
  const lookup = useActorLookup();
  const labelsOf = useTaskLabels(groups, presentation.fields.fieldLabels);
  const headingLabel = useHeadingLabel();
  const selection = useTaskSelection(active, (task) => write.followFocus(task));
  const longest = Math.max(0, ...groups.map((g) => g.rows.length));
  const workspace = presentation.workspace;
  const { reportRefusal } = useCommandHost();
  const limit = useProgressiveLimit(
    longest,
    8,
    30,
    !!workspace || selection.rows.length > 0,
  );
  const partial = limit < longest;
  const peek = useTaskPeek(active);
  const boardRef = useRowNavigation<HTMLElement>("column", selection.extend);
  const lanesRef = useRef<HTMLDivElement>(null);
  const onOpen = useReturnFocus(boardRef);
  const write = useTaskWrite(
    boardRef,
    release,
    workspace,
    peek.row?.task,
    true,
  );
  useFocusOnTheMovedRow(boardRef, keepSelectionFocus ? selection : undefined);
  const [overflow, setOverflow] = useState({ start: false, end: false });
  const [drag, setDrag] = useState<BoardDrag | null>(null);
  const [moves, setMoves] = useState<Readonly<Record<string, string>>>({});
  const rows = groups.flatMap((g) => g.rows);
  const keys = new Set(groups.map((g) => g.key));
  const dest = (id: string) => (keys.has(moves[id] ?? "") ? moves[id] : null);
  const shown = groups.map((g) => ({
    ...g,
    rows: [
      ...g.rows.filter((r) => (dest(r.task.id) ?? g.key) === g.key),
      ...rows.filter((r) => dest(r.task.id) === g.key && !g.rows.includes(r)),
    ],
  }));
  const from = drag && active.find((g) => g.key === drag.from);
  const dragging = from?.rows.find((r) => r.task.id === drag?.id);
  const stale = drag !== null && !dragging;
  const edgeSpeed = useRef(0);
  const lockedWrite = { ...write, available: false, writtenHere: () => true };
  const left = (e: DragEvent) =>
    !e.currentTarget.contains(e.relatedTarget as Node | null);
  const onCardDrag = (id: string, fromKey: string) => (on: boolean) =>
    setDrag(on ? { id, from: fromKey, over: null } : null);
  useEffect(() => {
    if (!dragging) return void (stale && setDrag(null));
    const timer = window.setInterval(() => {
      if (boardRef.current) boardRef.current.scrollLeft += edgeSpeed.current;
    }, 16);
    return () => {
      clearInterval(timer);
      edgeSpeed.current = 0;
    };
  }, [stale, dragging, boardRef]);
  useEffect(() => {
    const board = boardRef.current;
    const lanes = lanesRef.current;
    if (board === null || lanes === null) return;

    const updateOverflow = () => {
      const { scrollLeft, scrollWidth, clientWidth } = board;
      const start = scrollLeft > 0.5;
      const end = scrollWidth - clientWidth - scrollLeft > 0.5;
      setOverflow((current) =>
        current.start === start && current.end === end
          ? current
          : { start, end },
      );
    };

    const resize = new ResizeObserver(updateOverflow);
    resize.observe(board);
    resize.observe(lanes);
    board.addEventListener("scroll", updateOverflow, { passive: true });
    return () => {
      resize.disconnect();
      board.removeEventListener("scroll", updateOverflow);
    };
  }, [boardRef]);
  return (
    <div
      data-selecting={selection.rows.length > 0 || undefined}
      className="mt-4 grid grid-cols-1 gap-3"
    >
      {selection.rows.length === 0 && <WriteProblem write={write} />}
      {groups.length === 0 ? empty : null}
      <div hidden={groups.length === 0} className="relative min-w-0 px-2">
        <section
          ref={boardRef}
          {...(workspace ? {} : events)}
          data-task-rows
          aria-label="Board"
          data-scroll-restoration-id="task-board"
          data-overflow={`${overflow.start ? "start" : ""} ${overflow.end ? "end" : ""}`.trim()}
          onDragOver={({ clientX }) => {
            if (!dragging || !boardRef.current) return;
            const { left, right } = boardRef.current.getBoundingClientRect();
            edgeSpeed.current = edgeScroll(clientX - left, right - clientX);
          }}
          onDragLeave={(e) => {
            if (left(e)) edgeSpeed.current = 0;
          }}
          className="overflow-x-auto pb-4"
        >
          <div ref={lanesRef} className="flex w-max items-start gap-3">
            {shown.map((group) => {
              const dragCard =
                group.heading?.kind === "holder" ? null : onCardDrag;
              const label =
                group.heading === null ? "" : headingLabel(group.heading);
              const start = group.heading && startOf(group.heading);
              const drop =
                dragging &&
                (workspace && drag?.from === group.key
                  ? "same"
                  : cardDropWrite(dragging, group.heading, !!workspace));
              const over = drag?.over === group.key;
              const onTarget = (e: DragEvent) => {
                if (!drop) return;
                const ok = typeof drop !== "string";
                if (ok || workspace) e.preventDefault();
                e.dataTransfer.dropEffect =
                  ok ||
                  (workspace &&
                    drop === "refused" &&
                    group.heading?.kind !== "outcome")
                    ? "move"
                    : "none";
                if (!over) setDrag((d) => d && { ...d, over: group.key });
              };
              return (
                <section
                  key={group.key}
                  aria-label={label}
                  data-row-column
                  data-drop-state={dropStateOf(drop, over)}
                  onDragEnter={onTarget}
                  onDragOver={onTarget}
                  onDragLeave={(e) =>
                    over && left(e) && setDrag((d) => d && { ...d, over: null })
                  }
                  onDrop={(e) => {
                    if (!dragging || !drop) return;
                    e.preventDefault();
                    setDrag(null);
                    if (typeof drop === "string") {
                      if (workspace && drop === "refused")
                        reportRefusal(
                          group.heading?.kind === "statusType"
                            ? "This team has no status of that type."
                            : "Drop tasks within the same team.",
                        );
                      return;
                    }
                    const { task } = dragging;
                    release();
                    setMoves((m) => ({ ...m, [task.id]: group.key }));
                    void write
                      .change(
                        [task],
                        drop,
                        undefined,
                        workspace
                          ? dragging.statusChoices.find(
                              ({ id }) => id === drop.statusId,
                            )?.name
                          : undefined,
                      )
                      .finally(() => setMoves(({ [task.id]: _, ...r }) => r));
                  }}
                  className="flex w-72 shrink-0 flex-col gap-2 rounded-lg bg-hover/60 p-2 data-[drop-state=accept]:bg-tint data-[drop-state=accept]:outline-2 data-[drop-state=accept]:outline-dashed data-[drop-state=accept]:outline-focus data-[drop-state=accept]:-outline-offset-2 data-[drop-state=refused]:opacity-50 data-[drop-state=refused-over]:bg-danger-surface/60 data-[drop-state=refused-over]:opacity-60 data-[drop-state=refused-over]:outline-2 data-[drop-state=refused-over]:outline-dotted data-[drop-state=refused-over]:outline-danger data-[drop-state=refused-over]:-outline-offset-2"
                >
                  {group.heading === null ? null : (
                    <div className="flex items-center justify-between gap-2">
                      <GroupTitle
                        heading={group.heading}
                        count={group.count ?? group.rows.length}
                      />
                      {start && onNewTaskIn ? (
                        <NewTaskIn
                          name={label}
                          onClick={() => onNewTaskIn(start)}
                        />
                      ) : null}
                    </div>
                  )}
                  <ul className="grid gap-2">
                    <RowActorLookup value={lookup}>
                      {group.rows.slice(0, limit).map((row, i) => (
                        <TaskCard
                          key={row.task.id}
                          row={row}
                          departed={departed?.(row.task.id)}
                          set={partial ? [i + 1, group.rows.length] : undefined}
                          labels={labelsOf(row.task)}
                          presentation={presentation}
                          write={row.task.id in moves ? lockedWrite : write}
                          onOpen={onOpen}
                          selection={selection}
                          peek={peek}
                          active={dragging?.task.id === row.task.id}
                          onDrag={dragCard?.(row.task.id, group.key) ?? null}
                        />
                      ))}
                    </RowActorLookup>
                  </ul>
                  {group.footer}
                </section>
              );
            })}
          </div>
        </section>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 bottom-4 flex items-start"
        >
          {overflow.start ? (
            <div
              data-board-cue="start"
              className="sticky top-0 h-dvh max-h-full w-2 shadow-[inset_8px_0_8px_-8px_var(--color-ink-faint)]"
            />
          ) : null}
          {overflow.end ? (
            <div
              data-board-cue="end"
              className="sticky top-0 ml-auto h-dvh max-h-full w-2 shadow-[inset_-8px_0_8px_-8px_var(--color-ink-faint)]"
            />
          ) : null}
        </div>
      </div>
      <TaskKeyMenu groups={active} write={write} selection={selection} />
      <TaskPeek peek={peek} onOpen={onOpen} follow={write.followFocus} />
    </div>
  );
}
