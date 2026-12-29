import { useId, useState } from "react";
import { type ShellKey, singleKeyShortcutsOn } from "../shell-keys.ts";
import { Button } from "./button.tsx";
import { DialogClose, DialogContent } from "./dialog.tsx";

export type ShortcutEntry = {
  group: string;
  keys: string;
  action: string;
  scope: string;
  singleKey: boolean;
  shellKey?: ShellKey;
};

type Row = [string, string, string, (ShellKey | true)?];

const outside = "Outside text fields and open controls";
const focused = "Focused task in a list or board";
const taskOrSelected = "Task page, focused task or selected tasks";
const copyScope = "Task page, focused task, Peek or selected tasks";
const inboxItem = "Focused notification in Inbox";
const inboxTask = "Task opened from Inbox";

const rawGroups: readonly [string, readonly Row[]][] = [
  [
    "Go to a page",
    [
      ["G I", "Go to Inbox", "Anywhere", true],
      ["G M", "Go to My tasks", "Anywhere", true],
      ["G A", "Go to Active", "Team page or task page", true],
      ["G B", "Go to Backlog", "Team page or task page", true],
      ["G P", "Go to Projects", "Anywhere", true],
      ["G S", "Go to Settings", "Anywhere", true],
    ],
  ],
  [
    "Anywhere and New task",
    [
      ["Mod+K", "Open command menu", outside, "commandMenu"],
      [
        "Mod+K",
        "Insert or edit link",
        "Description, comment or hand-off editor",
      ],
      ["C", "Create new task", outside, "createTask"],
      ["?", "Open keyboard shortcuts", outside, "shortcutHelp"],
      ["Mod+Enter", "Create task", "New task dialog"],
      ["Mod+Shift+Enter", "Create more", "New task dialog"],
      ["Mod+Enter", "Send comment or reply", "Comment or reply editor"],
      ["Mod+Enter", "Save edited comment", "Comment editor"],
      ["Mod+Enter", "Send note", "Delegate, Take back or Hand back dialog"],
      ["Enter", "Create task or sub-task", "New task or sub-task title field"],
    ],
  ],
  [
    "Tasks and selection",
    [
      ["J", "Move to next row", "Lists, Inbox and board columns", true],
      ["K", "Move to previous row", "Lists, Inbox and board columns", true],
      ["Down / Up", "Move between rows", "Lists, Inbox and board columns"],
      ["Left / Right", "Move between columns", "Boards"],
      ["Enter", "Open focused task", "Lists, Inbox and boards"],
      ["Space", "Peek at task", focused, "peek"],
      ["Space", "Close Peek", "Peek dialog heading"],
      ["J", "Show next task", "Peek dialog", true],
      ["K", "Show previous task", "Peek dialog", true],
      ["Down / Up", "Show next or previous task", "Peek dialog"],
      ["Page Down / Page Up", "Scroll the text", "Peek dialog"],
      ["X", "Select task", focused, "select"],
      ["Shift+Up / Shift+Down", "Extend selection", "Task lists and boards"],
      ["Mod+A", "Select all shown non-archived tasks", focused],
      ["Esc", "Clear selection", "When tasks are selected"],
      ["S", "Change status", taskOrSelected, "status"],
      ["P", "Change priority", taskOrSelected, "priority"],
      ["A", "Change assignee", taskOrSelected, "assignee"],
      ["L", "Change labels", taskOrSelected, "labels"],
      ["Shift+D", "Change due date", taskOrSelected, "due"],
      ["M", "Focus comment editor", "Task page", "comment"],
      ["D", "Delegate task", taskOrSelected, "delegate"],
      ["I", "Assign to me", taskOrSelected, "take"],
      [
        "Mod+Z",
        "Undo last change",
        "Manual move, status, priority, assignee, delegate, due date, project or label change, marking a duplicate, archiving selected tasks, or Inbox archive or snooze",
      ],
      [
        "Mod+Shift+.",
        "Copy git branch name",
        "Task page, focused task, Peek or one selected task",
        "copyBranch",
      ],
      ["Mod+.", "Copy identifier", copyScope, "copyIdentifier"],
      ["Mod+Shift+,", "Copy link", copyScope, "copyLink"],
      ["Shift+P", "Change project", taskOrSelected, "project"],
      ["Mod+Shift+M", "Move to team", taskOrSelected, "move"],
    ],
  ],
  [
    "Team and Inbox",
    [
      ["F", "Open filters", "Team list or board", true],
      [
        "Alt+Up / Alt+Down",
        "Move up or down",
        "Focused row or move handle in a manual list",
      ],
      [
        "Alt+Shift+Up / Alt+Shift+Down",
        "Move to top or bottom of group",
        "Focused row or move handle in a manual list",
      ],
      ["Enter / Space", "Open move menu", "Move handle in a manual list"],
      ["Alt+V", "Save view", "Team tasks with filters or a different display"],
      ["U", "Mark as read or unread", inboxItem],
      ["Alt+U", "Mark all in tab as read", "Inbox"],
      ["H", "Snooze notification", inboxItem],
      ["H", "Snooze notification", inboxTask, true],
      ["J", "Next notification", inboxTask, true],
      ["K", "Previous notification", inboxTask, true],
      ["Backspace / Delete", "Archive notification", inboxItem],
      ["Backspace / Delete", "Archive notification", inboxTask, true],
      ["Shift+Backspace / Shift+Delete", "Archive read notifications", "Inbox"],
      [
        "Shift+V",
        "Open Display",
        "Task list or board with display options",
        "display",
      ],
      [
        "Mod+B",
        "Switch between list and board",
        "Task view with layout options",
        "layout",
      ],
    ],
  ],
];

const tokens: Record<string, [string, string, string, string]> = {
  Mod: ["⌘", "Ctrl", "Command", "Control"],
  Alt: ["⌥", "Alt", "Option", "Alt"],
  Shift: ["⇧", "Shift", "Shift", "Shift"],
  Esc: ["Esc", "Esc", "Escape", "Escape"],
  Up: ["↑", "↑", "Up arrow", "Up arrow"],
  Down: ["↓", "↓", "Down arrow", "Down arrow"],
  Left: ["←", "←", "Left arrow", "Left arrow"],
  Right: ["→", "→", "Right arrow", "Right arrow"],
  ".": [".", ".", "Period", "Period"],
  ",": [",", ",", "Comma", "Comma"],
  "?": ["?", "?", "Question mark", "Question mark"],
};

const labelOf = (token: string, mac: boolean, spoken: boolean) =>
  tokens[token]?.[(mac ? 0 : 1) + (spoken ? 2 : 0)] ?? token;

const keyForms = (chords: string[][]) => {
  const one = chords
    .flat()
    .flatMap((t) => [0, 1, 2, 3].map((i) => tokens[t]?.[i] ?? t));
  const joined = chords.flatMap((c) =>
    [0, 1, 2, 3].flatMap((i) => {
      const p = c.map((t) => tokens[t]?.[i] ?? t);
      return [p.join("+"), p.join("")];
    }),
  );
  return {
    one: one.map((s) => s.toLowerCase()),
    all: [...one, ...joined].join(" ").toLowerCase(),
  };
};

const catalog = rawGroups.map(([group, rows]) => ({
  group,
  entries: rows.map(([keys, action, scope, flag]) => {
    const chords = keys.split(" / ").map((c) => c.split("+"));
    const { one, all } = keyForms(chords);
    return {
      group,
      keys,
      action,
      scope,
      singleKey:
        flag === true || (flag !== undefined && !keys.startsWith("Mod+")),
      ...(typeof flag === "string" ? { shellKey: flag } : {}),
      chords,
      one,
      search: `${action} ${scope} ${group} ${all}`.toLowerCase(),
    };
  }),
}));

export const shortcutEntries: readonly ShortcutEntry[] = catalog.flatMap(
  ({ entries }) => entries,
);

const usesCommand = () =>
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

export function commandShortcut(key: string) {
  const entry = shortcutEntries.find((entry) => entry.shellKey === key);
  return entry && (!entry.singleKey || singleKeyShortcutsOn())
    ? { shortcut: entry.keys.replace("Mod", usesCommand() ? "⌘" : "Ctrl") }
    : {};
}

const kbd =
  "inline-flex min-w-6 items-center justify-center rounded border border-line bg-hover px-1.5 py-0.5 font-mono text-xs text-ink";

export function ShortcutHelpDialog({
  onCloseAutoFocus,
}: {
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [query, setQuery] = useState("");
  const baseId = useId();
  const mac = usesCommand();
  const singleKeysOn = singleKeyShortcutsOn();
  const trimmed = query.trim().toLowerCase();
  const words = trimmed.split(/\s+/).filter(Boolean);
  const shown = catalog
    .map(({ group, entries }) => ({
      group,
      entries: entries.filter((entry) =>
        trimmed.length === 1
          ? entry.one.includes(trimmed)
          : words.every((word) => entry.search.includes(word)),
      ),
    }))
    .filter(({ entries }) => entries.length > 0);
  const total = shown.reduce((sum, { entries }) => sum + entries.length, 0);

  return (
    <DialogContent
      title="Keyboard shortcuts"
      placement="compose"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <label className="shrink-0">
        <span className="sr-only">Find a shortcut</span>
        <input
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="Find a shortcut…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-9 w-full rounded-md border border-field-boundary bg-surface px-3 text-sm text-ink placeholder:text-ink-muted"
        />
      </label>
      <section
        ref={(node) => {
          if (node) node.tabIndex = 0;
        }}
        aria-label="Shortcut list"
        className="min-h-0 flex-1 overflow-y-auto focus-visible:outline-offset-[-2px]"
      >
        {shown.map(({ group, entries }, i) => (
          <div key={group} className="mb-4 last:mb-0">
            <h3
              id={`${baseId}-${i}`}
              className="mb-1 text-xs font-medium text-ink-muted"
            >
              {group}
            </h3>
            <ul
              aria-labelledby={`${baseId}-${i}`}
              className="divide-y divide-line border-line border-t border-b"
            >
              {entries.map((entry) => {
                const off = entry.singleKey && !singleKeysOn;
                const spoken = entry.chords
                  .map((c) => c.map((t) => labelOf(t, mac, true)).join(" "))
                  .join(" or ");
                return (
                  <li
                    key={`${entry.action}-${entry.scope}`}
                    className="flex flex-col gap-1 py-2 sm:flex-row-reverse sm:items-baseline sm:justify-between sm:gap-4"
                  >
                    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <span className="sr-only">{spoken}</span>
                      <span
                        aria-hidden
                        className={`flex flex-wrap items-center gap-1 ${off ? "opacity-50" : ""}`}
                      >
                        {entry.chords.map((chord, c) => (
                          <span
                            key={chord.join("+")}
                            className="inline-flex items-center gap-1"
                          >
                            {c > 0 && (
                              <span className="text-xs text-ink-muted">/</span>
                            )}
                            {chord.map((t) => (
                              <kbd key={t} className={kbd}>
                                {labelOf(t, mac, false)}
                              </kbd>
                            ))}
                          </span>
                        ))}
                      </span>
                      {off && (
                        <span className="rounded border border-line px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
                          Off
                        </span>
                      )}
                    </span>
                    <span className="min-w-0">
                      <span className="block wrap-anywhere text-[13px] font-medium text-ink">
                        {entry.action}
                      </span>
                      <span className="block wrap-anywhere text-xs text-ink-muted">
                        {entry.scope}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </section>
      <div className="flex shrink-0 items-center justify-between gap-2 pt-1">
        <p role="status" className="text-xs text-ink-muted">
          {total === 0
            ? "No matching shortcuts"
            : `${total} ${total === 1 ? "shortcut" : "shortcuts"}`}
        </p>
        <DialogClose asChild>
          <Button>Close</Button>
        </DialogClose>
      </div>
    </DialogContent>
  );
}
