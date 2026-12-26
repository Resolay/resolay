import { useSyncExternalStore } from "react";

const query = window.matchMedia("(width < 64rem)");

function onChange(notify: () => void) {
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

export function useNarrow(): boolean {
  return useSyncExternalStore(onChange, () => query.matches);
}
