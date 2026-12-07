import { useEffect, useRef } from "react";

const steps: Partial<Record<string, 1 | -1>> = {
  j: 1,
  ArrowDown: 1,
  k: -1,
  ArrowUp: -1,
};

const ownsKeys =
  'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]';

export function insideKeyOwner(target: EventTarget | null): boolean {
  return (
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    target.closest(ownsKeys) !== null
  );
}

export function useRowNavigation<List extends HTMLElement>() {
  const listRef = useRef<List>(null);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const step = steps[event.key];
      if (
        step === undefined ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        insideKeyOwner(event.target)
      ) {
        return;
      }
      const rows = Array.from(
        listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [],
      );
      const focused = document.activeElement;
      const current =
        focused instanceof HTMLElement ? rows.indexOf(focused) : -1;
      if (current === -1 && event.key.startsWith("Arrow")) return;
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
  }, []);
  return listRef;
}
