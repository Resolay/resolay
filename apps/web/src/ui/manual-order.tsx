import {
  type ListedTask,
  type ProjectKey,
  type ReorderTask,
  reorderTaskRoute,
} from "@resolay/schema";
import { ProblemError } from "@resolay/sdk";
import { type QueryFilters, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { api } from "../api.ts";
import { problemMessage } from "../problem-message.ts";
import { UndoNotice } from "../screens/inbox.tsx";
import { currentSession } from "../session-tabs.ts";
import {
  focusPageHeading,
  useCommandHost,
  whenNothingHasFocus,
} from "../shell/command-host.tsx";
import { inTurn } from "../task-writes.ts";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { useOnline } from "./use-online.ts";
import { rowSteps, rowsAround } from "./use-row-navigation.ts";

function place(rows: ListedTask[], move: ReorderTask) {
  const task = rows.find((row) => row.id === move.taskId);
  if (!task) return rows;
  const rest = rows.filter((row) => row !== task);
  const before = "before" in move;
  const anchor = before ? move.before : move.after;
  const at =
    anchor === null ? rest.length : rest.findIndex((row) => row.id === anchor);
  if (at < 0) return rows;
  rest.splice(at + Number(!before), 0, task);
  return rest;
}

const lists: QueryFilters = {
  predicate: ({ queryKey: key }) =>
    key[0] === "tasks" && (key[1] === "project" ? key[3] : key[4]) === "manual",
};

export function useManualOrder(team: ProjectKey, rows: ListedTask[]) {
  const client = useQueryClient();
  const notice = useContext(UndoNotice);
  const { reportRefusal } = useCommandHost();
  const [pending, setPending] = useState<ReorderTask[]>([]);
  async function send(move: ReorderTask) {
    const session = currentSession();
    setPending((steps) => [...steps, move]);
    return inTurn(`order:${team}`, async () => {
      try {
        if (session !== currentSession() || session.ended) return false;
        await client.cancelQueries(lists);
        const { changed } = await api.request(reorderTaskRoute, {
          params: { key: team },
          body: move,
          signal: AbortSignal.timeout(15_000),
        });
        if (session !== currentSession() || session.ended) return false;
        await client.cancelQueries(lists);
        client.setQueriesData<ListedTask[]>(
          lists,
          (rows) => rows && place(rows, move),
        );
        void client.invalidateQueries({ ...lists, refetchType: "none" });
        return changed;
      } catch (error) {
        if (session === currentSession() && !session.ended) {
          const refused = error instanceof ProblemError && error.status < 500;
          reportRefusal(
            refused
              ? problemMessage(error)
              : "Could not confirm the move. Checking the team order again.",
          );
          setPending((steps) => steps.filter((step) => step !== move));
          await client.invalidateQueries(lists);
        }
        return false;
      } finally {
        setPending((steps) => steps.filter((step) => step !== move));
      }
    });
  }
  return {
    rows: pending.reduce(place, rows),
    async move(
      task: ListedTask,
      inverse: ReorderTask,
      anchor: ListedTask,
      before: boolean,
    ) {
      const paths = [location.pathname];
      if (
        !(await send({
          taskId: task.id,
          ...(before ? { before: anchor.id } : { after: anchor.id }),
        }))
      )
        return;
      const step = {
        done: `${task.identifier} moved ${before ? "before" : "after"} ${anchor.identifier}`,
        paths,
        request: () => send(inverse),
      };
      notice?.steps.push(step);
      notice?.show(step);
    },
  };
}

type HandleProps = {
  task: ListedTask;
  rows: ListedTask[];
  move: ReturnType<typeof useManualOrder>["move"];
};

export function OrderHandle({ task, rows, move }: HandleProps) {
  const [open, setOpen] = useState(false);
  const online = useOnline();
  const button = useRef<HTMLButtonElement>(null);
  const pointer = useRef<{
    update: (x: number, y: number) => void;
    finish: (drop: boolean) => void;
  }>(null);
  const index = rows.indexOf(task);
  const placeAt = (at: number, before: boolean) => {
    const anchor = rows[at];
    if (!online || !anchor || at === index || at === index + (before ? 1 : -1))
      return;
    const next = rows[index + 1];
    const previous = rows[index - 1];
    const inverse =
      next || !previous ? { before: next?.id ?? null } : { after: previous.id };
    void move(task, { taskId: task.id, ...inverse }, anchor, before);
    const handle = button.current;
    whenNothingHasFocus(() =>
      handle?.isConnected ? handle.focus() : focusPageHeading(),
    );
  };
  const cancel = () => pointer.current?.finish(false);
  const cleaned = useEffectEvent(cancel);
  useEffect(() => () => cleaned(), []);
  const actions = [
    ["Move up", index - 1, true],
    ["Move down", index + 1, false],
    ["Move to top", 0, true],
    ["Move to bottom", rows.length - 1, false],
  ] as const;
  return (
    <Menu write modal={false} open={open} onOpenChange={setOpen}>
      <MenuTrigger
        ref={button}
        aria-label={`Move ${task.identifier}`}
        className="absolute left-6 z-10 grid h-11 w-8 touch-none select-none place-items-center rounded text-ink-muted hover:bg-tint focus-visible:outline-focus md:h-9 cursor-grab aria-disabled:cursor-default aria-disabled:opacity-50"
        onKeyDown={(event) => {
          if (event.key === "Escape") cancel();
          const step = rowSteps[event.key];
          if (!event.altKey || !event.key.startsWith("Arrow") || !step) return;
          event.preventDefault();
          placeAt(
            event.shiftKey ? (step < 0 ? 0 : rows.length - 1) : index + step,
            step < 0,
          );
        }}
        onPointerDown={(event) => {
          const handle = event.currentTarget;
          const row = handle.closest("li");
          const group = row?.parentElement;
          if (
            !online ||
            !event.isPrimary ||
            event.button !== 0 ||
            !row ||
            !group
          )
            return;
          event.preventDefault();
          handle.focus({ preventScroll: true });
          handle.setPointerCapture(event.pointerId);
          const { clientY: start, clientX, pointerType } = event;
          const ready = performance.now() + (pointerType === "touch" ? 250 : 0);
          let x = clientX,
            y = start,
            frame = 0;
          let gap: HTMLLIElement | null = null;
          const finish = (drop: boolean) => {
            pointer.current = null;
            cancelAnimationFrame(frame);
            delete row.dataset.dragging;
            const before = gap?.dataset.orderGap === "before";
            delete gap?.dataset.orderGap;
            if (!drop) return;
            if (!gap) setOpen(true);
            else
              placeAt(
                rowsAround(group).findIndex((link) => gap?.contains(link)),
                before,
              );
          };
          const track = () => {
            if (
              performance.now() >= ready &&
              (gap || Math.abs(y - start) >= 5)
            ) {
              delete gap?.dataset.orderGap;
              gap = document.elementFromPoint(x, y)?.closest("li") ?? null;
              if (gap?.parentElement !== group) return finish(false);
              row.dataset.dragging = "";
              const { top, height } = gap.getBoundingClientRect();
              gap.dataset.orderGap = y < top + height / 2 ? "before" : "after";
              window.scrollBy(0, y < 48 ? -12 : y > innerHeight - 48 ? 12 : 0);
            }
            frame = requestAnimationFrame(track);
          };
          pointer.current = {
            update: (nextX, nextY) => {
              x = nextX;
              y = nextY;
            },
            finish,
          };
          frame = requestAnimationFrame(track);
        }}
        onPointerMove={(event) =>
          pointer.current?.update(event.clientX, event.clientY)
        }
        onPointerUp={() => pointer.current?.finish(true)}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
      >
        <span aria-hidden>⠿</span>
      </MenuTrigger>
      <MenuContent align="start">
        {actions.map(([label, at, before]) => (
          <MenuItem
            key={label}
            disabled={!rows[at] || at === index}
            onSelect={() => placeAt(at, before)}
          >
            {label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
