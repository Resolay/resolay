import {
  type ListedTask,
  type UpdateTask,
  updateTaskRoute,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { api } from "../api.ts";
import type { Display } from "../display-options.ts";
import { useActorNames } from "../names.ts";
import type {
  GroupHeading,
  HoldingRole,
  TaskGroup,
  TaskRowData,
} from "../task-list.ts";
import { FormAlert } from "./form-alert.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { PriorityIcon, priorities, priorityOf } from "./priority.tsx";
import { rows as rowsStyle } from "./section.tsx";
import { StatusDot } from "./status-dot.tsx";
import { useOnline } from "./use-online.ts";
import { useRowNavigation } from "./use-row-navigation.ts";

export type TaskPresentation = {
  fields: Pick<Display, "fieldPriority" | "fieldAssignee">;
  statusInHeading: boolean;
  holder: "name" | "role";
};

type TaskWrite = {
  available: boolean;
  change: (task: ListedTask, body: UpdateTask) => void;
  problem: string | null;
};

function focusAfterTheListMoves(
  region: RefObject<HTMLElement | null>,
  task: ListedTask,
) {
  requestAnimationFrame(() => {
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body && focused.isConnected) {
      return;
    }
    const links = region.current?.querySelectorAll<HTMLElement>("a[href]");
    const moved = [...(links ?? [])].find(
      (link) => link.getAttribute("href") === `/tasks/${task.identifier}`,
    );
    (moved ?? links?.[0])?.focus();
  });
}

function useTaskWrite(region: RefObject<HTMLElement | null>): TaskWrite {
  const available = useOnline();
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const write = useMutation({
    mutationFn: ({ task, body }: { task: ListedTask; body: UpdateTask }) =>
      api.request(updateTaskRoute, {
        params: { ref: task.identifier },
        headers: { "if-match": `"${task.version}"` },
        body,
      }),
    onSuccess: () => setProblem(null),
    onError: (error, { task }) =>
      setProblem(
        isProblem(error, "precondition-failed")
          ? `${task.identifier} changed since the list loaded, so your change was not saved. The list now shows the latest.`
          : error.message,
      ),
    onSettled: async (_, __, { task }) => {
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
      focusAfterTheListMoves(region, task);
    },
  });
  return {
    available,
    change: (task, body) => write.mutate({ task, body }),
    problem,
  };
}

const openedRows = new Map<string, string>();

function useReturnFocus(region: RefObject<HTMLElement | null>) {
  const entry = useLocation({
    select: (location) => location.state.__TSR_key ?? location.href,
  });
  useEffect(() => {
    const identifier = openedRows.get(entry);
    if (identifier === undefined) return;
    openedRows.delete(entry);
    region.current
      ?.querySelector<HTMLElement>(`a[href="/tasks/${identifier}"]`)
      ?.focus({ preventScroll: true });
  }, [entry, region]);
  return (identifier: string) => openedRows.set(entry, identifier);
}

const roleLabels: Record<HoldingRole, string> = {
  assignee: "Assignee",
  delegate: "Delegate",
};

const pickerTrigger =
  "relative z-10 grid size-6 shrink-0 place-items-center rounded hover:bg-hover disabled:opacity-50";

function StatusPicker({ row, write }: { row: TaskRowData; write: TaskWrite }) {
  const { task, status, statusChoices } = row;
  return (
    <Menu>
      <MenuTrigger
        disabled={!write.available}
        aria-label={`Status: ${status?.name ?? "Unknown"}`}
        className={pickerTrigger}
      >
        <StatusDot status={status ?? undefined} />
      </MenuTrigger>
      <MenuContent align="start">
        {statusChoices.map((choice) => (
          <MenuItem
            key={choice.id}
            onSelect={() => {
              if (choice.id !== task.statusId) {
                write.change(task, { statusId: choice.id });
              }
            }}
          >
            <StatusDot status={choice} />
            {choice.name}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function PriorityPicker({
  task,
  write,
}: {
  task: ListedTask;
  write: TaskWrite;
}) {
  return (
    <Menu>
      <MenuTrigger
        disabled={!write.available}
        aria-label={`Priority: ${priorityOf(task.priority).label}`}
        className={pickerTrigger}
      >
        <PriorityIcon priority={task.priority} decorative />
      </MenuTrigger>
      <MenuContent align="start">
        {priorities.map((choice) => (
          <MenuItem
            key={choice.value}
            onSelect={() => {
              if (choice.value !== task.priority) {
                write.change(task, { priority: choice.value });
              }
            }}
          >
            <PriorityIcon priority={choice.value} decorative />
            {choice.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

export function TaskPropertySummary({
  id,
  row,
  presentation: { fields, statusInHeading, holder },
  write,
}: {
  id: string;
  row: TaskRowData;
  presentation: TaskPresentation;
  write: TaskWrite;
}) {
  const actorName = useActorNames();
  const { task, status, role } = row;
  return (
    <span id={id} className="contents">
      <StatusPicker row={row} write={write} />
      {statusInHeading || status === null ? null : (
        <span className="shrink-0 text-xs text-ink-muted max-sm:sr-only">
          {status.name}
        </span>
      )}
      {fields.fieldPriority ? (
        <PriorityPicker task={task} write={write} />
      ) : null}
      {task.isBlocked ? (
        <span className="shrink-0 text-xs text-danger">Blocked</span>
      ) : null}
      {!fields.fieldAssignee ? null : holder === "name" ? (
        <span className="w-20 shrink-0 truncate text-right text-xs text-ink-muted sm:w-32">
          {task.holderId === null ? "Unassigned" : actorName(task.holderId)}
        </span>
      ) : role === null ? null : (
        <span className="w-18 shrink-0 rounded-full border border-line px-2 py-0.5 text-center text-xs text-ink-muted">
          {roleLabels[role]}
        </span>
      )}
    </span>
  );
}

const stretchedLink =
  "outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:outline-2 focus-visible:after:outline-focus focus-visible:after:-outline-offset-2";

function TaskRow({
  row,
  presentation,
  write,
  onOpen,
}: {
  row: TaskRowData;
  presentation: TaskPresentation;
  write: TaskWrite;
  onOpen: (identifier: string) => void;
}) {
  const { task } = row;
  const summary = useId();
  return (
    <li className="relative flex h-10 items-center gap-2 border-line border-b px-3 text-[13px] last:border-b-0 hover:bg-hover has-[a:focus-visible]:bg-hover">
      <Link
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        data-row
        aria-describedby={summary}
        onClick={() => onOpen(task.identifier)}
        className={`flex min-w-0 flex-1 items-center gap-3 ${stretchedLink}`}
      >
        <span className="shrink-0 font-mono text-xs text-ink-muted sm:w-20">
          {task.identifier}
        </span>
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
      </Link>
      <TaskPropertySummary
        id={summary}
        row={row}
        presentation={presentation}
        write={write}
      />
    </li>
  );
}

function TaskCard({
  row,
  presentation,
  write,
  onOpen,
}: {
  row: TaskRowData;
  presentation: TaskPresentation;
  write: TaskWrite;
  onOpen: (identifier: string) => void;
}) {
  const { task } = row;
  const summary = useId();
  return (
    <li className="relative grid gap-1.5 rounded-md border border-line bg-surface p-2.5 text-[13px] shadow-xs hover:border-ink-faint">
      <Link
        to="/tasks/$identifier"
        params={{ identifier: task.identifier }}
        aria-describedby={summary}
        onClick={() => onOpen(task.identifier)}
        className={`grid gap-1 ${stretchedLink}`}
      >
        <span className="font-mono text-xs text-ink-muted">
          {task.identifier}
        </span>
        <span className="line-clamp-2">{task.title}</span>
      </Link>
      <div className="flex items-center gap-1.5">
        <TaskPropertySummary
          id={summary}
          row={row}
          presentation={presentation}
          write={write}
        />
      </div>
    </li>
  );
}

function headingLabel(heading: GroupHeading): string {
  return heading.kind === "status" ? heading.status.name : heading.label;
}

function GroupTitle({
  heading,
  count,
}: {
  heading: GroupHeading;
  count: number;
}) {
  return (
    <h2 className="flex items-center gap-2 px-2 pb-1 text-[13px] font-medium text-ink-muted">
      {heading.kind === "status" ? <StatusDot status={heading.status} /> : null}
      {heading.kind === "priority" ? (
        <PriorityIcon priority={heading.priority} decorative />
      ) : null}
      <span className="text-ink">{headingLabel(heading)}</span>
      <span className="text-ink-faint">{count}</span>
    </h2>
  );
}

function WriteProblem({ write }: { write: TaskWrite }) {
  return write.problem === null ? null : <FormAlert>{write.problem}</FormAlert>;
}

type ViewProps = {
  groups: TaskGroup<TaskRowData>[];
  presentation: TaskPresentation;
};

export function TaskList({ groups, presentation }: ViewProps) {
  const listRef = useRowNavigation<HTMLDivElement>();
  const onOpen = useReturnFocus(listRef);
  const write = useTaskWrite(listRef);
  const rowsOf = (group: TaskGroup<TaskRowData>) => (
    <ul className={rowsStyle}>
      {group.rows.map((row) => (
        <TaskRow
          key={row.task.id}
          row={row}
          presentation={presentation}
          write={write}
          onOpen={onOpen}
        />
      ))}
    </ul>
  );
  return (
    <div ref={listRef} className="mt-4 grid grid-cols-1 gap-6">
      <WriteProblem write={write} />
      {groups.map((group) =>
        group.heading === null ? (
          <div key={group.key}>{rowsOf(group)}</div>
        ) : (
          <section key={group.key} aria-label={headingLabel(group.heading)}>
            <GroupTitle heading={group.heading} count={group.rows.length} />
            {rowsOf(group)}
          </section>
        ),
      )}
    </div>
  );
}

export function TaskBoard({ groups, presentation }: ViewProps) {
  const boardRef = useRef<HTMLElement>(null);
  const onOpen = useReturnFocus(boardRef);
  const write = useTaskWrite(boardRef);
  return (
    <div className="mt-4 grid grid-cols-1 gap-3">
      <WriteProblem write={write} />
      <section
        ref={boardRef}
        aria-label="Board"
        data-scroll-restoration-id="task-board"
        className="flex items-start gap-3 overflow-x-auto pb-4"
      >
        {groups.map((group) => {
          const label =
            group.heading === null ? "" : headingLabel(group.heading);
          return (
            <section
              key={group.key}
              aria-label={label}
              className="flex w-72 shrink-0 flex-col gap-2 rounded-lg bg-hover/60 p-2"
            >
              {group.heading === null ? null : (
                <GroupTitle heading={group.heading} count={group.rows.length} />
              )}
              <ul className="grid gap-2">
                {group.rows.map((row) => (
                  <TaskCard
                    key={row.task.id}
                    row={row}
                    presentation={presentation}
                    write={write}
                    onOpen={onOpen}
                  />
                ))}
              </ul>
            </section>
          );
        })}
      </section>
    </div>
  );
}
