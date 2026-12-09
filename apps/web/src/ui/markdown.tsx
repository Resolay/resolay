import type { Project } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { lazy, type Ref, Suspense } from "react";
import { membersQuery, projectsQuery, projectTasksQuery } from "../api.ts";
import type { Person, TaskOption } from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";

export type MentionSource = {
  people: readonly Person[];
  tasks: readonly TaskOption[];
  projectKeys: readonly string[];
  personName: (handle: string) => string | undefined;
};

export function useMentionSource(project: Project): MentionSource {
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: tasks = [] } = useQuery(
    projectTasksQuery(project.key, "priority"),
  );
  return {
    people: members
      .filter(({ actor }) => actor.deactivatedAt === null)
      .map(({ actor }) => ({ handle: actor.handle, name: actor.displayName })),
    tasks: tasks.map(({ identifier, title }) => ({ identifier, title })),
    projectKeys: projects.map(({ key }) => key),
    personName: usePersonNames(),
  };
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
              : "min-h-20 rounded-md border border-line bg-surface"
          }
        />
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
