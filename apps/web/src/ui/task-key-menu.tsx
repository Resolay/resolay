import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  actorsQuery,
  labelsQuery,
  membersQuery,
  meQuery,
  offlineMessage,
  projectById,
  projectsQuery,
} from "../api.ts";
import { usePageCommands } from "../shell/command-host.tsx";
import type { TaskKey } from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import { eligibleActors } from "../team-actors.ts";
import { ActorChoices } from "./actor-picker.tsx";
import { Button } from "./button.tsx";
import { LabelChoices, toggledLabel } from "./label-choices.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { PriorityChoices } from "./priority.tsx";
import { StatusChoices } from "./status-dot.tsx";
import {
  type TaskChange,
  type TaskWrite,
  WriteProblem,
} from "./task-views.tsx";
import { rowLinkAt } from "./use-row-navigation.ts";
import { useTaskKeys } from "./use-task-keys.ts";
import { rowAt, type TaskSelection } from "./use-task-selection.ts";

type Choice = Exclude<TaskKey, "take"> | "due";

type Opened = {
  key: Choice;
  row?: TaskRowData;
  anchor: Element | null;
  from?: Element | null;
};

type Props = {
  groups: TaskGroup<TaskRowData>[];
  write: TaskWrite;
  selection: TaskSelection;
};

const focusInput = (input: HTMLInputElement | null) => input?.focus();

function DueChoices({ onChoose }: { onChoose: (day: string | null) => void }) {
  const [day, setDay] = useState("");
  return (
    <>
      <input
        ref={focusInput}
        type="date"
        aria-label="Due date"
        onChange={(event) => setDay(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && day) onChoose(day);
          if (event.key !== "Escape") event.stopPropagation();
        }}
        className="h-8 w-full rounded-md border border-field-boundary bg-surface px-2"
      />
      <MenuItem disabled={!day} onSelect={() => onChoose(day)}>
        Set due date
      </MenuItem>
      <MenuItem onSelect={() => onChoose(null)}>No due date</MenuItem>
    </>
  );
}

export function TaskKeyMenu({ groups, write, selection }: Props) {
  const bar = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const resized = new ResizeObserver(([entry]) => {
      const row = document.activeElement
        ?.closest("li")
        ?.getBoundingClientRect();
      const over = entry?.target.getBoundingClientRect();
      if (row && over && row.top < over.bottom && row.bottom > over.top)
        scrollBy(0, row.bottom - over.top + 4);
    });
    if (bar.current) resized.observe(bar.current);
    return () => resized.disconnect();
  }, []);
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const count = selection.rows.length;
  const all = groups.flatMap((group) => group.rows);
  const one = opened?.row;
  const rows = one
    ? [all.find(({ task }) => task.id === one.task.id) ?? one]
    : selection.rows;
  if (open && rows.length === 0) setOpen(false);
  const teams = projects.filter(({ id }) =>
    (count > 0 ? selection.rows : rows).some(
      ({ task }) => task.projectId === id,
    ),
  );
  const oneTeam = teams.length === 1;
  const openForSelected = (key: Choice) => {
    setOpened({ key, anchor: bar.current, from: document.activeElement });
    setOpen(true);
  };
  const actions = (
    [
      ["status", "Status", oneTeam],
      ["priority", "Priority", true],
      ["assignee", "Assignee", true],
      ["labels", "Labels", oneTeam],
      ["due", "Due date", true],
    ] as const
  ).map(([id, label, fit]) => ({
    id,
    label,
    command: `Change ${label.toLowerCase()}…`,
    on: write.available && fit,
    run: () => openForSelected(id),
  }));
  const offered = actions.filter(({ on }) => on);
  const archive = () => void selection.change(write, "archive");
  usePageCommands("Selected tasks", () =>
    count === 0 || !write.available
      ? []
      : [
          ...offered.map(({ id, command, run }) => ({
            id: `selected-${id}`,
            label: command,
            run,
          })),
          { id: "selected-archive", label: "Archive", run: archive },
        ],
  );
  useTaskKeys((key, event) => {
    if (count > 0 && key !== "take") {
      offered.find(({ id }) => id === key)?.run();
      return event.preventDefault();
    }
    const link = rowLinkAt(event.target);
    const row = rowAt(event.target, all);
    const team = row && projectById(projects, row.task.projectId);
    if (!link || !team || !write.available) return;
    if (row.task.archivedAt !== null) return;
    event.preventDefault();
    if (key !== "take") {
      link.scrollIntoView({ block: "nearest", inline: "nearest" });
      setOpened({ key, row, anchor: link.closest("li") });
      return setOpen(true);
    }
    const canTake = team.visibility === "public" || team.myRole !== null;
    if (canTake && row.task.assigneeId !== me.id)
      void write.change([row.task], { assigneeId: me.id });
  });
  const key = opened?.key;
  const members = useQueries({
    queries: teams.map((team) => ({
      ...membersQuery(team.key),
      enabled: open && key === "assignee",
    })),
  });
  const labels = useQuery({
    ...labelsQuery(teams[0]?.key ?? ("" as never)),
    enabled: open && key === "labels",
  });
  const actors = useQuery(actorsQuery);
  const eligible = teams.map(({ visibility }, index) => {
    const team = members[index]?.data?.map(({ actor }) => actor) ?? [];
    return eligibleActors(visibility, team, actors.data ?? [], me.id);
  });
  const fits = ({ id }: { id: string }) =>
    eligible.every((team) =>
      [...team.members, ...team.others].some((actor) => actor.id === id),
    );
  const onAll =
    labels.data
      ?.map(({ id }) => id)
      .filter((id) => rows.every(({ task }) => task.labelIds.includes(id))) ??
    [];
  const task = rows[0]?.task;
  const same = (field: "statusId" | "priority" | "assigneeId") =>
    rows.every((row) => row.task[field] === task?.[field]);
  const choose = async (body: TaskChange) => {
    if (typeof body !== "function") setOpen(false);
    const saved =
      one && task
        ? (await write.change([task], body)).size > 0
        : await selection.change(write, body);
    if (!saved) setOpen(false);
  };
  const place = opened?.anchor?.getBoundingClientRect();
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <div
        ref={bar}
        className={
          count > 0
            ? "sticky bottom-4 z-20 mx-auto max-w-full rounded-lg border border-line bg-surface p-1 text-[13px] shadow-lg"
            : "sr-only"
        }
      >
        {count > 0 && <WriteProblem write={write} />}
        <span aria-live="polite" className="px-2">
          {selection.ids && `${count || "No tasks"} selected`}
        </span>
        {count > 0 && (
          <>
            {actions.map(({ id, label, on, run }) => (
              <Button key={id} variant="ghost" disabled={!on} onClick={run}>
                {label}
              </Button>
            ))}
            <Button
              variant="ghost"
              disabled={!write.available}
              onClick={archive}
            >
              Archive
            </Button>
            <Button variant="ghost" onClick={selection.clear}>
              Clear selection
            </Button>
            <p className="px-2 text-ink-muted">
              {write.available
                ? !oneTeam && "Status and Labels need tasks of one team."
                : offlineMessage}
            </p>
          </>
        )}
      </div>
      <MenuTrigger
        hidden={!open}
        aria-label={key}
        className="fixed"
        style={{ left: place?.left, top: place?.top, height: place?.height }}
      />
      <MenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (opened?.from instanceof HTMLElement) opened.from.focus();
          if (task) write.followFocus(task);
        }}
      >
        {key === "status" ? (
          <StatusChoices
            statuses={rows[0]?.statusChoices ?? []}
            current={(same("statusId") && task?.statusId) || null}
            onChoose={(statusId) => choose({ statusId })}
          />
        ) : key === "priority" ? (
          <PriorityChoices
            current={same("priority") ? (task?.priority ?? null) : null}
            onChoose={(priority) => choose({ priority })}
          />
        ) : key === "due" ? (
          <DueChoices onChoose={(dueOn) => choose({ dueOn })} />
        ) : key === "labels" && labels.data ? (
          <LabelChoices
            labels={labels.data}
            selected={onAll}
            onToggle={(label) =>
              choose(({ labelIds }) => ({
                labelIds:
                  labelIds.includes(label.id) === onAll.includes(label.id)
                    ? toggledLabel(labelIds, label, labels.data)
                    : labelIds,
              }))
            }
          />
        ) : key === "assignee" &&
          actors.data &&
          members.every(({ data }) => data) ? (
          <ActorChoices
            actors={eligible[0]?.members.filter(fits) ?? []}
            others={eligible[0]?.others.filter(fits) ?? []}
            {...(same("assigneeId")
              ? { current: task?.assigneeId ?? null }
              : {})}
            emptyLabel="No assignee"
            onChoose={(assigneeId) => choose({ assigneeId })}
          />
        ) : (
          <MenuItem disabled>
            {[actors, labels, ...members].some(({ isError }) => isError)
              ? `Couldn't load ${key === "labels" ? "labels" : "people"}.`
              : `Loading ${key === "labels" ? "labels" : "people"}…`}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
