import { useId, useRef, useState } from "react";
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

const groups: readonly [string, readonly Row[]][] = [
  [
    "Anywhere and New task",
    [
      ["Mod+K", "Open command menu", "Anywhere", "commandMenu"],
      ["C", "Create new task", "Anywhere", "createTask"],
      ["?", "Open keyboard shortcuts", "Anywhere", "shortcutHelp"],
      ["Mod+Enter", "Create task", "New task dialog"],
    ],
  ],
  [
    "Tasks and selection",
    [
      ["J", "Move to next row", "Lists and board columns", true],
      ["K", "Move to previous row", "Lists and board columns", true],
      ["Down / Up", "Move between rows", "Lists and board columns"],
      ["Left / Right", "Move between columns", "Boards"],
      ["Enter", "Open focused task", "Lists and boards"],
      ["Space", "Peek at task", "Focused task in a list or board", "peek"],
      ["X", "Select task", "Focused task in a list or board", "select"],
      ["Shift+Up / Shift+Down", "Extend selection", "Task lists and boards"],
      ["Mod+A", "Select all shown tasks", "Focused task in a list or board"],
      ["Esc", "Clear selection", "When tasks are selected"],
      ["S", "Change status", "Task page or focused task", "status"],
      ["P", "Change priority", "Task page or focused task", "priority"],
      ["A", "Change assignee", "Task page or focused task", "assignee"],
      ["L", "Change labels", "Task page or focused task", "labels"],
      ["I", "Assign to me", "Task page or focused task", "take"],
      ["Mod+Z", "Undo last change", "Recent task or Inbox change"],
      ["Mod+Shift+.", "Copy git branch name", "Task page (HTTPS or localhost)"],
    ],
  ],
  [
    "Team and Inbox",
    [
      ["F", "Open filters", "Team list or board", true],
      ["Alt+V", "Save view", "Team list or board with filters"],
      ["U", "Mark as read or unread", "Focused notification in Inbox"],
      ["Alt+U", "Mark all in tab as read", "Inbox"],
      ["H", "Snooze notification", "Inbox or task opened from Inbox"],
      ["Backspace", "Archive notification", "Inbox or task opened from Inbox"],
      ["Shift+Backspace", "Archive read notifications", "Inbox"],
    ],
  ],
];

export const shortcutEntries: readonly ShortcutEntry[] = groups.flatMap(
  ([group, rows]) =>
    rows.map(([keys, action, scope, flag]) => ({
      group,
      keys,
      action,
      scope,
      singleKey:
        flag === true || (flag !== undefined && flag !== "commandMenu"),
      ...(typeof flag === "string" ? { shellKey: flag } : {}),
    })),
);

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
  "?": ["?", "?", "Question mark", "Question mark"],
};

const chordsOf = (keys: string) => keys.split(" / ").map((c) => c.split("+"));
const labelOf = (token: string, mac: boolean, spoken: boolean) =>
  tokens[token]?.[(mac ? 0 : 1) + (spoken ? 2 : 0)] ?? token;

const matches = (entry: ShortcutEntry, words: string[], mac: boolean) => {
  if (words.length === 0) return true;
  const keys = chordsOf(entry.keys)
    .flat()
    .flatMap((t) => [
      labelOf(t, mac, false),
      labelOf(t, mac, true),
      labelOf(t, !mac, false),
      labelOf(t, !mac, true),
    ]);
  const text = [entry.action, entry.scope, entry.group, ...keys]
    .join(" ")
    .toLowerCase();
  return words.every((word) => text.includes(word));
};

const kbd =
  "inline-flex min-w-6 items-center justify-center rounded border border-line bg-hover px-1.5 py-0.5 font-mono text-xs text-ink";

export function ShortcutHelpDialog({
  onCloseAutoFocus,
}: {
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const mac = /Mac|iPhone|iPad|iPod/i.test(
    navigator.platform || navigator.userAgent,
  );
  const singleKeysOn = singleKeyShortcutsOn();
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = groups
    .map(([group]) => ({
      group,
      entries: shortcutEntries.filter(
        (entry) => entry.group === group && matches(entry, words, mac),
      ),
    }))
    .filter(({ entries }) => entries.length > 0);
  const total = shown.reduce((sum, { entries }) => sum + entries.length, 0);

  return (
    <DialogContent
      title="Keyboard shortcuts"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        inputRef.current?.focus();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <label>
        <span className="sr-only">Find a shortcut</span>
        <input
          ref={inputRef}
          type="search"
          autoComplete="off"
          spellCheck={false}
          placeholder="Find a shortcut…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-9 w-full rounded-md border border-field-boundary bg-surface px-3 text-sm text-ink placeholder:text-ink-muted"
        />
      </label>
      <div>
        {shown.map(({ group, entries }, i) => (
          <section key={group} className="mb-4 last:mb-0">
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
                const chords = chordsOf(entry.keys);
                const spoken = chords
                  .map((c) => c.map((t) => labelOf(t, mac, true)).join(" "))
                  .join(" or ");
                return (
                  <li
                    key={`${entry.group}-${entry.action}`}
                    className="flex flex-col gap-1 py-2 sm:flex-row-reverse sm:items-baseline sm:justify-between sm:gap-4"
                  >
                    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <span className="sr-only">{spoken}</span>
                      <span
                        aria-hidden
                        className={`flex flex-wrap items-center gap-1 ${off ? "opacity-50" : ""}`}
                      >
                        {chords.map((chord, c) => (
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
          </section>
        ))}
      </div>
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
