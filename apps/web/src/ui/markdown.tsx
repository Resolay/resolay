import type { Project, ProjectMember } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { lazy, type Ref, Suspense } from "react";
import {
  actorsQuery,
  membersQuery,
  projectsQuery,
  projectTasksQuery,
} from "../api.ts";
import type { Person, TaskOption } from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";

export type MentionSource = {
  people: readonly Person[];
  tasks: readonly TaskOption[];
  projectKeys: readonly string[];
  personName: (handle: string) => string | undefined;
};

type MentionableActor = {
  handle: string;
  displayName: string;
  deactivatedAt: string | null;
};

function useMentionsOf(
  actors: readonly MentionableActor[],
  tasks: readonly TaskOption[],
): MentionSource {
  const { data: projects } = useSuspenseQuery(projectsQuery);
  return {
    people: actors
      .filter((actor) => actor.deactivatedAt === null)
      .map((actor) => ({ handle: actor.handle, name: actor.displayName })),
    tasks,
    projectKeys: projects.map(({ key }) => key),
    personName: usePersonNames(),
  };
}

export function useMentionSource(project: Project): MentionSource {
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  return useProjectMentionSource(project, members);
}

export function useProjectMentionSource(
  project: Project,
  members: readonly ProjectMember[],
): MentionSource {
  const { data: tasks = [] } = useQuery(
    projectTasksQuery(project.key, "priority"),
  );
  return useMentionsOf(
    members.map(({ actor }) => actor),
    tasks.map(({ identifier, title }) => ({ identifier, title })),
  );
}

export function useWorkspaceMentionSource(): MentionSource {
  const { data: actors } = useSuspenseQuery(actorsQuery);
  return useMentionsOf(actors, []);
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
              ? "min-h-16"
              : "min-h-20 rounded-md border border-field-boundary bg-surface px-2.5 py-2 text-ink-muted"
          }
        >
          {props.defaultValue || props.placeholder}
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
