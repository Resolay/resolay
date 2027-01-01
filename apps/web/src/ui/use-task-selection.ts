import type { ListedTask } from "@resolay/schema";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useCommandHost } from "../shell/command-host.tsx";
import {
  composing,
  insideKeyOwner,
  shellKeyOf,
  singleKeyShortcutsOn,
} from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import type { TaskChange, TaskWrite } from "./task-views.tsx";
import { rowLinkAt, rowsAround } from "./use-row-navigation.ts";

export function rowAt(target: EventTarget | null, rows: TaskRowData[]) {
  const path = rowLinkAt<HTMLAnchorElement>(target)?.pathname;
  return rows.find(({ task }) => path === `/tasks/${task.identifier}`);
}

const idsOf = (rows: TaskRowData[]) =>
  new Set<string>(rows.map(({ task }) => task.id));

type Range = { anchor: string; focus: string; base: ReadonlySet<string> };

export const useSelectedIds = () => useState<ReadonlySet<string> | null>(null);

export function useTaskSelection(
  groups: TaskGroup<TaskRowData>[],
  followFocus: (task: ListedTask) => void,
  held?: ReturnType<typeof useSelectedIds>,
) {
  const own = useSelectedIds();
  const [ids, setIds] = held ?? own;
  const clearButton = useRef<HTMLButtonElement>(null);
  const range = useRef<Range | null>(null);
  const every = groups.flatMap((group) => group.rows);
  const shown = every.filter(({ task }) => task.archivedAt === null);
  const selected = shown.filter(({ task }) => ids?.has(task.id));
  const rows = [...new Map(selected.map((row) => [row.task.id, row])).values()];
  useLayoutEffect(() => {
    if (!ids || rows.length === ids.size) return;
    const kept = idsOf(rows);
    setIds(new Set([...ids].filter((id) => kept.has(id))));
  });
  const toggle = (id: string) => {
    range.current = null;
    setIds((before) => new Set(before).symmetricDifference(new Set([id])));
  };
  const extend = (target: Element, from?: HTMLElement, all?: HTMLElement[]) => {
    if (!from) getSelection()?.removeAllRanges();
    const focus = rowLinkAt<HTMLElement>(target)?.dataset.row;
    if (!focus) return;
    const ordered = (all ?? rowsAround(target.closest("[data-task-rows]")))
      .map(({ dataset }) => dataset.row ?? "")
      .filter(Boolean);
    const start = from?.dataset.row;
    const last = range.current;
    const current = new Set(ids);
    const visibleAnchor =
      last && current.has(last.anchor) && ordered.includes(last.anchor);
    const continuing = visibleAnchor && (!from || last.focus === start);
    const anchor = continuing
      ? last.anchor
      : start || [...current].findLast((id) => ordered.includes(id)) || focus;
    const base = continuing ? last.base.intersection(current) : current;
    const a = ordered.indexOf(anchor);
    const b = ordered.indexOf(focus);
    const added = ordered.slice(Math.min(a, b), Math.max(a, b) + 1);
    range.current = { anchor, focus, base };
    setIds(base.union(new Set(added).intersection(idsOf(shown))));
  };
  const selectAll = () => {
    range.current = null;
    setIds(idsOf(shown));
  };
  const clear = () => {
    range.current = null;
    flushSync(() => setIds(new Set()));
    if (rows[0]) followFocus(rows[0].task);
  };
  const { reportRefusal } = useCommandHost();
  const change = async (
    write: TaskWrite,
    body: TaskChange,
    tasks = rows.map(({ task }) => task),
  ) => {
    reportRefusal(null);
    const changed = await write.change(tasks, body);
    if (changed.size === tasks.length) return null;
    const refused = new Set<string>(tasks.map(({ id }) => id)).difference(
      changed,
    );
    setIds((now) => {
      const kept = new Set(now).difference(changed);
      const same = refused.size === kept.size && refused.isSubsetOf(kept);
      return same ? refused : kept;
    });
    range.current = null;
    return refused;
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || composing(event)) return;
    if (insideKeyOwner(event.target)) return;
    const row = rowAt(event.target, shown);
    const all =
      event.key.toLowerCase() === "a" &&
      event.metaKey !== event.ctrlKey &&
      !(event.shiftKey || event.altKey);
    if (event.key === "Escape" && rows.length > 0) clear();
    else if (all && rowAt(event.target, every)) selectAll();
    else if (row && shellKeyOf(event, singleKeyShortcutsOn) === "select")
      toggle(row.task.id);
    else return;
    event.preventDefault();
  });
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  return { ids, rows, toggle, extend, selectAll, clear, clearButton, change };
}

export type TaskSelection = ReturnType<typeof useTaskSelection>;
