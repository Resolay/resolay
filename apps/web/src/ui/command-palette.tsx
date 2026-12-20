import { listTasksRoute } from "@resolay/schema";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useState } from "react";
import { api, meQuery, projectsQuery, statusesQuery } from "../api.ts";
import {
  type CommandGroup,
  type CommandIcon,
  commandSearchTerms,
  matchingCommands,
} from "../commands.ts";
import { projectKeysOf } from "../my-tasks.ts";
import { composing } from "../shell-keys.ts";
import { DialogContent } from "./dialog.tsx";
import { splitHighlights } from "./highlight-matches.ts";
import { ProjectTile } from "./project-tile.tsx";
import { StatusDot } from "./status-dot.tsx";

export const taskSearchLimit = 10;

type Option = {
  key: string;
  label: ReactNode;
  icon: ReactNode;
  shortcut?: string | undefined;
  run: () => void;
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

function useTaskSearch(query: string) {
  const { data: me } = useSuspenseQuery(meQuery);
  const searched = useSettled(query, 200);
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
  return {
    tasks: current ? (search.data ?? []) : [],
    searching: query !== "" && (!current || search.isPending),
    error: current ? search.error : null,
  };
}

const commandPaths = {
  navigate: "M2.75 8h10.5m-4-4 4 4-4 4",
  create: "M8 3v10M3 8h10",
  settings: "M3 3v5m0 3v2M8 3v2m0 3v5m5-10v6m0 3v1M1.5 8h3m2-3h3m2 4h3",
};

function LeadingCommandIcon({
  icon = "settings",
}: {
  icon?: CommandIcon | undefined;
}) {
  if (typeof icon === "object")
    return <ProjectTile name={icon.projectName} compact />;
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-4 shrink-0 text-ink-muted"
    >
      <path
        d={commandPaths[icon]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function HighlightedLabel({
  text,
  terms,
}: {
  text: string;
  terms: readonly string[];
}) {
  return (
    <span className="min-w-0 truncate">
      {splitHighlights(text, terms).map(({ start, text, matched }) =>
        matched ? (
          <mark key={start} className="bg-tint font-semibold text-ink">
            {text}
          </mark>
        ) : (
          text
        ),
      )}
    </span>
  );
}

export function CommandPalette({
  groups,
  onOpenTask,
  onCloseAutoFocus,
}: {
  groups: () => CommandGroup[];
  onOpenTask: (identifier: string) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const [commands] = useState(groups);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const taskQuery = query.trim();
  const commandTerms = commandSearchTerms(query);
  const search = useTaskSearch(taskQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const statuses = useQueries({
    queries: projectKeysOf(search.tasks, projects).map(statusesQuery),
    combine: (results) => results.flatMap((result) => result.data ?? []),
  });

  const shown: OptionGroup[] = [
    ...matchingCommands(commands, query).map(({ label, commands }) => ({
      label,
      options: commands.map((command) => ({
        key: command.id,
        label: <HighlightedLabel text={command.label} terms={commandTerms} />,
        icon: <LeadingCommandIcon icon={command.icon} />,
        shortcut: command.shortcut,
        run: command.run,
      })),
    })),
    ...(search.tasks.length === 0
      ? []
      : [
          {
            label: "Tasks",
            options: search.tasks.map((task) => ({
              key: task.id,
              icon: (
                <StatusDot
                  status={statuses.find(
                    (status) => status.id === task.statusId,
                  )}
                  muted
                />
              ),
              label: (
                <>
                  <span className="w-20 shrink-0 font-mono text-xs text-ink-muted">
                    {task.identifier}
                  </span>
                  <HighlightedLabel text={task.title} terms={[taskQuery]} />
                </>
              ),
              run: () => onOpenTask(task.identifier),
            })),
          },
        ]),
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
      ? `Couldn't search tasks. ${search.error.message}`
      : options.length === 0
        ? "No results"
        : null;

  let index = -1;
  return (
    <DialogContent
      title="Command menu"
      titleHidden
      placement="command"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <input
        role="combobox"
        aria-label="Command menu"
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        spellCheck={false}
        placeholder="Type a command or search…"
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
        aria-label="Commands and tasks"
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
              const id = optionId(at);
              const shortcutId =
                option.shortcut === undefined ? undefined : `${id}-shortcut`;
              return (
                <div
                  key={option.key}
                  id={id}
                  role="option"
                  tabIndex={-1}
                  aria-describedby={shortcutId}
                  aria-selected={at === activeIndex}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    option.run();
                  }}
                  onMouseMove={() => setActive(at)}
                  className="relative flex h-9 cursor-default items-center gap-2 rounded-md px-2.5 text-[13px] text-ink aria-selected:bg-tint aria-selected:before:absolute aria-selected:before:inset-y-1.5 aria-selected:before:left-0 aria-selected:before:w-0.5 aria-selected:before:rounded-full aria-selected:before:bg-primary"
                >
                  {option.icon}
                  {option.label}
                  {option.shortcut === undefined ? null : (
                    <>
                      <kbd
                        aria-hidden
                        className="ml-auto shrink-0 rounded border border-line px-1.5 font-mono text-xs text-ink-muted"
                      >
                        {option.shortcut}
                      </kbd>
                      <span id={shortcutId} hidden>
                        Shortcut: {option.shortcut}
                      </span>
                    </>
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
