import {
  type CommentId,
  getTaskRoute,
  type ListedTask,
  listTasksRoute,
  type ProjectKey,
  TaskIdentifier,
} from "@resolay/schema";
import { createClient, isProblem } from "@resolay/sdk";
import {
  useInfiniteQuery,
  useQueries,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  api,
  apiFetch,
  meQuery,
  onMismatch,
  projectsQuery,
  statusesQuery,
} from "../api.ts";
import {
  type Command,
  type CommandGroup,
  commandSearchScope,
  matchingCommands,
  splitAtMatches,
  taskExcerpt,
} from "../commands.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { liveOnlyHeader } from "../offline.ts";
import { problemMessage } from "../problem-message.ts";
import { composing } from "../shell-keys.ts";
import { DialogContent } from "./dialog.tsx";
import { pageOption } from "./menu.tsx";
import { StatusDot } from "./status-dot.tsx";
import { useOnline } from "./use-online.ts";

export const taskSearchLimit = 10;

const liveTasks = createClient({
  onMismatch,
  fetch: apiFetch,
  headers: { [liveOnlyHeader]: "true" },
});

const compactSearch = window.matchMedia("(width < 40rem)");

function onCompactSearch(notify: () => void) {
  compactSearch.addEventListener("change", notify);
  return () => compactSearch.removeEventListener("change", notify);
}

let keyboardUsed = false;
const keyboardListeners = new Set<() => void>();

globalThis.addEventListener?.(
  "keydown",
  (event) => {
    if (!event.isTrusted || keyboardUsed || event.key === "Unidentified")
      return;
    keyboardUsed = true;
    for (const notify of keyboardListeners) notify();
  },
  { capture: true, passive: true },
);

function onKeyboardUsed(notify: () => void) {
  keyboardListeners.add(notify);
  return () => {
    keyboardListeners.delete(notify);
  };
}

type Option = Omit<Command, "id" | "label"> & {
  key: string;
  label: ReactNode;
  excerpt?: string | null;
};

type OptionGroup = { label: string; options: Option[] };

function useSettled(value: string, delay: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

const uncached = { retry: false, staleTime: 0, gcTime: 0 } as const;

function useTaskSearch(
  query: string,
  onlyTasks: boolean,
  teamKey?: ProjectKey,
) {
  const { data: me } = useSuspenseQuery(meQuery);
  const searched = useSettled(query, 200);
  const number = /^#?([1-9][0-9]{0,8})$/.exec(searched)?.[1];
  const ref = onlyTasks
    ? undefined
    : TaskIdentifier.safeParse(
        number && teamKey ? `${teamKey}-${number}` : searched.toUpperCase(),
      ).data;
  const exact = useQuery({
    queryKey: ["tasks", "exact", me.id, ref],
    queryFn: async ({ signal }) => {
      if (!ref) return null;
      try {
        return await liveTasks.request(getTaskRoute, {
          params: { ref },
          signal,
        });
      } catch (error) {
        if (!isProblem(error, "not-found")) throw error;
        return null;
      }
    },
    enabled: ref !== undefined,
    ...uncached,
  });
  const search = useInfiniteQuery({
    queryKey: ["tasks", "search", me.id, searched],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      api.request(listTasksRoute, {
        query: {
          q: searched,
          comments: "true",
          limit: taskSearchLimit,
          ...(pageParam && { cursor: pageParam }),
        },
        signal,
      }),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
    enabled: searched !== "",
    ...uncached,
  });
  const current = query !== "" && searched === query;
  const waitingForExact = ref !== undefined && exact.isPending;
  const hit = exact.isError ? null : exact.data;
  const first =
    hit && (!number || (hit.identifier === ref && hit.archivedAt === null))
      ? hit
      : null;
  const tasks = new Map<string, ListedTask>();
  if (current) {
    for (const page of search.data?.pages ?? []) {
      for (const row of page.data) {
        if (row.id !== first?.id) tasks.set(row.id, row);
      }
    }
  }
  return {
    exact: current ? first : null,
    tasks: [...tasks.values()],
    hasMore: current && search.hasNextPage,
    loadMore: () => search.fetchNextPage({ cancelRefetch: false }),
    searching:
      query !== "" && (!current || search.isFetching || waitingForExact),
    error: current ? (search.error ?? exact.error) : null,
  };
}

function Marked({
  text,
  query,
  strike,
}: {
  text: string;
  query: string;
  strike?: boolean;
}) {
  let start = 0;
  return (
    <bdi
      className={`min-w-0 truncate [&>mark]:bg-transparent [&>mark]:font-semibold [&>mark]:text-accent-text ${strike ? "text-ink-muted line-through" : ""}`}
    >
      {splitAtMatches(text, query).map((part, index) => {
        const key = start;
        start += part.length;
        return index % 2 === 0 ? part : <mark key={key}>{part}</mark>;
      })}
    </bdi>
  );
}

export function CommandPalette({
  title = "Command menu",
  groups,
  views = [],
  outcomes = [],
  people = [],
  templates = [],
  teamKey,
  onOpenTask,
  onCloseAutoFocus,
}: {
  title?: string;
  groups: (online: boolean) => CommandGroup[];
  views?: Command[];
  outcomes?: Command[] | undefined;
  people?: Command[];
  templates?: Command[];
  teamKey?: ProjectKey | undefined;
  onOpenTask: (identifier: TaskIdentifier, commentId?: CommentId) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const online = useOnline();
  const compact = useSyncExternalStore(
    onCompactSearch,
    () => compactSearch.matches,
  );
  const usedKeyboard = useSyncExternalStore(onKeyboardUsed, () => keyboardUsed);
  const [{ online: wasOnline, commands }, setSnapshot] = useState(() => ({
    online,
    commands: groups(online),
  }));
  const refresh = useEffectEvent((next: boolean) => {
    if (wasOnline !== next)
      setSnapshot({ online: next, commands: groups(next) });
  });
  useEffect(() => refresh(online), [online]);
  const onlyTasks = commands.length === 0;
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string | number | null>();
  const inputRef = useRef<HTMLInputElement>(null);
  const lastPointer = useRef("");
  const listId = useId();
  const search = useTaskSearch(query.trim(), onlyTasks, teamKey);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const currentTeams = new Set(projects.map(({ id }) => id));
  const available = ({ teamIds }: Pick<Command, "teamIds">) =>
    teamIds === undefined || teamIds.some((id) => currentTeams.has(id));
  const tasks = search.exact ? [search.exact, ...search.tasks] : search.tasks;
  const statuses = useQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
  }).flatMap(({ data }) => data ?? []);

  const projectMatchesName =
    matchingCommands(
      [
        {
          label: "",
          commands: outcomes.map((command) => ({
            ...command,
            label: command.label.replace(/^Go to project: /, ""),
          })),
          searchOnly: true,
        },
      ],
      query,
      available,
    ).length > 0;
  const listed = [
    ...commands,
    { label: "Templates", commands: online ? templates : [] },
    { label: "Views", commands: views },
    {
      label: "Find a project",
      commands: outcomes,
      searchOnly: true,
      afterTasks: !projectMatchesName,
    },
  ];
  const directory = { label: "People and agents", afterTasks: true };
  if (query.trim()) listed.push({ ...directory, commands: people });
  const matches = matchingCommands(listed, query, available).map(
    ({ label, commands, afterTasks }) => ({
      label,
      afterTasks,
      options: commands.map(({ id, label: text, ...command }) => ({
        ...command,
        key: `${label}/${id}`,
        label: <Marked text={text} query={query} />,
      })),
    }),
  );
  const taskOption = (task: ListedTask): Option => ({
    key: `task-${task.id}`,
    icon: (
      <StatusDot status={statuses.find(({ id }) => id === task.statusId)} />
    ),
    label: (
      <>
        <span className="min-w-20 shrink-0 font-mono text-xs text-ink-muted">
          {task.identifier}
        </span>
        <Marked text={task.title} query={query} strike={!!task.duplicateOf} />
        {task.duplicateOf && (
          <span className="shrink-0 text-xs text-ink-muted">
            Duplicate of {task.duplicateOf}
          </span>
        )}
        {task.archivedAt !== null && (
          <span className="ml-auto shrink-0 text-xs text-ink-muted">
            Archived
          </span>
        )}
      </>
    ),
    excerpt: task.matchedComment?.excerpt ?? taskExcerpt(task, query),
    run: () => onOpenTask(task.identifier, task.matchedComment?.id),
  });
  const taskOptions = search.tasks.map(taskOption);
  if (search.hasMore) {
    taskOptions.push({
      key: "tasks-more",
      icon: null,
      label: "Show more tasks",
      run: () => {
        setChosen(search.tasks.length);
        void search.loadMore();
      },
    });
  }
  const shown: OptionGroup[] = [
    ...(search.exact
      ? [{ label: "Exact match", options: [taskOption(search.exact)] }]
      : []),
    ...matches.filter((group) => !group.afterTasks),
    ...(taskOptions.length ? [{ label: "Tasks", options: taskOptions }] : []),
    ...matches.filter((group) => group.afterTasks),
  ];
  const options = shown.flatMap((group) => group.options);
  const active =
    typeof chosen === "number"
      ? taskOptions[chosen]?.key
      : chosen === undefined
        ? options[0]?.key
        : chosen;
  const activeIndex = options.findIndex(({ key }) => key === active);
  const highlighted = useRef<Option | undefined>(undefined);
  useLayoutEffect(() => {
    const previous = highlighted.current;
    if (
      previous &&
      !available(previous) &&
      !options.some(({ key }) => key === previous.key)
    )
      setChosen(null);
    highlighted.current = options[activeIndex];
  });
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = activeIndex < 0 ? undefined : optionId(activeIndex);

  useEffect(() => {
    if (active && activeId)
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [active, activeId]);

  function move(step: 1 | -1) {
    if (options.length === 0) return;
    const from = activeIndex < 0 && step < 0 ? 0 : activeIndex;
    setChosen(
      options[(from + step + options.length) % options.length]?.key ?? null,
    );
  }

  const status = search.searching
    ? "Searching tasks…"
    : search.error !== null
      ? `Couldn't search tasks. ${problemMessage(search.error)}`
      : options.length === 0 && query.trim() !== ""
        ? "No results"
        : null;
  const find = commands
    .flatMap(({ commands }) => commands)
    .find(({ id }) => id === "find-comments");
  const notice =
    !online && !onlyTasks && search.error === null ? "You're offline." : status;

  let index = -1;
  return (
    <DialogContent
      title={title}
      titleHidden
      placement="command"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <input
        ref={inputRef}
        role="combobox"
        aria-label={title}
        aria-description={commandSearchScope}
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        placeholder={
          onlyTasks
            ? `${title}…`
            : compact
              ? "Search commands or tasks…"
              : "Commands or tasks by title, ID, description, or comment"
        }
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setChosen(undefined);
        }}
        onKeyDown={(event) => {
          if (composing(event.nativeEvent)) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            move(event.key === "ArrowDown" ? 1 : -1);
          } else if (event.key === "Enter") {
            event.preventDefault();
            options[activeIndex]?.run();
          } else if (!event.shiftKey && /^Page(Up|Down)$/.test(event.key)) {
            if (
              chosen === null ||
              event.ctrlKey ||
              event.metaKey ||
              event.altKey
            )
              return;
            const list = document.getElementById(listId);
            const next = pageOption(list, activeIndex, event.key);
            if (next === undefined) return;
            event.preventDefault();
            setChosen(options[next]?.key ?? null);
          }
        }}
        className="h-12 shrink-0 rounded-t-xl border-line border-b bg-transparent px-4 text-sm text-ink placeholder:text-ink-muted focus-visible:-outline-offset-2"
      />
      <div
        id={listId}
        role="listbox"
        aria-label={onlyTasks ? "Tasks" : "Commands and tasks"}
        className="min-h-0 overflow-x-hidden overflow-y-auto p-1.5 empty:p-0"
      >
        {shown.map((group) => (
          <fieldset
            key={group.label}
            className="m-0 max-w-full min-w-0 border-0 p-0"
          >
            <legend className="px-2 pt-2 pb-1 text-xs font-medium text-ink-muted">
              {group.label}
            </legend>
            {group.options.map((option) => {
              index += 1;
              return (
                <div
                  key={option.key}
                  id={optionId(index)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={option.key === active}
                  aria-description={option.shortcut ?? option.note}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    if (event.button === 0) {
                      inputRef.current?.focus({ preventScroll: true });
                      option.run();
                    }
                  }}
                  onMouseMove={(event) => {
                    const at = `${event.clientX},${event.clientY}`;
                    if (chosen === null || lastPointer.current === at) return;
                    lastPointer.current = at;
                    setChosen(option.key);
                  }}
                  className="relative flex min-h-9 any-pointer-coarse:min-h-11 cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-ink aria-selected:bg-tint aria-selected:before:absolute aria-selected:before:inset-y-1.5 aria-selected:before:left-0 aria-selected:before:w-0.5 aria-selected:before:rounded-full aria-selected:before:bg-primary"
                >
                  <span className="grid size-4.5 shrink-0 place-items-center text-ink-muted">
                    {option.icon}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      {option.label}
                    </div>
                    {option.excerpt && (
                      <div className="flex min-w-0 text-xs text-ink-muted sm:pl-22">
                        <Marked text={option.excerpt} query={query} />
                      </div>
                    )}
                    {option.note && (
                      <div
                        aria-hidden
                        className="truncate text-xs text-ink-muted"
                      >
                        {option.note}
                      </div>
                    )}
                  </div>
                  {option.shortcut && (
                    <kbd
                      aria-hidden
                      className={`ml-auto shrink-0 whitespace-nowrap text-xs text-ink-muted${usedKeyboard ? "" : " pointer-coarse:hidden"}`}
                    >
                      {option.shortcut}
                    </kbd>
                  )}
                </div>
              );
            })}
          </fieldset>
        ))}
      </div>
      <p
        role="status"
        className={
          notice === null
            ? "sr-only"
            : "shrink-0 border-line border-t px-4 py-3 text-[13px] text-ink-muted"
        }
      >
        {notice}
        {notice === "No results" && find && (
          <button type="button" className="ml-2 underline" onClick={find.run}>
            {find.label}
          </button>
        )}
      </p>
    </DialogContent>
  );
}
