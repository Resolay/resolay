import {
  getTaskRoute,
  listTasksRoute,
  type ProjectId,
  type ProjectKey,
  type Task,
  TaskIdentifier,
} from "@resolay/schema";
import { createClient, isProblem } from "@resolay/sdk";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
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
  commentSearchHint,
  matchingCommands,
  splitAtMatches,
  taskExcerpt,
  taskSearchScope,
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
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const search = useQuery({
    queryKey: ["tasks", "search", me.id, searched],
    queryFn: async ({ signal }) =>
      (
        await api.request(listTasksRoute, {
          query: { q: searched, limit: taskSearchLimit },
          signal,
        })
      ).data,
    enabled: searched !== "",
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const current = query !== "" && searched === query;
  const waitingForExact = ref !== undefined && exact.isPending;
  const hit = exact.isError ? null : exact.data;
  const first =
    hit && (!number || (hit.identifier === ref && hit.archivedAt === null))
      ? hit
      : null;
  const text = search.data ?? [];
  return {
    exact: current ? first : null,
    tasks: current ? text.filter(({ id }) => id !== first?.id) : [],
    searching:
      query !== "" && (!current || search.isPending || waitingForExact),
    error: current ? (search.error ?? exact.error) : null,
  };
}

function Marked({ text, query }: { text: string; query: string }) {
  let start = 0;
  return (
    <bdi className="min-w-0 truncate [&>mark]:bg-transparent [&>mark]:font-semibold [&>mark]:text-accent-text">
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
  availableTeamIds,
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
  availableTeamIds: ProjectId[];
  views?: Command[];
  outcomes?: Command[] | undefined;
  people?: Command[];
  templates?: Command[];
  teamKey?: ProjectKey | undefined;
  onOpenTask: (identifier: TaskIdentifier) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const online = useOnline();
  const [{ online: wasOnline, commands: snapshot }, setSnapshot] = useState(
    () => ({
      online,
      commands: groups(online),
    }),
  );
  const refresh = useEffectEvent((next: boolean) => {
    if (wasOnline !== next)
      setSnapshot({ online: next, commands: groups(next) });
  });
  useEffect(() => refresh(online), [online]);
  const onlyTasks = snapshot.length === 0;
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const listId = useId();
  const search = useTaskSearch(query.trim(), onlyTasks, teamKey);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const currentTeams = useMemo(
    () => new Set(availableTeamIds),
    [availableTeamIds],
  );
  const commands = useMemo(
    () =>
      snapshot.map((group) => ({
        ...group,
        commands: group.commands.filter(
          ({ teamIds }) =>
            teamIds === undefined || teamIds.some((id) => currentTeams.has(id)),
        ),
      })),
    [currentTeams, snapshot],
  );
  const tasks = search.exact ? [search.exact, ...search.tasks] : search.tasks;
  const statuses = useQueries({
    queries: projectKeysOf(tasks, projects).map(statusesQuery),
  }).flatMap(({ data }) => data ?? []);

  const projectMatchesName =
    matchingCommands(
      [
        {
          label: "",
          commands: (outcomes ?? []).map((command) => ({
            ...command,
            label: command.label.replace(/^Go to project: /, ""),
          })),
          searchOnly: true,
        },
      ],
      query,
    ).length > 0;
  const listed = [
    ...commands,
    { label: "Templates", commands: online ? templates : [] },
    {
      label: "Views",
      commands: views.filter(
        ({ teamIds }) =>
          teamIds === undefined || teamIds.some((id) => currentTeams.has(id)),
      ),
    },
    {
      label: "Find a project",
      commands: (outcomes ?? []).filter(
        ({ teamIds }) =>
          teamIds === undefined || teamIds.some((id) => currentTeams.has(id)),
      ),
      searchOnly: true,
      afterTasks: !projectMatchesName,
    },
  ];
  const directory = { label: "People and agents", afterTasks: true };
  if (query.trim()) listed.push({ ...directory, commands: people });
  const matches = matchingCommands(listed, query).map(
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
  const taskOption = (task: Task): Option => ({
    key: `task-${task.id}`,
    icon: (
      <StatusDot status={statuses.find(({ id }) => id === task.statusId)} />
    ),
    label: (
      <>
        <span className="w-20 shrink-0 font-mono text-xs text-ink-muted">
          {task.identifier}
        </span>
        <Marked text={task.title} query={query} />
        {task.archivedAt !== null && (
          <span className="ml-auto shrink-0 text-xs text-ink-muted">
            Archived
          </span>
        )}
      </>
    ),
    excerpt: taskExcerpt(task, query),
    run: () => onOpenTask(task.identifier),
  });
  const shown: OptionGroup[] = [
    ...(search.exact
      ? [{ label: "Exact match", options: [taskOption(search.exact)] }]
      : []),
    ...matches.filter((group) => !group.afterTasks),
    ...(search.tasks.length === 0
      ? []
      : [{ label: "Tasks", options: search.tasks.map(taskOption) }]),
    ...matches.filter((group) => group.afterTasks),
  ];
  const options = shown.flatMap((group) => group.options);
  const active =
    chosen === undefined
      ? search.searching
        ? undefined
        : options[0]?.key
      : chosen;
  const activeIndex = options.findIndex(({ key }) => key === active);
  useLayoutEffect(() => {
    if (chosen === undefined && !search.searching && options.length)
      setChosen(options[0]?.key ?? null);
    else if (chosen !== undefined && chosen !== null && activeIndex < 0)
      setChosen(null);
  }, [activeIndex, chosen, options, search.searching]);
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = activeIndex < 0 ? undefined : optionId(activeIndex);

  useEffect(() => {
    if (activeId !== undefined) {
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeId]);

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
        role="combobox"
        aria-label={title}
        aria-description={taskSearchScope}
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        placeholder={
          onlyTasks
            ? `${title}…`
            : "Commands or tasks by title, ID, or description"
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
            if (event.ctrlKey || event.metaKey || event.altKey) return;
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
        className="min-h-0 overflow-y-auto p-1.5 empty:p-0"
      >
        {shown.map((group) => (
          <fieldset key={group.label} className="m-0 min-w-0 border-0 p-0">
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
                    if (event.button === 0) option.run();
                  }}
                  onMouseMove={() => setChosen(option.key)}
                  className="relative flex min-h-9 cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-ink aria-selected:bg-tint aria-selected:before:absolute aria-selected:before:inset-y-1.5 aria-selected:before:left-0 aria-selected:before:w-0.5 aria-selected:before:rounded-full aria-selected:before:bg-primary"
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
                    <kbd aria-hidden className="ml-auto text-xs text-ink-muted">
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
        {notice === "No results" &&
          (find ? (
            <button type="button" className="ml-2 underline" onClick={find.run}>
              {find.label}
            </button>
          ) : (
            ` · ${commentSearchHint}`
          ))}
      </p>
    </DialogContent>
  );
}
