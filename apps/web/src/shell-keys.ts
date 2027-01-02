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
  ...goToDestinations,
  ["a", "active"],
  ["b", "backlog"],
]);

export type GoToChordResult =
  | { kind: "ignored"; state: number | null }
  | { kind: "started"; state: number }
  | { kind: "completed"; state: null; destination: GoToDestination | null };

const shortcuts: Partial<Record<string, ShellKey>> = {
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
  "Shift+?": "shortcutHelp",
  "Shift+d": "due",
  "Shift+p": "project",
  "Shift+v": "display",
  "Mod+k": "commandMenu",
  "Mod+b": "layout",
  "Mod+.": "copyIdentifier",
  "Mod+Shift+m": "move",
  "Mod+Shift+,": "copyLink",
  "Mod+Shift+<": "copyLink",
  "Mod+Shift+.": "copyBranch",
  "Mod+Shift+>": "copyBranch",
  "Mod+Shift+Comma": "copyLink",
  "Mod+Shift+Period": "copyBranch",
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
  const key = event.key.toLowerCase();
  if (current === null)
    return key === "g" && singleKeys()
      ? { kind: "started", state: now + 1000 }
      : ignored(null);
  if (!singleKeys()) return ignored(null);
  const destinations = teamAvailable ? teamDestinations : goToDestinations;
  const destination = destinations.get(key) ?? null;
  return { kind: "completed", state: null, destination };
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
  const command = event.metaKey || event.ctrlKey;
  if (!command && !singleKeys()) return null;
  const modifiers = (command ? "Mod+" : "") + (event.shiftKey ? "Shift+" : "");
  const key = event.key.toLowerCase();
  const code = /\p{L}/u.test(key) ? "" : (event.code ?? "");
  return shortcuts[modifiers + key] ?? shortcuts[modifiers + code] ?? null;
}
