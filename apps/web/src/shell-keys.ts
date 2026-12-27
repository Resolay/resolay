export type TaskKey =
  | "status"
  | "priority"
  | "assignee"
  | "labels"
  | "delegate"
  | "take";
export type ShellKey =
  | "commandMenu"
  | "createTask"
  | "shortcutHelp"
  | "select"
  | "peek"
  | TaskKey;

const singleKeyActions: Partial<Record<string, ShellKey>> = {
  c: "createTask",
  s: "status",
  p: "priority",
  a: "assignee",
  l: "labels",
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

const overlays = '[role="menu"], [role="dialog"], [role="alertdialog"]';
const ownsKeys = `input, textarea, select, [contenteditable="true"], [role="toolbar"], [data-link-popover], ${overlays}`;
let focusedOverlay: Element | null = null;
let overlayObserver: MutationObserver | undefined;

globalThis.addEventListener?.("focusin", ({ target }) => {
  overlayObserver?.disconnect();
  focusedOverlay = target instanceof Element ? target.closest(overlays) : null;
  if (!focusedOverlay) return;
  overlayObserver ??= new MutationObserver(() => {
    const overlay = focusedOverlay;
    if (!overlay || overlay.isConnected) return;
    overlayObserver?.disconnect();
    setTimeout(() => {
      if (focusedOverlay === overlay && !overlay.isConnected)
        focusedOverlay = null;
    });
  });
  overlayObserver.observe(document.body, { childList: true, subtree: true });
});

export function insideKeyOwner(target: EventTarget | null): boolean {
  if (focusedOverlay && target === globalThis.document?.body) return true;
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
  if (event.shiftKey) return null;
  const key = event.key.toLowerCase();
  if (event.metaKey || event.ctrlKey) {
    return key === "k" && !(event.metaKey && event.ctrlKey)
      ? "commandMenu"
      : null;
  }
  return singleKeys() ? (singleKeyActions[key] ?? null) : null;
}
