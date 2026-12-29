export type TaskKey =
  | "status"
  | "priority"
  | "assignee"
  | "labels"
  | "due"
  | "comment"
  | "delegate"
  | "take"
  | "project"
  | "move"
  | CopyKey;
export type CopyKey = "copyIdentifier" | "copyLink" | "copyBranch";
export type ShellKey =
  | "commandMenu"
  | "createTask"
  | "shortcutHelp"
  | "select"
  | "peek"
  | "display"
  | "layout"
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

const shiftActions: Partial<Record<string, ShellKey>> = {
  d: "due",
  p: "project",
  v: "display",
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

export function insideKeyOwner(
  target: EventTarget | null,
  scope?: Element,
): boolean {
  if (!target || !("closest" in target) || typeof target.closest !== "function")
    return false;
  const owner = target.closest(ownsKeys);
  return owner !== null && owner !== scope;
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
  event: KeyPress & Partial<Pick<KeyboardEvent, "code">>,
  singleKeys: () => boolean,
  scope?: Element,
): ShellKey | null {
  if (
    event.defaultPrevented ||
    event.repeat ||
    composing(event) ||
    event.altKey ||
    insideKeyOwner(event.target, scope)
  ) {
    return null;
  }
  if (event.key === "?" && !event.metaKey && !event.ctrlKey) {
    return singleKeys() ? "shortcutHelp" : null;
  }
  const key = event.key.toLowerCase();
  if (event.metaKey && event.ctrlKey) return null;
  if (event.metaKey || event.ctrlKey) {
    if (event.shiftKey) {
      if (key === "m") return "move";
      if (key === "," || key === "<") return "copyLink";
      if (key === "." || key === ">") return "copyBranch";
      if (!/\p{L}/u.test(key)) {
        if (event.code === "Comma") return "copyLink";
        if (event.code === "Period") return "copyBranch";
      }
    } else {
      if (key === "k") return "commandMenu";
      if (key === "b") return "layout";
      if (key === ".") return "copyIdentifier";
    }
    return null;
  }
  if (event.shiftKey) return singleKeys() ? (shiftActions[key] ?? null) : null;
  return singleKeys() ? (singleKeyActions[key] ?? null) : null;
}
