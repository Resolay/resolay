import type { ReactNode } from "react";

export type Command = {
  id: string;
  label: string;
  keywords?: string;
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
