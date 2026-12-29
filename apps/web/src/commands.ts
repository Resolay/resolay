import {
  excerptWindow,
  matchExcerpt,
  type ProjectId,
  splitAtMatches,
  type Task,
} from "@resolay/schema";
import type { ReactNode } from "react";

export { excerptWindow, matchExcerpt, splitAtMatches };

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
export const commandSearchScope =
  "Search titles, identifiers, descriptions, and comments.";
export const commentSearchHint = "Search comments in the command menu.";
export const findComments = {
  id: "find-comments",
  label: "Find in comments",
  run(detail: HTMLElement | null) {
    document.dispatchEvent(new CustomEvent("find-comments", { detail }));
  },
};

function wordsOf(query: string): string[] {
  return query.split(/\s+/).filter(Boolean);
}

export function taskExcerpt(
  task: Pick<Task, "title" | "description">,
  q?: string,
) {
  if (!q || excerptWindow(task.title, q)) return null;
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
