import type { Project, UpdateTask } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  actorsQuery,
  membersQuery,
  meQuery,
  projectById,
  projectsQuery,
} from "../api.ts";
import type { TaskKey } from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import { useTeamActors } from "../team-actors.ts";
import { ActorChoices } from "./actor-picker.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { PriorityChoices } from "./priority.tsx";
import { StatusChoices } from "./status-dot.tsx";
import type { TaskWrite } from "./task-views.tsx";
import { useTaskKeys } from "./use-task-keys.ts";

type Opened = {
  key: Exclude<TaskKey, "take" | "labels">;
  row: TaskRowData;
  team: Project;
  link: HTMLElement;
};

type Props = { groups: TaskGroup<TaskRowData>[]; write: TaskWrite };

export function TaskKeyMenu({ groups, write }: Props) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: projects } = useSuspenseQuery(projectsQuery);
  useTaskKeys((key, event) => {
    const link = (event.target as Element)
      .closest("li")
      ?.querySelector<HTMLAnchorElement>("a[data-row]");
    const row = groups
      .flatMap(({ rows }) => rows)
      .find(({ task }) => link?.pathname === `/tasks/${task.identifier}`);
    const team = row && projectById(projects, row.task.projectId);
    if (!link || !team || key === "labels" || !write.available) return;
    if (row.task.archivedAt !== null) return;
    event.preventDefault();
    if (key !== "take") {
      link.scrollIntoView({ block: "nearest", inline: "nearest" });
      return setOpened({ key, row, team, link });
    }
    const canTake = team.visibility === "public" || team.myRole !== null;
    if (canTake && row.task.assigneeId !== me.id)
      void write.change(row.task, { assigneeId: me.id });
  });
  const members = useQuery({
    ...membersQuery(opened?.team.key ?? ("" as Project["key"])),
    enabled: opened?.key === "assignee",
  });
  const actors = useQuery(actorsQuery);
  const people = useTeamActors(opened?.team ?? null, members.data ?? []);
  if (opened === null) return <Menu open={false} />;
  const { key, row, link } = opened;
  const { task, statusChoices } = row;
  const choose = (body: UpdateTask) => void write.change(task, body);
  const place = link.closest("li")?.getBoundingClientRect();
  return (
    <Menu open onOpenChange={() => setOpened(null)}>
      <MenuTrigger
        aria-label={key}
        className="fixed"
        style={{ left: place?.left, top: place?.bottom }}
      />
      <MenuContent
        align="start"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          write.followFocus(task);
        }}
      >
        {key === "status" ? (
          <StatusChoices
            statuses={statusChoices}
            current={task.statusId}
            onChoose={(statusId) => choose({ statusId })}
          />
        ) : key === "priority" ? (
          <PriorityChoices
            current={task.priority}
            onChoose={(priority) => choose({ priority })}
          />
        ) : members.data && actors.data ? (
          <ActorChoices
            actors={people.members}
            others={people.others}
            current={task.assigneeId}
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
