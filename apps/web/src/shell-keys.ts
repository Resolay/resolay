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

export type GoToDestination =
  | "inbox"
  | "myTasks"
  | "active"
  | "backlog"
  | "projects"
  | "settings";

const goToDestinations = new Map<string, GoToDestination>([
  ["i", "inbox"],
  ["m", "myTasks"],
  ["p", "projects"],
  ["s", "settings"],
]);
const teamDestinations = new Map<string, GoToDestination>([
  ["a", "active"],
  ["b", "backlog"],
]);

export type GoToChordResult =
  | { kind: "ignored"; state: number | null }
  | { kind: "started"; state: number }
  | { kind: "completed"; state: null; destination: GoToDestination | null };

type Shortcuts = Partial<Record<string, ShellKey>>;

const singleKeyActions: Shortcuts = {
  "?": "shortcutHelp",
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

const shiftActions: Shortcuts = {
  "?": "shortcutHelp",
  d: "due",
  p: "project",
  v: "display",
};

const commandActions: Shortcuts = {
  k: "commandMenu",
  b: "layout",
  ".": "copyIdentifier",
};

const shiftCommandActions: Shortcuts = {
  m: "move",
  ",": "copyLink",
  "<": "copyLink",
  ".": "copyBranch",
  ">": "copyBranch",
};

const shiftCommandCodes: Shortcuts = {
  Comma: "copyLink",
  Period: "copyBranch",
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

function unavailable(event: KeyPress, scope?: Element): boolean {
  return (
    event.defaultPrevented ||
    composing(event) ||
    event.altKey ||
    insideKeyOwner(event.target, scope)
  );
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
  if (unavailable(event) || event.shiftKey || event.metaKey || event.ctrlKey)
    return ignored(null);
  if (current !== null) {
    if (!singleKeys()) return ignored(null);
    const key = event.key.toLowerCase();
    const destination =
      goToDestinations.get(key) ??
      (teamAvailable ? teamDestinations.get(key) : null) ??
      null;
    return { kind: "completed", state: null, destination };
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
    event.repeat ||
    (event.metaKey && event.ctrlKey) ||
    unavailable(event, scope)
  )
    return null;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) {
    if (!event.shiftKey) return commandActions[key] ?? null;
    const code = /\p{L}/u.test(key) ? "" : (event.code ?? "");
    return shiftCommandActions[key] ?? shiftCommandCodes[code] ?? null;
  }
  const actions = event.shiftKey ? shiftActions : singleKeyActions;
  return singleKeys() ? (actions[key] ?? null) : null;
}
