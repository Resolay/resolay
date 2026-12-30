import {
  useElementScrollRestoration,
  useLocation,
} from "@tanstack/react-router";
import type { MouseEvent, RefObject } from "react";
import { useEffect, useLayoutEffect, useMemo } from "react";

const openedRows = new Map<
  string,
  { row?: string; scroll?: ScrollToOptions; returning?: AbortController }
>();
const keyboardRows = new Map<string, [string, number | undefined]>();
export const entryOf = (l: { state: { __TSR_key?: string }; href: string }) =>
  l.state.__TSR_key ?? l.href;
export const saveRow = (entry: string, row: string, index?: number) =>
  keyboardRows.set(entry, [row, index]);

export const useSavedRow = () =>
  openedRows.get(useLocation({ select: entryOf }))?.row;
export const useHasSavedFocus = () =>
  openedRows.has(useLocation({ select: entryOf }));
export const linkTo = (opened: string) =>
  `:is([href$="/${opened}"], [href*="/${opened}#"])`;

export function useDeferredReturnFocus() {
  const entry = useLocation({ select: entryOf });
  const saved = useMemo(() => openedRows.get(entry), [entry]);
  useLayoutEffect(() => {
    if (!saved) return void openedRows.set(entry, {});
    const input = new AbortController();
    saved.returning = input;
    const cancel = () => input.abort();
    const options = { capture: true, signal: input.signal };
    for (const type of ["wheel", "pointerdown", "keydown"])
      window.addEventListener(type, cancel, options);
    return cancel;
  }, [entry, saved]);
}

export function useReturnFocus(
  region?: RefObject<HTMLElement | null>,
  rememberScroll = false,
) {
  const entry = useLocation({ select: entryOf });
  const viewport = useElementScrollRestoration({ getElement: () => window });
  const board = useElementScrollRestoration({ id: "task-board" });
  useEffect(() => {
    const [row, index] = keyboardRows.get(entry) ?? [];
    const saved = openedRows.get(entry);
    const opened = row ?? saved?.row;
    const returning = saved?.returning;
    if (opened === undefined && !returning) return undefined;
    const root = region?.current ?? document;
    const rows =
      index === undefined
        ? []
        : root.querySelectorAll<HTMLElement>("a[data-row]");
    const heading = row ? document.querySelector<HTMLElement>("main h1") : null;
    const link =
      (opened &&
        root.querySelector<HTMLElement>(
          `a${row ? "[data-row]" : ""}${linkTo(opened)}`,
        )) ||
      rows[Math.min(index ?? 0, rows.length - 1)] ||
      heading;
    if (!link && !returning) return undefined;
    if (link && link === heading) link.tabIndex = -1;
    keyboardRows.delete(entry);
    if (returning && !returning.signal.aborted) {
      const frame = requestAnimationFrame(() => {
        if (returning.signal.aborted) return;
        returning.abort();
        if (viewport) window.scrollTo(viewport.scrollX, viewport.scrollY);
        if (board && region?.current) region.current.scrollLeft = board.scrollX;
        link?.focus({ preventScroll: true });
        const rect = link?.getBoundingClientRect();
        const bounds = region?.current?.getBoundingClientRect();
        if (rect && bounds) {
          const beyondX =
            rect.right <= bounds.left || rect.left >= bounds.right;
          const beyondY = rect.bottom <= 0 || rect.top >= innerHeight;
          if (beyondX || beyondY)
            link?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      });
      return () => cancelAnimationFrame(frame);
    }
    if (returning) return undefined;
    openedRows.delete(entry);
    link?.focus({ preventScroll: true });
    const scroll = saved?.scroll;
    if (!scroll) return undefined;
    const frame = requestAnimationFrame(() => window.scrollTo(scroll));
    return () => cancelAnimationFrame(frame);
  }, [entry, region, viewport, board]);
  return (opened: string, click: MouseEvent) => {
    const opensHere =
      click.button === 0 &&
      !click.metaKey &&
      !click.ctrlKey &&
      !click.shiftKey &&
      !click.altKey;
    if (opensHere)
      openedRows.set(entry, {
        row: opened,
        ...(rememberScroll && { scroll: { left: scrollX, top: scrollY } }),
      });
  };
}
