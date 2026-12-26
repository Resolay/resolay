import { useLocation } from "@tanstack/react-router";
import { type MouseEvent, type RefObject, useEffect } from "react";

const openedRows = new Map<string, string>();

export function useReturnFocus(region?: RefObject<HTMLElement | null>) {
  const entry = useLocation({
    select: (location) => location.state.__TSR_key ?? location.href,
  });
  useEffect(() => {
    const identifier = openedRows.get(entry);
    const link = (region?.current ?? document).querySelector<HTMLElement>(
      `a[href$="/${identifier}"]`,
    );
    if (!link) return;
    openedRows.delete(entry);
    link.focus({ preventScroll: true });
  }, [entry, region]);
  return (identifier: string, click: MouseEvent) => {
    const opensHere =
      click.button === 0 &&
      !click.metaKey &&
      !click.ctrlKey &&
      !click.shiftKey &&
      !click.altKey;
    if (opensHere) openedRows.set(entry, identifier);
  };
}
