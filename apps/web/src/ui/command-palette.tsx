import {
  getTaskRoute,
  listTasksRoute,
  type ProjectKey,
  TaskIdentifier,
} from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useState } from "react";
import { api, meQuery, projectsQuery, statusesQuery } from "../api.ts";
import {
  type Command,
  type CommandGroup,
  matchingCommands,
  splitAtMatches,
} from "../commands.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { problemMessage } from "../problem-message.ts";
import { composing } from "../shell-keys.ts";
import { DialogContent } from "./dialog.tsx";
import { StatusDot } from "./status-dot.tsx";

export const taskSearchLimit = 10;

type Option = Omit<Command, "id" | "label"> & { key: string; label: ReactNode };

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
        return await api.request(getTaskRoute, { params: { ref }, signal });
      } catch (error) {
        if (!isProblem(error, "not-found")) throw error;
        return null;
      }
    },
    enabled: ref !== undefined,
    retry: false,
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
  const hit = exact.data;
  const first =
    hit && (!number || (hit.identifier === ref && hit.archivedAt === null))
      ? hit
      : null;
  const text = search.data ?? [];
  return {
    hasExact: current && first !== null,
    tasks:
      current && !waitingForExact
        ? first
          ? [first, ...text.filter(({ id }) => id !== first.id)]
          : text
        : [],
    searching:
      query !== "" && (!current || search.isPending || waitingForExact),
    error: current ? (search.error ?? exact.error) : null,
  };
}

function Marked({ text, query }: { text: string; query: string }) {
  let start = 0;
  return (
    <span className="min-w-0 truncate [&>mark]:bg-transparent [&>mark]:font-semibold [&>mark]:text-accent-text">
      {splitAtMatches(text, query).map((part, index) => {
        const key = start;
        start += part.length;
        return index % 2 === 0 ? part : <mark key={key}>{part}</mark>;
      })}
    </span>
  );
}

export function CommandPalette({
  title = "Command menu",
  groups,
  views = [],
  teamKey,
  onOpenTask,
  onCloseAutoFocus,
}: {
  title?: string;
  groups: () => CommandGroup[];
  views?: Command[];
  teamKey?: ProjectKey | undefined;
  onOpenTask: (identifier: TaskIdentifier) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [commands] = useState(groups);
  const onlyTasks = commands.length === 0;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const search = useTaskSearch(query.trim(), onlyTasks, teamKey);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useQueries({
    queries: projectKeysOf(search.tasks, projects).map(statusesQuery),
  }).flatMap(({ data }) => data ?? []);

  const listed = [...commands, { label: "Views", commands: views }];
  const matches = matchingCommands(listed, query).map(
    ({ label, commands, afterTasks }) => ({
      label,
      afterTasks,
      options: commands.map(({ id, label, ...command }) => ({
        ...command,
        key: id,
        label: <Marked text={label} query={query} />,
      })),
    }),
  );
  const beforeTasks = matches.filter((group) => !group.afterTasks);
  const shown: OptionGroup[] = [
    ...(search.hasExact ? [] : beforeTasks),
    ...(search.tasks.length === 0
      ? []
      : [
          {
            label: "Tasks",
            options: search.tasks.map((task) => ({
              key: task.id,
              icon: (
                <StatusDot
                  status={statuses.find(({ id }) => id === task.statusId)}
                />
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
              run: () => onOpenTask(task.identifier),
            })),
          },
        ]),
    ...(search.hasExact ? beforeTasks : []),
    ...matches.filter((group) => group.afterTasks),
  ];
  const options = shown.flatMap((group) => group.options);
  const activeIndex = Math.min(active, options.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = activeIndex < 0 ? undefined : optionId(activeIndex);

  useEffect(() => {
    if (activeId !== undefined) {
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
    }
  }, [activeId]);

  function move(step: 1 | -1) {
    if (options.length === 0) return;
    setActive((activeIndex + step + options.length) % options.length);
  }

  const status = search.searching
    ? "Searching tasks…"
    : search.error !== null
      ? `Couldn't search tasks. ${problemMessage(search.error)}`
      : options.length === 0 && query.trim() !== ""
        ? "No results"
        : null;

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
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        placeholder={onlyTasks ? `${title}…` : "Type a command or search…"}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={(event) => {
          if (composing(event.nativeEvent)) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            move(event.key === "ArrowDown" ? 1 : -1);
          } else if (event.key === "Enter") {
            event.preventDefault();
            options[activeIndex]?.run();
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
              const at = index;
              return (
                <div
                  key={option.key}
                  id={optionId(at)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={at === activeIndex}
                  aria-description={option.shortcut}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    if (event.button === 0) option.run();
                  }}
                  onMouseMove={() => setActive(at)}
                  className="relative flex h-9 cursor-default items-center gap-2 rounded-md px-2.5 text-[13px] text-ink aria-selected:bg-tint aria-selected:before:absolute aria-selected:before:inset-y-1.5 aria-selected:before:left-0 aria-selected:before:w-0.5 aria-selected:before:rounded-full aria-selected:before:bg-primary"
                >
                  <span className="grid size-4.5 shrink-0 place-items-center text-ink-muted">
                    {option.icon}
                  </span>
                  {option.label}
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
          status === null
            ? "sr-only"
            : "shrink-0 border-line border-t px-4 py-3 text-[13px] text-ink-muted"
        }
      >
        {status}
      </p>
    </DialogContent>
  );
}
