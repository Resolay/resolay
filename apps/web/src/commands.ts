export type CommandIcon =
  | "navigate"
  | "create"
  | "settings"
  | { projectName: string };

export type Command = {
  id: string;
  label: string;
  icon?: CommandIcon;
  shortcut?: string | undefined;
  run: () => void;
};

export type CommandGroup = { label: string; commands: Command[] };

export function commandSearchTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchingCommands(
  groups: readonly CommandGroup[],
  query: string,
): CommandGroup[] {
  const words = commandSearchTerms(query);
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
