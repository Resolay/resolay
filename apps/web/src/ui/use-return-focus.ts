import { useLocation } from "@tanstack/react-router";
import { type MouseEvent, type RefObject, useEffect } from "react";

const openedRows = new Map<string, string>();
const entryOf = (l: { state: { __TSR_key?: string }; href: string }) =>
  l.state.__TSR_key ?? l.href;

export const useSavedRow = () =>
  openedRows.get(useLocation({ select: entryOf }));
export const useHasSavedFocus = () =>
  openedRows.has(useLocation({ select: entryOf }));
export const linkTo = (opened: string) =>
  `:is([href$="/${opened}"], [href*="/${opened}#"])`;

export function useReturnFocus(region?: RefObject<HTMLElement | null>) {
  const entry = useLocation({ select: entryOf });
  useEffect(() => {
    const opened = openedRows.get(entry);
    if (opened === undefined) return;
    const link = (region?.current ?? document).querySelector<HTMLElement>(
      `a${linkTo(opened)}`,
    );
    if (!link) return;
    openedRows.delete(entry);
    link.focus({ preventScroll: true });
  }, [entry, region]);
  return (opened: string, click: MouseEvent) => {
    const opensHere =
      click.button === 0 &&
      !click.metaKey &&
      !click.ctrlKey &&
      !click.shiftKey &&
      !click.altKey;
    if (opensHere) openedRows.set(entry, opened);
  };
}
