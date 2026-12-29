import { useIsMutating } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  composing,
  insideKeyOwner,
  singleKeyShortcutsOn,
} from "../shell-keys.ts";
import type { TaskGroup } from "../task-list.ts";

export const rowSteps: Partial<Record<string, 1 | -1>> = {
  j: 1,
  ArrowDown: 1,
  k: -1,
  ArrowUp: -1,
};

export const edgeScroll = (before: number, after: number, margin = 72) =>
  before < margin ? -12 : after < margin ? 12 : 0;

export type RowScope = "list" | "column";

export function rowsAround(region: HTMLElement | null): HTMLElement[] {
  return [
    ...(region?.querySelectorAll<HTMLElement>("[data-row]") ?? []),
  ].filter((row) => (row.closest("li") ?? row).getClientRects().length > 0);
}

export function rowLinkAt<Row extends HTMLElement>(target: EventTarget | null) {
  const item = target instanceof Element ? target.closest("li") : null;
  return item?.querySelector<Row>("[data-row]") ?? null;
}

function cardBeside(from: HTMLElement, key: string): HTMLElement {
  const column = from.closest("[data-row-column]");
  const columns = Array.from(column?.parentElement?.children ?? []);
  if (key === "ArrowLeft") columns.reverse();
  const cards = columns
    .slice(columns.indexOf(column as Element) + 1)
    .map((each) => [...each.querySelectorAll<HTMLElement>("[data-row]")])
    .find((each) => each.length > 0) ?? [from];
  const { top } = from.getBoundingClientRect();
  const away = (card: Element) =>
    Math.abs(card.getBoundingClientRect().top - top);
  return cards.reduce((near, card) => (away(card) < away(near) ? card : near));
}

type Group = Omit<TaskGroup<{ task: { id: string } }>, "heading">;
type Hold<G> = {
  key: string;
  groups: G[];
  picture?: G[];
  pointer?: boolean;
  locked?: boolean;
};
const pointerHoldMs = 15_000;
const focusHoldMs = 3_000;

export function useRowOrder<G extends Group>(
  groups: G[],
  display?: object,
  keepPicture = false,
) {
  const key = JSON.stringify([location.href, display]);
  const saving = useIsMutating();
  const held = useRef<Hold<G>>(null);
  const [, redraw] = useState(0);
  if ((saving && !held.current?.locked) || held.current?.key !== key)
    held.current = null;
  const timer = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function release() {
    if (held.current?.locked) return;
    if (held.current) redraw((n) => n + 1);
    held.current = null;
  }
  function freeze() {
    clearTimeout(timer.current);
    const snapshot = { key, groups, picture: shown, locked: true };
    held.current = snapshot;
    return () => {
      if (held.current !== snapshot) return;
      snapshot.locked = false;
      release();
    };
  }
  function hold(e: React.SyntheticEvent) {
    if (held.current?.locked) return;
    const pointer = "pointerType" in e;
    if (!pointer && held.current?.pointer) return;
    clearTimeout(timer.current);
    const departed =
      e.target instanceof Element && e.target.closest("[data-departed]");
    if (saving || !(rowLinkAt(e.target) || departed)) return release();
    held.current ??= { key, groups };
    held.current.pointer = pointer;
    if (keepPicture && pointer) held.current.picture ??= shown;
    const ms = pointer ? pointerHoldMs : focusHoldMs;
    if (!(pointer && e.pointerType === "touch"))
      timer.current = window.setTimeout(release, ms);
  }
  const events: React.HTMLAttributes<HTMLElement> = {
    onPointerDown: hold,
    onPointerMove: hold,
    onPointerUp: (e) => e.pointerType === "touch" && release(),
    onPointerCancel: release,
    onPointerLeave: release,
    onFocus: (e) => e.target.matches(":focus-visible") && hold(e),
    onBlur: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) release();
    },
  };
  const snapshot = held.current;
  const [active, departed] = snapshot
    ? rowsInPicture(snapshot.picture ?? snapshot.groups, groups)
    : [groups];
  const picture = snapshot?.picture;
  const shown = picture ?? active;
  return [events, shown, release, active, picture && departed, freeze] as const;
}

export function rowsInPicture<G extends Group>(picture: G[], groups: G[]) {
  const rows = groups.flatMap((g) => g.rows);
  const latest = new Map(rows.map((r) => [r.task.id, r]));
  const ordered = picture.map((g) => {
    const current = groups.find((each) => each.key === g.key);
    const rows = g.rows.flatMap((r) => latest.get(r.task.id) ?? []);
    return { ...g, ...current, rows };
  });
  return [ordered, (id: string) => !latest.has(id)] as const;
}

export function useRowNavigation<List extends HTMLElement>(
  scope: RowScope = "list",
  onExtend?: (to: HTMLElement, from: HTMLElement, all: HTMLElement[]) => void,
) {
  const listRef = useRef<List>(null);
  const extend = useEffectEvent(onExtend ?? (() => {}));
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const sideways =
        scope === "column" && /^Arrow(Left|Right)$/.test(event.key);
      const step = sideways ? 1 : rowSteps[event.key];
      const arrow = event.key.startsWith("Arrow");
      if (
        step === undefined ||
        event.defaultPrevented ||
        composing(event) ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        insideKeyOwner(event.target) ||
        listRef.current?.querySelector("[data-dragging]") ||
        (!arrow && !singleKeyShortcutsOn())
      ) {
        return;
      }
      const active =
        document.activeElement instanceof HTMLElement &&
        listRef.current?.contains(document.activeElement)
          ? document.activeElement
          : null;
      const focused = active?.matches("[role=checkbox], [data-mention]")
        ? rowLinkAt<HTMLElement>(active)
        : active;
      const column =
        scope === "column" &&
        (!event.shiftKey || sideways) &&
        focused?.closest<HTMLElement>("[data-row-column]");
      const rows = rowsAround(column || listRef.current);
      const current = focused === null ? -1 : rows.indexOf(focused);
      if (current === -1 && arrow) return;
      const next =
        current === -1
          ? 0
          : Math.min(Math.max(current + step, 0), rows.length - 1);
      const row =
        sideways && focused ? cardBeside(focused, event.key) : rows[next];
      if (!row) return;
      event.preventDefault();
      row.focus();
      if (event.shiftKey && focused && !sideways) extend(row, focused, rows);
      if (sideways)
        row
          .closest("li")
          ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [scope]);
  return listRef;
}
