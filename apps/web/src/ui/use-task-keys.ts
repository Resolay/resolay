import { useEffect, useEffectEvent } from "react";
import {
  shellKeyOf,
  singleKeyShortcutsOn,
  type TaskKey,
} from "../shell-keys.ts";

export function useTaskKeys(onKey: (key: TaskKey, event: Event) => void) {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const key = shellKeyOf(event, singleKeyShortcutsOn);
    if (key === null || key === "commandMenu") return;
    if (
      key === "createTask" ||
      key === "shortcutHelp" ||
      key === "select" ||
      key === "peek"
    )
      return;
    onKey(key, event);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);
}
