import { useLocation } from "@tanstack/react-router";
import { type MouseEvent, type RefObject, useEffect } from "react";

const openedRows = new Map<
  string,
  { row: string; scroll?: { left: number; top: number } }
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

export function useReturnFocus(
  region?: RefObject<HTMLElement | null>,
  rememberScroll = false,
) {
  const entry = useLocation({ select: entryOf });
  useEffect(() => {
    const [row, index] = keyboardRows.get(entry) ?? [];
    const saved = openedRows.get(entry);
    const opened = row ?? saved?.row;
    if (opened === undefined) return undefined;
    const root = region?.current ?? document;
    const rows =
      index === undefined
        ? []
        : root.querySelectorAll<HTMLElement>("a[data-row]");
    const heading = row ? document.querySelector<HTMLElement>("main h1") : null;
    const link =
      root.querySelector<HTMLElement>(
        `a${row ? "[data-row]" : ""}${linkTo(opened)}`,
      ) ??
      rows[Math.min(index ?? 0, rows.length - 1)] ??
      heading;
    if (!link) return undefined;
    if (link === heading) link.tabIndex = -1;
    keyboardRows.delete(entry);
    openedRows.delete(entry);
    link.focus({ preventScroll: true });
    const scroll = saved?.scroll;
    if (!scroll) return undefined;
    const frame = requestAnimationFrame(() => window.scrollTo(scroll));
    return () => cancelAnimationFrame(frame);
  }, [entry, region]);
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
