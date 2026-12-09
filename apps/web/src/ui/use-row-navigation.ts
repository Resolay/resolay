import { useEffect, useRef } from "react";
import {
  composing,
  insideKeyOwner,
  singleKeyShortcutsOn,
} from "../shell-keys.ts";

const steps: Partial<Record<string, 1 | -1>> = {
  j: 1,
  ArrowDown: 1,
  k: -1,
  ArrowUp: -1,
};

export type RowScope = "list" | "column";

function rowsAround(
  container: HTMLElement | null,
  focused: HTMLElement | null,
  scope: RowScope,
): HTMLElement[] {
  const region =
    scope === "column"
      ? (focused?.closest<HTMLElement>("[data-row-column]") ?? container)
      : container;
  return Array.from(region?.querySelectorAll<HTMLElement>("[data-row]") ?? []);
}

export function useRowNavigation<List extends HTMLElement>(
  scope: RowScope = "list",
) {
  const listRef = useRef<List>(null);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const step = steps[event.key];
      const arrow = event.key.startsWith("Arrow");
      if (
        step === undefined ||
        event.defaultPrevented ||
        composing(event) ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        insideKeyOwner(event.target) ||
        (!arrow && !singleKeyShortcutsOn())
      ) {
        return;
      }
      const focused =
        document.activeElement instanceof HTMLElement &&
        listRef.current?.contains(document.activeElement)
          ? document.activeElement
          : null;
      const rows = rowsAround(listRef.current, focused, scope);
      const current = focused === null ? -1 : rows.indexOf(focused);
      if (current === -1 && arrow) return;
      const next =
        current === -1
          ? 0
          : Math.min(Math.max(current + step, 0), rows.length - 1);
      const row = rows[next];
      if (!row) return;
      event.preventDefault();
      row.focus();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [scope]);
  return listRef;
}
