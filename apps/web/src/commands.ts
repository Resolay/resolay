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

function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter(Boolean);
}

export function splitAtMatches(text: string, query: string): string[] {
  const pattern = wordsOf(query)
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
  return pattern === "" ? [text] : text.split(new RegExp(`(${pattern})`, "iu"));
}

export function matchingCommands(
  groups: readonly CommandGroup[],
  query: string,
): CommandGroup[] {
  const words = wordsOf(query.toLowerCase());
  return groups
    .map((group) => ({
      ...group,
      commands: group.commands.filter((command) => {
        const label = command.label.toLowerCase();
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
