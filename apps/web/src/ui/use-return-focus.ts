import { useLocation } from "@tanstack/react-router";
import { type MouseEvent, type RefObject, useEffect } from "react";

const openedRows = new Map<string, string>();

export const linkToTask = (identifier: string) =>
  `:is([href="/tasks/${identifier}"], [href^="/tasks/${identifier}#"])`;

export function useReturnFocus(region: RefObject<HTMLElement | null>) {
  const entry = useLocation({
    select: (location) => location.state.__TSR_key ?? location.href,
  });
  useEffect(() => {
    const identifier = openedRows.get(entry);
    if (identifier === undefined) return;
    openedRows.delete(entry);
    region.current
      ?.querySelector<HTMLElement>(linkToTask(identifier))
      ?.focus({ preventScroll: true });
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
