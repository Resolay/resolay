import type { ListedTask } from "@resolay/schema";
import { commandShortcut } from "./shortcut-help.tsx";

export function taskBranch({
  identifier,
  title,
}: Pick<ListedTask, "identifier" | "title">) {
  const prefix = identifier.toLowerCase();
  const words = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(
    title,
  )
    ? []
    : (title.match(/[a-z]+/gi) ?? []);
  const suffix = words
    .join("-")
    .toLowerCase()
    .slice(0, 59 - prefix.length)
    .replace(/-$/, "");
  return suffix ? `${prefix}-${suffix}` : prefix;
}

export function taskCopyCommands(
  tasks: readonly Pick<ListedTask, "identifier" | "title">[],
  announce: (message: string) => void,
) {
  const [first] = tasks;
  if (!first || !window.isSecureContext || !navigator.clipboard) return [];
  const identifiers = tasks.map(({ identifier }) => identifier);
  const links = identifiers.map(
    (id) => new URL(`/tasks/${id}`, location.origin).href,
  );
  const options = [
    ["copyIdentifier", "Copy identifier", identifiers, "identifiers"],
    ["copyLink", "Copy link", links, "links"],
    ...(tasks.length === 1
      ? [
          [
            "copyBranch",
            "Copy git branch name",
            [taskBranch(first)],
            "branch names",
          ] as const,
        ]
      : []),
  ] as const;
  return options.map(([id, label, lines, noun]) => ({
    id,
    label,
    ...commandShortcut(id),
    worksOffline: true,
    run: () =>
      navigator.clipboard.writeText(lines.join("\n")).then(
        () =>
          announce(
            `Copied ${lines.length > 1 ? `${lines.length} ${noun}` : id === "copyLink" ? "link" : lines[0]}`,
          ),
        () => announce("Could not copy to the clipboard."),
      ),
  }));
}
