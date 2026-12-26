import type { Project, UpdateTask } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  actorsQuery,
  membersQuery,
  meQuery,
  offlineMessage,
  projectById,
  projectsQuery,
} from "../api.ts";
import type { TaskKey } from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import { useTeamActors } from "../team-actors.ts";
import { ActorChoices } from "./actor-picker.tsx";
import { Button } from "./button.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { PriorityChoices } from "./priority.tsx";
import { StatusChoices } from "./status-dot.tsx";
import { type TaskWrite, WriteProblem } from "./task-views.tsx";
import { rowLinkAt } from "./use-row-navigation.ts";
import { useTaskKeys } from "./use-task-keys.ts";
import { rowAt, type TaskSelection } from "./use-task-selection.ts";

type Opened = {
  key: Exclude<TaskKey, "take" | "labels">;
  row?: TaskRowData;
  team: Project | null;
  anchor: Element | null;
  from?: Element | null;
};

type Props = {
  groups: TaskGroup<TaskRowData>[];
  write: TaskWrite;
  selection: TaskSelection;
};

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
  const rows = opened?.row ? [opened.row] : selection.rows;
  if (open && rows.length === 0) setOpen(false);
  const oneTeam =
    new Set(selection.rows.map(({ task }) => task.projectId)).size === 1;
  const openForSelected = (key: "status" | "priority") => {
    if (!write.available || (key === "status" && !oneTeam)) return;
    const from = document.activeElement;
    setOpened({ key, team: null, anchor: bar.current, from });
    setOpen(true);
  };
  useTaskKeys((key, event) => {
    if (count > 0 && key !== "take") {
      if (key === "status" || key === "priority") openForSelected(key);
      return event.preventDefault();
    }
    const link = rowLinkAt(event.target);
    const all = groups.flatMap(({ rows }) => rows);
    const row = rowAt(event.target, all);
    const team = row && projectById(projects, row.task.projectId);
    if (!link || !team || key === "labels" || !write.available) return;
    if (row.task.archivedAt !== null) return;
    event.preventDefault();
    if (key !== "take") {
      link.scrollIntoView({ block: "nearest", inline: "nearest" });
      setOpened({ key, row, team, anchor: link.closest("li") });
      return setOpen(true);
    }
    const canTake = team.visibility === "public" || team.myRole !== null;
    if (canTake && row.task.assigneeId !== me.id)
      void write.change([row.task], { assigneeId: me.id });
  });
  const members = useQuery({
    ...membersQuery(opened?.team?.key ?? ("" as Project["key"])),
    enabled: opened?.key === "assignee",
  });
  const actors = useQuery(actorsQuery);
  const people = useTeamActors(opened?.team ?? null, members.data ?? []);
  const actions: [string, boolean, () => void][] = [
    ["Status", oneTeam, () => openForSelected("status")],
    ["Priority", true, () => openForSelected("priority")],
    ["Archive", true, () => void selection.change(write, "archive")],
  ];
  const key = opened?.key;
  const task = rows[0]?.task;
  const same = (field: "statusId" | "priority") =>
    rows.every((row) => row.task[field] === task?.[field]);
  const choose = (body: UpdateTask) =>
    void (opened?.row
      ? write.change([opened.row.task], body)
      : selection.change(write, body));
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
            {actions.map(([label, offered, run]) => (
              <Button
                key={label}
                variant="ghost"
                disabled={!write.available || !offered}
                onClick={run}
              >
                {label}
              </Button>
            ))}
            <Button variant="ghost" onClick={selection.clear}>
              Clear selection
            </Button>
            <p className="px-2 text-ink-muted">
              {write.available
                ? !oneTeam && "Status needs tasks of one team."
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
        ) : members.data && actors.data ? (
          <ActorChoices
            actors={people.members}
            others={people.others}
            current={task?.assigneeId ?? null}
            emptyLabel="No assignee"
            onChoose={(assigneeId) => choose({ assigneeId })}
          />
        ) : (
          <MenuItem disabled>
            {members.isError || actors.isError
              ? "Couldn't load people."
              : "Loading people…"}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}
