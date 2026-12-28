import type { Project } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, type Ref, Suspense } from "react";
import {
  actorLookupQuery,
  membersQuery,
  projectsQuery,
  projectTasksQuery,
} from "../api.ts";
import type { Person, TaskOption } from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";
import { useTeamActors } from "../team-actors.ts";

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
  const { data: members = [] } = useQuery(membersQuery(project.key));
  const { members: team, others } = useTeamActors(project, members);
  const { data: tasks = [] } = useQuery(
    projectTasksQuery(project.key, "priority"),
  );
  return useMentionsOf(
    [...team, ...others],
    tasks.map(({ identifier, title }) => ({ identifier, title })),
  );
}

export function useWorkspaceMentionSource(): MentionSource {
  const { data: actors = [] } = useQuery(actorLookupQuery);
  return useMentionsOf(actors, []);
}

export type MarkdownEditorHandle = {
  hasFocus: () => boolean;
  setMarkdown: (markdown: string) => void;
  normalize: (markdown: string) => string;
  focus: () => void;
};

export type MarkdownEditorProps = {
  label:
    | { "aria-label": string }
    | { "aria-labelledby": string; "aria-describedby"?: string };
  defaultValue: string;
  mentions: MentionSource;
  placeholder?: string;
  variant?: "field" | "bare";
  invalid?: boolean;
  readOnly?: boolean;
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

const EditorLoaded = lazy(async () => {
  await import("./markdown-editor.tsx");
  return { default: () => null };
});

const Plain = ({ source }: { source: string }) => (
  <span className="whitespace-pre-wrap">{source}</span>
);
export const loadMarkdownView = () =>
  import("./markdown-view.tsx").catch(() => ({
    MarkdownView: Plain,
    MarkdownExcerpt: Plain,
  }));

export const LoadedView = lazy(async () => ({
  default: (await loadMarkdownView()).MarkdownView,
}));

export const MarkdownExcerpt = lazy(async () => ({
  default: (await loadMarkdownView()).MarkdownExcerpt,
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

export function AfterMarkdown({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <LoadedView source="" />
      <EditorLoaded />
      {children}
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
