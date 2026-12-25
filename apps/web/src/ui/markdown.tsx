import type { Project } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  lazy,
  type ReactNode,
  type Ref,
  Suspense,
  useMemo,
  useState,
} from "react";
import {
  actorsQuery,
  membersQuery,
  projectsQuery,
  projectTasksQuery,
} from "../api.ts";
import type { Person, TaskOption } from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";
import { useTeamActors } from "./actor-picker.tsx";

export type MentionSource = {
  people: readonly Person[];
  tasks: readonly TaskOption[];
  projectKeys: readonly string[];
  personName: (handle: string) => string | undefined;
  onOpen?: () => void;
};

type MentionableActor = {
  handle: string;
  displayName: string;
  deactivatedAt: string | null;
};

function useMentionsOf(
  actors: readonly MentionableActor[],
  tasks: readonly TaskOption[],
  personName: (handle: string) => string | undefined,
  onOpen?: () => void,
): MentionSource {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const people = useMemo(
    () =>
      actors
        .filter((actor) => actor.deactivatedAt === null)
        .map((actor) => ({ handle: actor.handle, name: actor.displayName })),
    [actors],
  );
  return {
    people,
    tasks,
    projectKeys: projects.map(({ key }) => key),
    personName,
    ...(onOpen ? { onOpen } : {}),
  };
}

export function useMentionSource(project: Project): MentionSource {
  const [opened, setOpened] = useState(false);
  const { data: members = [] } = useQuery(membersQuery(project.key));
  const { groups } = useTeamActors(project, members, opened);
  const { data: tasks = [] } = useQuery(
    projectTasksQuery(project.key, "priority"),
  );
  const eligible = useMemo(
    () => [...groups.members, ...groups.others],
    [groups.members, groups.others],
  );
  return useMentionsOf(
    eligible,
    tasks.map(({ identifier, title }) => ({ identifier, title })),
    (handle) =>
      eligible.find((a) => a.handle === handle.toLowerCase())?.displayName,
    () => setOpened(true),
  );
}

export function useWorkspaceMentionSource(): MentionSource {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  return useMentionsOf(actors, [], usePersonNames());
}

export type MarkdownEditorHandle = {
  setMarkdown: (markdown: string) => void;
};

export type MarkdownEditorProps = {
  label: { "aria-label": string } | { "aria-labelledby": string };
  defaultValue: string;
  mentions: MentionSource;
  placeholder?: string;
  variant?: "field" | "bare";
  invalid?: boolean;
  onChange?: (markdown: string) => void;
  onBlur?: () => void;
  onSubmit?: () => void;
  taskEnter?: boolean;
  focusOnMount?: boolean;
  footer?: ReactNode;
  ref?: Ref<MarkdownEditorHandle>;
};

const LoadedEditor = lazy(async () => ({
  default: (await import("./markdown-editor.tsx")).MarkdownEditor,
}));

const LoadedView = lazy(async () => ({
  default: (await import("./markdown-view.tsx")).MarkdownView,
}));

export function MarkdownEditor(props: MarkdownEditorProps) {
  return (
    <Suspense
      fallback={
        <div
          className={
            props.variant === "bare"
              ? ""
              : "rounded-md border border-field-boundary bg-surface text-ink-muted"
          }
        >
          <div
            className={
              props.variant === "bare" ? "min-h-16" : "min-h-20 px-2.5 py-2"
            }
          >
            {props.defaultValue || props.placeholder}
          </div>
          {props.footer}
        </div>
      }
    >
      <LoadedEditor {...props} />
    </Suspense>
  );
}

export function Markdown({ source }: { source: string }) {
  return (
    <Suspense fallback={null}>
      <LoadedView source={source} />
    </Suspense>
  );
}
