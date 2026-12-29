import {
  type ActorSummary,
  excerptWindow,
  matchExcerpt,
  type Project,
  type ProjectId,
  type ProjectKey,
  splitAtMatches,
  type Task,
  TaskIdentifier,
} from "@resolay/schema";
import type { ReactNode } from "react";
import { shownName } from "./names.ts";
import { duplicateNames } from "./team-actors.ts";

export { excerptWindow, matchExcerpt, splitAtMatches };

export type Command = {
  id: string;
  label: string;
  keywords?: string;
  note?: string;
  icon?: ReactNode;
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

export function peopleCommands(
  actors: readonly Pick<
    ActorSummary,
    "id" | "kind" | "handle" | "displayName" | "deactivatedAt"
  >[],
  team: Pick<Project, "id" | "key" | "name"> | undefined,
  jump: (id: string, label: string, href: string) => Command,
  teamFirst = true,
): Command[] {
  const duplicates = duplicateNames(actors);
  return actors.flatMap((actor) => {
    const { id, kind, displayName, handle } = actor;
    const alias = duplicates.has(displayName) ? ` @${handle}` : "";
    const name = `${shownName(actor)}${alias}`;
    const keywords = `@${handle}`;
    const page: Command = {
      ...jump(
        `actor-${id}`,
        kind === "agent" ? `Tasks of ${name}` : `Activity of ${name}`,
        kind === "agent"
          ? `/agents?agent=${id}`
          : `/activity?actor=${id}&teams=all`,
      ),
      keywords,
    };
    if (!team) return [page];
    const inTeam: Command = {
      ...jump(
        id,
        `Tasks of ${name} in ${team.name}`,
        `/teams/${team.key}?holder=${id}&view=list`,
      ),
      keywords,
      teamIds: [team.id],
    };
    return teamFirst ? [inTeam, page] : [page, inTeam];
  });
}

export function earlierTeamTaskRef(
  projectKey: ProjectKey,
  q: string | undefined,
): TaskIdentifier | undefined {
  if (!q) return undefined;
  const ref = TaskIdentifier.safeParse(q.trim().toUpperCase()).data;
  return ref?.startsWith(`${projectKey}-`) ? ref : undefined;
}
