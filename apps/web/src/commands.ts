export type Command = { id: string; label: string; run: () => void };

export type CommandGroup = {
  label: string;
  commands: Command[];
  afterTasks?: boolean;
};

export function matchingCommands(
  groups: readonly CommandGroup[],
  query: string,
): CommandGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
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
