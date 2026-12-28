import type { Project, TaskDetail } from "@resolay/schema";
import {
  queryOptions,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  type ReactNode,
  type Ref,
  Suspense,
  useState,
  useSyncExternalStore,
} from "react";
import {
  everyActorQuery,
  membersQuery,
  projectsQuery,
  projectTasksQuery,
} from "../api.ts";
import type { Person, TaskOption } from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";
import { useTeamActors } from "../team-actors.ts";
import { Button } from "./button.tsx";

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
  const { data: actors = [] } = useQuery(everyActorQuery);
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

function partQuery<T>(name: string, load: () => Promise<T>) {
  return queryOptions({
    queryKey: [name],
    queryFn: () => load().catch(() => null),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnReconnect: ({ state }) => state.data === null && "always",
  });
}

const editorQuery = partQuery(
  "markdown-editor",
  () => import("./markdown-editor.tsx"),
);
export const markdownViewQuery = partQuery(
  "markdown-view",
  () => import("./markdown-view.tsx"),
);

function PartUnavailable({
  part,
  retry,
}: {
  part: "the editor" | "formatted text";
  retry: () => void;
}) {
  return (
    <div className="flex items-center gap-2 text-xs text-ink-muted">
      <span role="status">Could not load {part}.</span>
      <Button
        aria-label={`Try again loading ${part}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={retry}
      >
        Try again
      </Button>
    </div>
  );
}

const Plain = ({ source }: { source: string }) => (
  <span className="whitespace-pre-wrap">{source}</span>
);

const viewNotices = new Set<() => void>();
let viewNoticeObserver: MutationObserver | undefined;

function subscribeToViewNotices(notify: () => void) {
  viewNotices.add(notify);
  if (!viewNoticeObserver) {
    viewNoticeObserver = new MutationObserver(() => {
      for (const listener of viewNotices) listener();
    });
    viewNoticeObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }
  return () => {
    viewNotices.delete(notify);
    if (viewNotices.size > 0) return;
    viewNoticeObserver?.disconnect();
    viewNoticeObserver = undefined;
  };
}

const firstViewNotice = () =>
  document.querySelector<HTMLDivElement>("[data-markdown-view-notice]");

function ViewUnavailable({ retry }: { retry: () => void }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const first = useSyncExternalStore(subscribeToViewNotices, firstViewNotice);
  return (
    <div className="contents" data-markdown-view-notice ref={setAnchor}>
      {anchor && anchor === first && (
        <PartUnavailable part="formatted text" retry={retry} />
      )}
    </div>
  );
}

export function LoadedView({ source }: { source: string }) {
  const { data, refetch } = useSuspenseQuery(markdownViewQuery);
  return data ? (
    <data.MarkdownView source={source} />
  ) : (
    <>
      <Plain source={source} />
      <ViewUnavailable retry={() => void refetch()} />
    </>
  );
}

export function MarkdownExcerpt({ source }: { source: string }) {
  const { data } = useSuspenseQuery(markdownViewQuery);
  const Excerpt = data?.MarkdownExcerpt ?? Plain;
  return <Excerpt source={source} />;
}

export function TaskDescription({
  task,
  mentions,
}: {
  task: TaskDetail;
  mentions: MentionSource;
}) {
  const { data, refetch } = useQuery(editorQuery);
  if (data) return <data.TaskDescription task={task} mentions={mentions} />;
  return (
    <section aria-label="Description" className="min-h-16">
      <Markdown source={task.description} />
      {data === null && (
        <PartUnavailable part="the editor" retry={() => void refetch()} />
      )}
    </section>
  );
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const { data, refetch } = useQuery(editorQuery);
  const [missed, setMissed] = useState(data === null);
  if (data === null && !missed) setMissed(true);
  if (data)
    return (
      <data.MarkdownEditor
        {...props}
        focusOnMount={!missed && props.focusOnMount === true}
      />
    );
  return (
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
        {data === null && (
          <PartUnavailable part="the editor" retry={() => void refetch()} />
        )}
      </div>
      {props.footer}
    </div>
  );
}

function MarkdownReady({ children }: { children: ReactNode }) {
  useSuspenseQuery(markdownViewQuery);
  useSuspenseQuery(editorQuery);
  return children;
}

export function AfterMarkdown({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <MarkdownReady>{children}</MarkdownReady>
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
