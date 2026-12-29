import type { ProjectId, Task } from "@resolay/schema";
import type { ReactNode } from "react";

export type Command = {
  id: string;
  label: string;
  keywords?: string;
  note?: string;
  icon: ReactNode;
  shortcut?: string;
  worksOffline?: boolean;
  teamIds?: ProjectId[];
  run: () => void;
};

export type CommandGroup = {
  label: string;
  commands: Command[];
  afterTasks?: boolean;
  searchOnly?: boolean;
};

export const taskSearchScope = "Search titles, identifiers, and descriptions.";
export const commentSearchHint = "Search comments on the task page.";
export const findComments = {
  id: "find-comments",
  label: "Find in comments",
  run(detail: HTMLElement | null) {
    document.dispatchEvent(new CustomEvent("find-comments", { detail }));
  },
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter(Boolean);
}

function patternOf(query: string, keepPhrases = false): string {
  const parts = keepPhrases ? /"[^"]*"|[^\s"]+/g : /[^\s"]+/g;
  return (query.normalize("NFKC").match(parts) ?? [])
    .map((term) => term.replaceAll('"', "").trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((term) =>
      term.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/\s+/g, "\\s+"),
    )
    .join("|");
}

export function splitAtMatches(text: string, query: string): string[] {
  const pattern = patternOf(query);
  if (pattern === "") return [text];
  const segments = [...graphemes.segment(text)];
  const normalized = segments.map(({ segment }) => segment.normalize("NFKC"));
  const spans = segments.flatMap(({ segment, index }, i) =>
    Array(normalized[i]?.length ?? 0).fill([index, index + segment.length]),
  ) as [number, number][];
  const ranges: [number, number][] = [];
  for (const match of normalized
    .join("")
    .matchAll(new RegExp(pattern, "giu"))) {
    const [start] = spans[match.index] ?? [0];
    const [, end] = spans[match.index + match[0].length - 1] ?? [0, start];
    const previous = ranges.at(-1);
    if (previous && start < previous[1])
      previous[1] = Math.max(previous[1], end);
    else ranges.push([start, end]);
  }
  let cursor = 0;
  const parts = ranges.flatMap(([start, end]) => {
    const slice = [text.slice(cursor, start), text.slice(start, end)];
    cursor = end;
    return slice;
  });
  return [...parts, text.slice(cursor)];
}

export function excerptWindow(
  markdown: string,
  query: string,
  keepPhrases = false,
) {
  const pattern = patternOf(query, keepPhrases);
  if (!pattern) return null;
  const re = new RegExp(pattern, "iu");
  let src = markdown;
  let hit = re.exec(src)?.index;
  if (hit === undefined) {
    src = markdown.normalize("NFKC");
    hit = re.exec(src)?.index;
    if (hit === undefined) return null;
  }
  let start = hit;
  for (let n = 300; n > 0 && start > 0; n--)
    start -=
      start > 1 && (src.charCodeAt(start - 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  let end = hit;
  for (let n = 600; n > 0 && end < src.length; n--)
    end +=
      end + 1 < src.length && (src.charCodeAt(end) & 0xfc00) === 0xd800 ? 2 : 1;
  return {
    text: src.slice(start, end),
    cutStart: start > 0,
    cutEnd: end < src.length,
  };
}

export function matchExcerpt(
  markdown: string,
  query: string,
  limit = 90,
): string | null {
  const win = excerptWindow(markdown, query);
  if (!win) return null;
  const plain = win.text
    .replace(
      /```[^\n]*\n?|~~~[^\n]*\n?|^[ \t]*(?:\|?(?:[ \t]*:?-+:?[ \t]*\|)+|(?:[-*_][ \t]*){3,})[ \t]*$/gm,
      " ",
    )
    .replace(/!?\[([^[\]]*)\]\([^)]*\)/g, "$1")
    .replace(
      /^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|(?:[-*+]|\d+\.)[ \t]+(?:\[[ xX]\][ \t]+)?)|[*`~]|(?<!\w)_+|_+(?!\w)/gm,
      "",
    )
    .replace(/\\([\\`*{}[\]()#+\-.!_>~|])/g, "$1")
    .replace(/[|\s]+/g, " ")
    .trim();
  const parts = splitAtMatches(plain, query);
  if (parts.length < 2) return null;
  const units = [...graphemes.segment(plain)].map(({ segment }) => segment);
  const before = [...graphemes.segment(parts[0] ?? "")].length;
  const start =
    units.length <= limit
      ? 0
      : Math.max(
          0,
          Math.min(before - Math.floor(limit / 3), units.length - limit),
        );
  const end = Math.min(units.length, start + limit);
  return `${win.cutStart || start > 0 ? "…" : ""}${units.slice(start, end).join("").trim()}${win.cutEnd || end < units.length ? "…" : ""}`;
}

export function taskExcerpt(
  task: Pick<Task, "title" | "description">,
  q?: string,
) {
  if (!q || excerptWindow(task.title, q, true)) return null;
  return matchExcerpt(task.description, q);
}

export function matchingCommands(
  groups: readonly CommandGroup[],
  query: string,
  available: (command: Command) => boolean = () => true,
): CommandGroup[] {
  const words = wordsOf(query.toLowerCase());
  return groups
    .filter(({ searchOnly }) => !searchOnly || words.length > 0)
    .map((group) => ({
      ...group,
      commands: group.commands.filter((command) => {
        if (!available(command)) return false;
        let label = `${command.label} ${command.keywords ?? ""}`.toLowerCase();
        if (command.id === "change-hand-back") label += " hand back take over";
        if (command.label === "Change assignee…") label += " no assignee";
        return words.every((word) => label.includes(word));
      }),
    }))
    .filter((group) => group.commands.length > 0);
}

export function mergedByLabel(groups: readonly CommandGroup[]): CommandGroup[] {
  const merged = new Map<string, Command[]>();
  for (const { label, commands } of groups) {
    merged.set(label, [...(merged.get(label) ?? []), ...commands]);
  }
  return [...merged].map(([label, commands]) => ({ label, commands }));
}
