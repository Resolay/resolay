import { useEffect, useEffectEvent } from "react";
import {
  type ShellKey,
  shellKeyOf,
  singleKeyShortcutsOn,
  type TaskKey,
} from "../shell-keys.ts";

export function useTaskKeys(onKey: (key: TaskKey, event: Event) => void) {
  useShellKeys((key, event) => {
    if (
      key === "commandMenu" ||
      key === "createTask" ||
      key === "shortcutHelp" ||
      key === "select" ||
      key === "peek" ||
      key === "display" ||
      key === "layout"
    )
      return;
    onKey(key, event);
  });
}

export function useShellKeys(onKey: (key: ShellKey, event: Event) => void) {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const key = shellKeyOf(event, singleKeyShortcutsOn);
    if (key) onKey(key, event);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);
}
