import type { ReactNode } from "react";

export type Command = {
  id: string;
  label: string;
  keywords?: string;
  note?: string;
  icon: ReactNode;
  shortcut?: string;
  run: () => void;
};

export type CommandGroup = {
  label: string;
  commands: Command[];
  afterTasks?: boolean;
  searchOnly?: boolean;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter(Boolean);
}

export function splitAtMatches(text: string, query: string): string[] {
  const pattern = wordsOf(query.normalize("NFKC"))
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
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

export function matchExcerpt(
  markdown: string,
  query: string,
  limit = 90,
): string | null {
  const plain = markdown
    .replace(
      /```[^\n]*\n?|~~~[^\n]*\n?|^\s*(?:\|?(?:\s*:?-+:?\s*\|)+|(?:[-*_]\s*){3,})\s*$/gm,
      " ",
    )
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(
      /^\s{0,3}(?:#{1,6}\s+|>\s*|(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?)|[*`~]|(?<!\w)_+|_+(?!\w)/gm,
      "",
    )
    .replace(/\\([\\`*{}[\]()#+\-.!_>~|])/g, "$1")
    .replace(/[|\s]+/g, " ")
    .trim();
  const parts = splitAtMatches(plain, query);
  if (parts.length < 2) return null;
  const units = [...graphemes.segment(plain)].map(({ segment }) => segment);
  if (units.length <= limit) return plain;
  const before = [...graphemes.segment(parts[0] ?? "")].length;
  const start = Math.max(
    0,
    Math.min(before - Math.floor(limit / 3), units.length - limit),
  );
  const end = Math.min(units.length, start + limit);
  return `${start > 0 ? "…" : ""}${units.slice(start, end).join("").trim()}${end < units.length ? "…" : ""}`;
}

export function matchingCommands(
  groups: readonly CommandGroup[],
  query: string,
): CommandGroup[] {
  const words = wordsOf(query.toLowerCase());
  return groups
    .filter(({ searchOnly }) => !searchOnly || words.length > 0)
    .map((group) => ({
      ...group,
      commands: group.commands.filter((command) => {
        const label =
          `${command.label} ${command.keywords ?? ""}`.toLowerCase();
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
