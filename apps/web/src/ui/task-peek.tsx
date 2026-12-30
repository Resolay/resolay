import { isProblem } from "@resolay/sdk";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type KeyboardEvent,
  type SyntheticEvent,
  useRef,
  useState,
} from "react";
import { isLive, olderCommentQuery, peekQuery, taskQuery } from "../api.ts";
import { serverName } from "../inbox.ts";
import { LinksAsText } from "../markdown/links.ts";
import { useActorNames } from "../names.ts";
import { BlockingTasks } from "../screens/task-relations.tsx";
import { pageHeading } from "../shell/command-host.tsx";
import { shellKeyOf, singleKeyShortcutsOn } from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import { ActorName, useActorText } from "./actor-name.tsx";
import { Button, buttonStyles } from "./button.tsx";
import { Dialog, DialogClose, DialogContent } from "./dialog.tsx";
import { PeekIcon } from "./icons.tsx";
import { Markdown } from "./markdown.tsx";
import { StatusDot } from "./status-dot.tsx";
import { taskCopyCommands } from "./task-copy.ts";
import { useConnectivity } from "./use-online.ts";
import type { useReturnFocus } from "./use-return-focus.ts";
import { rowSteps } from "./use-row-navigation.ts";
import { ShortWhen } from "./when.tsx";

type Peek = ReturnType<typeof useTaskPeek>;

export function useTaskPeek(groups: TaskGroup<TaskRowData>[]) {
  const [id, setId] = useState<string | null>(null);
  const openingOrder = useRef<string[]>([]);
  const opener = useRef<HTMLElement>(null);
  const listRows = () => groups.flatMap(({ rows }) => rows);
  const rows = id === null ? [] : listRows();
  const last = useRef<TaskRowData>(null);
  const current = rows.find(({ task }) => task.id === id);
  if (current) last.current = current;
  const row = id ? (current ?? last.current) : null;
  const left = !current;
  const open = (taskId: string, event: SyntheticEvent<HTMLElement>) => {
    opener.current = event.currentTarget;
    openingOrder.current = listRows().map(({ task }) => task.id);
    setId(taskId);
  };
  const move = (step: number) => {
    const remaining = new Set<string>(rows.map(({ task }) => task.id));
    if (id) remaining.add(id);
    const order = openingOrder.current.filter((id) => remaining.has(id));
    const next = id && order[order.indexOf(id) + step];
    if (!next) return false;
    opener.current = null;
    setId(next);
    return true;
  };
  const onRowKey =
    (taskId: string) => (event: KeyboardEvent<HTMLAnchorElement>) => {
      const key = shellKeyOf(event.nativeEvent, singleKeyShortcutsOn);
      if (event.repeat && event.key === " " && !event.shiftKey)
        if (singleKeyShortcutsOn()) event.preventDefault();
      if (key !== "peek" || document.querySelector("[data-dragging]")) return;
      event.preventDefault();
      open(taskId, event);
    };
  return { row, left, opener, open, move, onRowKey, close: () => setId(null) };
}

export function PeekButton({
  task,
  peek,
  className,
}: {
  task: TaskRowData["task"];
  peek: Peek;
  className: string;
}) {
  return (
    <button
      type="button"
      aria-label={`Peek at ${task.identifier}`}
      title="Peek"
      onClick={(event) => peek.open(task.id, event)}
      className={`z-10 grid size-6 shrink-0 place-items-center rounded text-ink-muted opacity-0 max-md:hidden hover:bg-hover hover:text-ink in-[li:hover]:opacity-100 in-[li:focus-within]:opacity-100 any-pointer-coarse:opacity-100 ${className}`}
    >
      <PeekIcon />
    </button>
  );
}

function HandoffPreview({
  task,
  onOpen,
}: Pick<TaskRowData, "task"> & { onOpen: ReturnType<typeof useReturnFocus> }) {
  const { data, error } = useQuery(peekQuery(task.identifier));
  const names = useActorNames();
  const note = error ? undefined : data?.currentHandoff;
  const { data: detail } = useQuery({
    ...taskQuery(task.identifier),
    enabled: task.isBlocked && !!note,
  });
  if (!error && data?.sentHandoffId)
    return (
      <DialogClose asChild>
        <Link
          to="/tasks/$identifier"
          params={{ identifier: task.identifier }}
          hash={`comment-${data.sentHandoffId}`}
          onClick={(click) => onOpen(task.identifier, click)}
          className="justify-self-start text-[13px] underline"
        >
          View your hand-off
        </Link>
      </DialogClose>
    );
  return (
    <div
      aria-live="polite"
      aria-relevant="additions"
      className={task.isBlocked ? "contents" : "contents max-md:hidden"}
    >
      {note && note.at === task.holderSince && (
        <section
          key={task.id}
          aria-label="Handed to you"
          className="grid min-w-0 gap-1 rounded-lg border border-line px-3 py-2.5 text-[13px] wrap-anywhere"
        >
          <p className="font-medium">
            Handed to you by {names(note.actorId, serverName)} ·{" "}
            <ShortWhen at={note.at} />
          </p>
          <LinksAsText value>
            <Markdown source={note.body} />
          </LinksAsText>
          <BlockingTasks task={detail ?? task} />
        </section>
      )}
    </div>
  );
}

function LatestComment({ identifier }: { identifier: string }) {
  const { data: read, error: unread } = useQuery(peekQuery(identifier));
  const recent = read?.comments?.findLast(isLive);
  const buried = !recent && read?.hasOlderComments === true;
  const older = useQuery({ ...olderCommentQuery(identifier), enabled: buried });
  const comment = buried ? older.data : recent;
  const error = unread ?? (buried ? older.error : null);
  if (error && (!comment || isProblem(error, "not-found")))
    return (
      <p className="text-[13px] text-ink-muted">
        The latest comment could not load.
      </p>
    );
  if (!comment) return null;
  return (
    <section
      aria-label="Latest comment"
      className="border-line border-t pt-3 text-[13px]"
    >
      <p className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <span className="wrap-anywhere font-medium">
          <ActorName id={comment.authorId} />
        </span>
        <ShortWhen at={comment.createdAt} />
      </p>
      <div className="line-clamp-5 max-h-36 [&_:is(pre,table)]:overflow-hidden">
        <LinksAsText value>
          <Markdown source={comment.body} />
        </LinksAsText>
      </div>
    </section>
  );
}

export function TaskPeek({
  peek: { row, left, opener, move, close },
  follow,
  onOpen,
}: {
  peek: Peek;
  follow: (task: TaskRowData["task"]) => void;
  onOpen: ReturnType<typeof useReturnFocus>;
}) {
  const actorText = useActorText();
  const saved = useConnectivity() !== "online";
  const detail = peekQuery(row?.task.identifier ?? "");
  const { data } = useQuery({
    ...detail,
    queryKey: [
      ...detail.queryKey,
      "departure",
      String(row?.task.version ?? ""),
    ],
    enabled: !!row && left,
  });
  const [copied, setCopied] = useState({ taskId: "", text: "" });
  if (!row) return null;
  const task = left && data ? data : row.task;
  const sameActor =
    task.assigneeId !== null && task.assigneeId === task.holderId;
  const status = row.statusChoices.find((s) => s.id === task.statusId);
  let reason = task.archivedAt ? "Archived" : "Left this list";
  if (task.holderId && task.holderId !== row.task.holderId) {
    const name = actorText(task.holderId);
    if (task.delegateId) reason = `Delegated to ${name}`;
    else if (task.assigneeId === row.task.assigneeId)
      reason = `Handed back to ${name}`;
    else reason = `Assigned to ${name}`;
  }
  if (task.completedAt) reason = "Completed";
  if (task.canceledAt) reason = "Canceled";
  const characters = Array.from(task.description.trim());
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent
        title={`Peek at ${task.identifier}`}
        {...(saved && { description: "Saved copy" })}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const content = event.currentTarget as HTMLElement;
          const heading = content.querySelector("h2");
          heading?.setAttribute("tabindex", "-1");
          heading?.focus();
        }}
        onKeyDownCapture={(event) => {
          const key = shellKeyOf(
            event.nativeEvent,
            singleKeyShortcutsOn,
            event.currentTarget,
          );
          const copy = taskCopyCommands([task], (text) =>
            setCopied({ taskId: task.id, text }),
          ).find(({ id }) => id === key);
          if (copy) {
            event.preventDefault();
            void copy.run();
            return;
          }
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.shiftKey) return;
          const step = rowSteps[event.key];
          if (step && (event.key.length > 1 || singleKeyShortcutsOn())) {
            event.preventDefault();
            if (!move(step)) return;
            event.currentTarget.scrollTop = 0;
            event.currentTarget.querySelector("h2")?.focus();
          }
          if (!(event.target instanceof HTMLHeadingElement)) return;
          if (event.key !== " " || event.repeat) return;
          event.preventDefault();
          close();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (left) return follow(task);
          const link = `main a[data-row][href="/tasks/${task.identifier}"]`;
          const moved = document.querySelector<HTMLElement>(link);
          const back = opener.current?.isConnected ? opener.current : moved;
          const heading = pageHeading();
          if (back) back.focus({ preventScroll: back === opener.current });
          else if (heading && document.activeElement === document.body) {
            heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
          }
        }}
      >
        <p data-peek aria-live="polite" className="wrap-anywhere font-medium">
          <bdi>{task.title}</bdi>
          {left && <span className="block text-sm">{reason}</span>}
        </p>
        <dl className="grid grid-cols-[minmax(5.5rem,max-content)_minmax(0,1fr)] gap-x-2 gap-y-1 text-[13px] wrap-anywhere [&>dt]:text-ink-muted">
          <dt>Status</dt>
          <dd className="flex items-center gap-2">
            <StatusDot status={status ?? undefined} />
            {status?.name ?? "Unknown"}
          </dd>
          <dt>{sameActor ? "Assignee and holder" : "Assignee"}</dt>
          <dd>{task.assigneeId ? actorText(task.assigneeId) : "Unassigned"}</dd>
          {!sameActor && (
            <>
              <dt>Holder</dt>
              <dd>{task.holderId ? actorText(task.holderId) : "Unassigned"}</dd>
            </>
          )}
        </dl>
        {!saved && <HandoffPreview task={task} onOpen={onOpen} />}
        <p className="whitespace-pre-wrap wrap-anywhere">
          {characters.slice(0, 1000).join("") || "No description"}
        </p>
        {characters.length > 1000 && (
          <p className="text-[13px] text-ink-muted">Description shortened</p>
        )}
        <LatestComment identifier={task.identifier} />
        <p role="status" className="text-xs text-ink-muted empty:hidden">
          {copied.taskId === task.id && copied.text}
        </p>
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Close</Button>
          <DialogClose asChild>
            <Link
              to="/tasks/$identifier"
              params={{ identifier: task.identifier }}
              onClick={(click) => onOpen(task.identifier, click)}
              className={buttonStyles("primary")}
            >
              Open task
            </Link>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
