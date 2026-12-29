export type TaskKey =
  | "status"
  | "priority"
  | "assignee"
  | "labels"
  | "due"
  | "comment"
  | "delegate"
  | "take";
export type ShellKey =
  | "commandMenu"
  | "createTask"
  | "shortcutHelp"
  | "select"
  | "peek"
  | TaskKey;

const goToDestinations = {
  i: "inbox",
  m: "myTasks",
  a: "active",
  b: "backlog",
  p: "projects",
  s: "settings",
} as const;

export type GoToDestination =
  (typeof goToDestinations)[keyof typeof goToDestinations];

export type GoToChordResult =
  | { kind: "ignored"; state: number | null }
  | { kind: "started"; state: number }
  | { kind: "completed"; state: null; destination: GoToDestination | null };

const singleKeyActions: Partial<Record<string, ShellKey>> = {
  c: "createTask",
  s: "status",
  p: "priority",
  a: "assignee",
  l: "labels",
  m: "comment",
  d: "delegate",
  i: "take",
  x: "select",
  " ": "peek",
};

export type KeyPress = Pick<
  KeyboardEvent,
  | "key"
  | "altKey"
  | "shiftKey"
  | "metaKey"
  | "ctrlKey"
  | "repeat"
  | "target"
  | "defaultPrevented"
  | "isComposing"
  | "keyCode"
>;

const ownsKeys =
  'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"], [role="toolbar"], [data-link-popover]';

export function insideKeyOwner(target: EventTarget | null): boolean {
  return (
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    target.closest(ownsKeys) !== null
  );
}

export function composing(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode">,
): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function goToChordOf(
  event: KeyPress,
  state: number | null,
  now: number,
  singleKeys: () => boolean,
  teamAvailable: boolean,
): GoToChordResult {
  const current = state !== null && now < state ? state : null;
  const ignored = (state: number | null): GoToChordResult => ({
    kind: "ignored",
    state,
  });
  if (event.repeat) return ignored(current);
  if (
    event.defaultPrevented ||
    composing(event) ||
    event.altKey ||
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    insideKeyOwner(event.target)
  )
    return ignored(null);
  if (current !== null) {
    if (!singleKeys()) return ignored(null);
    const key = event.key.toLowerCase();
    const destination = Object.hasOwn(goToDestinations, key)
      ? goToDestinations[key as keyof typeof goToDestinations]
      : null;
    return {
      kind: "completed",
      state: null,
      destination:
        (destination === "active" || destination === "backlog") &&
        !teamAvailable
          ? null
          : destination,
    };
  }
  return event.key.toLowerCase() === "g" && singleKeys()
    ? { kind: "started", state: now + 1000 }
    : ignored(null);
}

const singleKeysOff = "resolay.single-key-shortcuts.off";

export function singleKeyShortcutsOn(): boolean {
  try {
    return localStorage.getItem(singleKeysOff) === null;
  } catch {
    return true;
  }
}

export function setSingleKeyShortcuts(on: boolean): void {
  if (on) localStorage.removeItem(singleKeysOff);
  else localStorage.setItem(singleKeysOff, "true");
}

export function shellKeyOf(
  event: KeyPress,
  singleKeys: () => boolean,
): ShellKey | null {
  if (
    event.defaultPrevented ||
    event.repeat ||
    composing(event) ||
    event.altKey ||
    insideKeyOwner(event.target)
  ) {
    return null;
  }
  if (event.key === "?" && !event.metaKey && !event.ctrlKey) {
    return singleKeys() ? "shortcutHelp" : null;
  }
  const key = event.key.toLowerCase();
  if (event.shiftKey)
    return key === "d" && !event.metaKey && !event.ctrlKey && singleKeys()
      ? "due"
      : null;
  if (event.metaKey || event.ctrlKey) {
    return key === "k" && !(event.metaKey && event.ctrlKey)
      ? "commandMenu"
      : null;
  }
  return singleKeys() ? (singleKeyActions[key] ?? null) : null;
}
