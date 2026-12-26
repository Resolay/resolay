import type { ReactNode } from "react";

export type Command = {
  id: string;
  label: string;
  icon: ReactNode;
  shortcut?: string;
  run: () => void;
};

export type CommandGroup = {
  label: string;
  commands: Command[];
  afterTasks?: boolean;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const fold = (value: string) => value.normalize("NFKC").toLowerCase();

function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter(Boolean);
}

export function splitAtMatches(text: string, query: string): string[] {
  const pattern = wordsOf(fold(query))
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
  if (pattern === "") return [text];
  const segments = [...graphemes.segment(text)];
  const folded = segments.map(({ segment }) => fold(segment));
  const spans = segments.flatMap(({ segment, index }, i) =>
    Array(folded[i]?.length ?? 0).fill([index, index + segment.length]),
  ) as [number, number][];
  const ranges: [number, number][] = [];
  for (const match of folded.join("").matchAll(new RegExp(pattern, "g"))) {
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
  const words = wordsOf(fold(query));
  return groups
    .map((group) => ({
      ...group,
      commands: group.commands.filter((command) => {
        const label = fold(command.label);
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
