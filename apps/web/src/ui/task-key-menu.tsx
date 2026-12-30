import type {
  ActorId,
  Label,
  LabelId,
  ListedTask,
  Project,
  UpdateTask,
} from "@resolay/schema";
import { useQueries, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Popover } from "radix-ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  actorsQuery,
  labelsQuery,
  membersQuery,
  meQuery,
  outcomeQuery,
  outcomesQuery,
  projectById,
  projectsQuery,
} from "../api.ts";
import { shownName } from "../names.ts";
import { HandoffForm, MoveTaskForm } from "../screens/task.tsx";
import { useCommandHost, usePageCommands } from "../shell/command-host.tsx";
import type { CopyKey, TaskKey } from "../shell-keys.ts";
import type { TaskGroup, TaskRowData } from "../task-list.ts";
import { becomesOwner, eligibleActors, mayOwn } from "../team-actors.ts";
import { ActorChoices } from "./actor-picker.tsx";
import { Button } from "./button.tsx";
import { Dialog } from "./dialog.tsx";
import { LabelChoices, toggledLabel } from "./label-choices.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  menuSurface,
} from "./menu.tsx";
import { preserveOverlayFocus, trackOverlayFocus } from "./overlay-focus.ts";
import { PriorityChoices } from "./priority.tsx";
import { commandShortcut } from "./shortcut-help.tsx";
import { StatusChoices } from "./status-dot.tsx";
import { taskCopyCommands } from "./task-copy.ts";
import {
  type TaskChange,
  type TaskWrite,
  WriteProblem,
} from "./task-views.tsx";
import { rowLinkAt } from "./use-row-navigation.ts";
import { useTaskKeys } from "./use-task-keys.ts";
import { rowAt, type TaskSelection } from "./use-task-selection.ts";

type Choice = Exclude<TaskKey, "take" | "comment" | CopyKey>;

type Opened = {
  key: Choice;
  row?: TaskRowData | undefined;
  anchor: Element | null;
  from?: Element | null;
  closed?: boolean;
  draft?: UpdateTask | undefined;
  move?: { tasks: ListedTask[]; targets: Project[] } | undefined;
};

type Props = {
  groups: TaskGroup<TaskRowData>[];
  write: TaskWrite;
  selection: TaskSelection;
};

type Waiting = { ids: Set<string>; label: Label; on: boolean };

function DueChoices({
  initial,
  onChoose,
}: {
  initial: string | null | undefined;
  onChoose: (day: string | null) => void;
}) {
  const [day, setDay] = useState(initial ?? "");
  return (
    <form
      className="grid gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        onChoose(day);
      }}
    >
      {initial === undefined && <span>Mixed</span>}
      <input
        type="date"
        aria-label="Due date"
        aria-description={initial === undefined ? "Mixed" : undefined}
        value={day}
        onChange={(event) => setDay(event.target.value)}
        className="h-8 rounded-md border border-field-boundary bg-surface px-2"
      />
      <Button type="submit" variant="ghost" disabled={!day}>
        Set due date
      </Button>
      <Button variant="ghost" onClick={() => onChoose(null)}>
        No due date
      </Button>
    </form>
  );
}

function MoveWarnings({
  tasks,
  target,
  person,
}: {
  tasks: ListedTask[];
  target: Project;
  person: ActorId;
}) {
  const moving = tasks.filter(({ projectId }) => projectId !== target.id);
  const members = useQuery(membersQuery(target.key));
  const outcomes = useQueries({
    queries: [
      ...new Set(moving.flatMap(({ outcomeId }) => outcomeId ?? [])),
    ].map((id) => outcomeQuery(person, id)),
  });
  const leaves = outcomes.some(
    ({ data, isError }) =>
      !isError && data && !data.teams.some(({ id }) => id === target.id),
  );
  const clears =
    !members.isError &&
    members.data &&
    moving.some((task) =>
      [task.assigneeId, task.delegateId].some(
        (id) => id && !members.data?.some(({ actor }) => actor.id === id),
      ),
    );
  return (
    <p role="status" className="text-ink-muted empty:hidden">
      {moving.some(({ labelIds }) => labelIds.length) &&
        "Labels from the old teams come off. "}
      {leaves && "Some tasks leave their project. "}
      {clears && "Assignees and delegates outside the new team are cleared. "}
      {moving.some(({ childCounts }) =>
        Object.values(childCounts).some(Boolean),
      ) &&
        "Active sub-tasks move with their parent when all are in the parent’s team."}
    </p>
  );
}

export function TaskKeyMenu({ groups, write, selection }: Props) {
  const { workspace } = write;
  const { announce, reportRefusal } = useCommandHost();
  const bar = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const submitted = useRef<Opened["move"]>(undefined);
  const [opened, setOpened] = useState<Opened | null>(null);
  const retry = useRef(new WeakMap<ReadonlySet<string>, UpdateTask>());
  const key = opened?.closed ? undefined : opened?.key;
  const open = key !== undefined && key !== "move";
  const close = () =>
    setOpened((now) =>
      now && now === opened ? { ...now, closed: true, draft: undefined } : now,
    );
  const trigger = open && opened?.from === opened?.anchor ? opened?.from : null;
  useLayoutEffect(() => {
    trigger?.setAttribute("aria-expanded", "true");
    return () => trigger?.setAttribute("aria-expanded", "false");
  }, [trigger]);
  useLayoutEffect(() => {
    if (trigger?.isConnected === false) close();
  });
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  useEffect(() => {
    const resized = new ResizeObserver(([entry]) => {
      const row = document.activeElement
        ?.closest("li")
        ?.getBoundingClientRect();
      const over = entry?.target.getBoundingClientRect();
      if (spacer.current && over)
        spacer.current.style.height = `${over.height}px`;
      if (row && over && row.top < over.bottom && row.bottom > over.top)
        scrollBy(0, row.bottom - over.top + 4);
    });
    if (bar.current) resized.observe(bar.current);
    return () => resized.disconnect();
  }, []);
  const { data: me } = useSuspenseQuery(meQuery);
  const { data: knownProjects } = useSuspenseQuery(projectsQuery);
  const projects = workspace?.teams ?? knownProjects;
  const ownerFor: Parameters<TaskWrite["change"]>[2] = (task, to) =>
    becomesOwner(task, projectById(projects, task.projectId), me.id, to)
      ? { assigneeId: me.id }
      : null;
  const count = selection.rows.length;
  const all = groups.flatMap((group) => group.rows);
  const one = opened?.row;
  const rows = one
    ? [all.find(({ task }) => task.id === one.task.id) ?? one]
    : selection.rows;
  if (open && rows.length === 0) close();
  const teams = projects.filter(({ id }) =>
    (count > 0 ? selection.rows : rows).some(
      ({ task }) => task.projectId === id,
    ),
  );
  const oneTeam = teams.length === 1;
  const targets = projects.filter((team) =>
    selection.rows.some(({ task }) => task.projectId !== team.id),
  );
  const openForSelected = (key: Choice, from = document.activeElement) => {
    if (workspace && !oneTeam && key !== "priority" && key !== "due")
      return reportRefusal("Select tasks from one team.");
    const ids = key === "delegate" ? selection.ids : null;
    const draft = ids ? retry.current.get(ids) : undefined;
    if (ids) retry.current.delete(ids);
    const row = ids?.size === 1 ? selection.rows[0] : undefined;
    const tasks = selection.rows.map(({ task }) => task);
    const move = key === "move" ? { tasks, targets } : undefined;
    const anchor = bar.current;
    setOpened({ key, anchor, from, draft, row, move });
  };
  const selected = selection.rows.map(({ task }) => task);
  const take = () => {
    if (
      write.available &&
      selected.some(({ assigneeId }) => assigneeId !== me.id)
    )
      void selection.change(write, { assigneeId: me.id });
  };
  const copies = (tasks: ListedTask[]) =>
    taskCopyCommands(tasks, (message) => announce(message, true));
  usePageCommands("Task", (opener) => {
    const row = rowAt(opener, all);
    return count === 0 && row ? copies([row.task]) : [];
  });
  const actions = (
    [
      ["status", "Status", oneTeam],
      ["priority", "Priority", true],
      ["assignee", "Assignee", true],
      ["labels", "Labels", oneTeam],
      ["due", "Due date", true],
      ["project", "Project", true],
      ["delegate", "Delegate to…", true],
      ["move", "Move to team…", targets.length > 0],
    ] as const
  ).map(([id, label, fit]) => ({
    id,
    label,
    command: label.endsWith("…") ? label : `Change ${label.toLowerCase()}…`,
    on: write.available && (fit || (!!workspace && !oneTeam)),
    onPhoneBar: id === "status" || id === "due",
    run: (from?: Element | null) => openForSelected(id, from),
  }));
  const offered = actions.filter(({ on }) => on);
  const archive = () => void selection.change(write, "archive");
  usePageCommands("Selected tasks", () =>
    count === 0
      ? []
      : [
          ...offered.map(({ id, command, run }) => ({
            id: `selected-${id}`,
            label: command,
            ...commandShortcut(id),
            run,
          })),
          {
            id: "selected-take",
            label: "Assign to me",
            ...commandShortcut("take"),
            run: take,
          },
          { id: "selected-archive", label: "Archive", run: archive },
          ...copies(selected),
        ],
  );
  useTaskKeys((key, event) => {
    if (key === "comment") return;
    const row = rowAt(event.target, all);
    const copy = copies(count > 0 ? selected : row ? [row.task] : []).find(
      ({ id }) => id === key,
    );
    if (copy) {
      event.preventDefault();
      return void copy.run();
    }
    if (key === "copyIdentifier" || key === "copyLink" || key === "copyBranch")
      return;
    if (count > 0) {
      if (key === "take") take();
      else offered.find(({ id }) => id === key)?.run();
      return event.preventDefault();
    }
    const link = rowLinkAt(event.target);
    const team = row && projectById(projects, row.task.projectId);
    if (!link || !team || !write.available) return;
    if (row.task.archivedAt !== null) return;
    event.preventDefault();
    if (key === "move") {
      const targets = projects.filter(({ id }) => id !== team.id);
      if (targets.length)
        setOpened({
          key,
          row,
          anchor: link,
          from: link,
          move: { tasks: [row.task], targets },
        });
      return;
    }
    if (key !== "take") {
      link.scrollIntoView({ block: "nearest", inline: "nearest" });
      const from = key === "due" ? document.activeElement : link;
      return setOpened({ key, row, anchor: link.closest("li"), from });
    }
    if (mayOwn(team) && row.task.assigneeId !== me.id)
      void write.change([row.task], { assigneeId: me.id });
  });
  const outcomes = useQuery({
    ...outcomesQuery(me.id),
    enabled: key === "project",
  });
  const assignable = key === "assignee" || key === "delegate" ? teams : [];
  const members = useQueries({
    queries: assignable.map((team) => membersQuery(team.key)),
  });
  const labels = useQuery({
    ...labelsQuery(teams[0]?.key ?? ("" as never)),
    enabled: key === "labels",
  });
  const actors = useQuery(actorsQuery);
  const eligible = assignable.map(({ visibility }, index) => {
    const team = members[index]?.data?.map(({ actor }) => actor) ?? [];
    return eligibleActors(visibility, team, actors.data ?? [], me.id);
  });
  const fits = ({ id }: { id: string }) =>
    eligible.every((team) =>
      [...team.members, ...team.others].some((actor) => actor.id === id),
    );
  const isPublic = assignable.some((t) => t.visibility === "public");
  const delegable = eligibleActors(
    isPublic ? "public" : "private",
    eligible.flatMap((team) => team.members),
    actors.data ?? [],
    me.id,
  );
  const hasAgent = delegable.members.some((a) => a.kind === "agent");
  const accepts = ({ projectId }: TaskRowData["task"], to: string) =>
    !to ||
    eligible.some(
      ({ members, others }, index) =>
        assignable[index]?.id === projectId &&
        [...members, ...others].some((actor) => actor.id === to),
    );
  const canDelegate = ({ id }: { id: ActorId }) =>
    rows.some(
      ({ task: t }) =>
        id !== t.assigneeId && id !== t.delegateId && accepts(t, id),
    );
  const peopleReady = Boolean(actors.data && members.every(({ data }) => data));
  const withLabel = (ids: LabelId[], { label, on }: Waiting) =>
    ids.includes(label.id) === on
      ? ids
      : toggledLabel(ids, label, labels.data ?? []);
  const shown = (key === "labels" ? rows : []).map(({ task }) =>
    waiting
      .filter(({ ids }) => ids.has(task.id))
      .reduce(withLabel, task.labelIds),
  );
  const onAll =
    shown[0]?.filter((id) => shown.every((ids) => ids.includes(id))) ?? [];
  const task = rows[0]?.task;
  const same = (field: "statusId" | "priority" | "assigneeId" | "dueOn") =>
    rows.every((row) => row.task[field] === task?.[field]);
  write.pick = (k, row, el) => setOpened({ key: k, row, anchor: el, from: el });
  const choose = async (body: TaskChange) => {
    if (typeof body !== "function") close();
    if (
      one &&
      typeof body === "object" &&
      (("statusId" in body && body.statusId === task?.statusId) ||
        ("priority" in body && body.priority === task?.priority))
    )
      return true;
    const refused =
      one && task
        ? (await write.change([task], body)).size === 0
        : await selection.change(
            { ...write, change: (some) => write.change(some, body, ownerFor) },
            body,
          );
    if (refused) close();
    if (
      refused instanceof Set &&
      typeof body === "object" &&
      "delegateId" in body
    )
      retry.current.set(refused, body);
    return !refused;
  };
  const chooseLabel = async (label: Label) => {
    const ids = new Set<string>(rows.map(({ task }) => task.id));
    const choice = { ids, label, on: !onAll.includes(label.id) };
    setWaiting((before) => [...before, choice]);
    await choose(({ labelIds }) => {
      const next = withLabel(labelIds, choice);
      return next === labelIds ? null : { labelIds: next };
    });
    setWaiting((before) => before.filter((each) => each !== choice));
  };
  const move = opened?.move;
  const place = open ? opened?.anchor?.getBoundingClientRect() : undefined;
  const returnFocus = (event: Event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const moved = Boolean(move && submitted.current === move);
    if (
      !moved &&
      opened?.from instanceof HTMLElement &&
      opened.from.isConnected
    )
      opened.from.focus({ preventScroll: true });
    const focused = move?.tasks[0] ?? task;
    if (focused) write.followFocus(focused, moved);
  };
  return (
    <Menu
      open={open && key !== "due" && !(key === "delegate" && peopleReady)}
      onOpenChange={close}
    >
      <div
        ref={bar}
        className={
          count > 0
            ? "sticky bottom-4 z-20 mx-auto max-w-full rounded-lg border border-line bg-surface p-1 text-[13px] shadow-lg any-pointer-coarse:[&_button]:h-11 max-md:any-pointer-coarse:fixed max-md:any-pointer-coarse:inset-x-0 max-md:any-pointer-coarse:bottom-0 max-md:any-pointer-coarse:rounded-none max-md:any-pointer-coarse:pb-[max(0.25rem,env(safe-area-inset-bottom))]"
            : "sr-only"
        }
      >
        {count > 0 && <WriteProblem write={write} />}
        <span aria-live="polite" className="px-2">
          {selection.ids && `${count || "No tasks"} selected`}
        </span>
        {count > 0 && (
          <>
            <Button variant="ghost" onClick={selection.selectAll}>
              Select all
            </Button>
            {actions.map(({ id, label, on, onPhoneBar, run }) => (
              <Button
                key={id}
                variant="ghost"
                className={
                  onPhoneBar ? undefined : "max-md:any-pointer-coarse:hidden"
                }
                disabled={!on}
                onClick={() => run()}
              >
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
            <Menu modal={false}>
              <span className="hidden max-md:any-pointer-coarse:contents">
                <MenuTrigger asChild>
                  <Button ref={more} variant="ghost">
                    More actions
                  </Button>
                </MenuTrigger>
              </span>
              <MenuContent align="end" className="[&_[role=menuitem]]:h-11">
                {actions
                  .filter(({ onPhoneBar }) => !onPhoneBar)
                  .map(({ id, label, on, run }) => (
                    <MenuItem
                      key={id}
                      disabled={!on}
                      onSelect={() => run(more.current)}
                    >
                      {label}
                    </MenuItem>
                  ))}
              </MenuContent>
            </Menu>
            <Button variant="ghost" onClick={selection.clear}>
              Clear selection
            </Button>
            <p className="px-2 text-ink-muted">
              {write.available
                ? !oneTeam &&
                  !workspace &&
                  "Status and Labels need tasks of one team."
                : "You're offline"}
            </p>
          </>
        )}
      </div>
      <div
        ref={spacer}
        aria-hidden
        className={count ? "hidden max-md:any-pointer-coarse:block" : "hidden"}
      />
      <MenuTrigger
        hidden={!open}
        aria-label={opened?.from?.getAttribute("aria-label") ?? key}
        className="fixed"
        style={{
          left: place?.left,
          top: place?.top,
          height: place?.height,
          width: place?.width,
        }}
      />
      <MenuContent align="start" onCloseAutoFocus={returnFocus}>
        {key === "status" ? (
          <StatusChoices
            statuses={rows[0]?.statusChoices ?? []}
            current={(same("statusId") && task?.statusId) || null}
            onChoose={(statusId) => choose({ statusId })}
          />
        ) : key === "project" ? (
          <>
            <MenuItem onSelect={() => choose({ outcomeId: null })}>
              No project
            </MenuItem>
            {!outcomes.isFetching &&
              !outcomes.isError &&
              outcomes.data
                ?.filter(({ teams }) =>
                  rows.every(({ task }) =>
                    teams.some(({ id }) => id === task.projectId),
                  ),
                )
                .map(({ id, name }) => (
                  <MenuItem key={id} onSelect={() => choose({ outcomeId: id })}>
                    {name}
                  </MenuItem>
                ))}
          </>
        ) : key === "priority" ? (
          <PriorityChoices
            current={same("priority") ? (task?.priority ?? null) : null}
            onChoose={(priority) => choose({ priority })}
          />
        ) : key === "labels" && labels.data ? (
          <LabelChoices
            labels={labels.data}
            selected={onAll}
            mixed={shown.flat().filter((id) => !onAll.includes(id))}
            onToggle={chooseLabel}
          />
        ) : key === "assignee" && peopleReady ? (
          <ActorChoices
            groupAgents
            actors={eligible[0]?.members.filter(fits) ?? []}
            others={eligible[0]?.others.filter(fits) ?? []}
            {...(same("assigneeId")
              ? { current: task?.assigneeId ?? null }
              : {})}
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
      <Dialog open={key === "delegate" && peopleReady} onOpenChange={close}>
        {key === "delegate" && peopleReady ? (
          <HandoffForm
            title="Delegate to…"
            task={one?.task}
            reopenTo={one?.statusChoices.find(({ type }) => type === "started")}
            slot={
              one && opened?.anchor !== bar.current
                ? `${one.task.id}/to`
                : undefined
            }
            initialDraft={opened?.draft}
            many={rows.length > 1}
            total={rows.length}
            owned={(to) =>
              rows.filter(({ task: t }) => ownerFor(t, to) && accepts(t, to))
                .length
            }
            candidates={{
              members: delegable.members.filter(canDelegate),
              others: delegable.others.filter(canDelegate),
            }}
            isPublic={isPublic}
            teamWithoutAgents={oneTeam && !hasAgent ? teams[0] : undefined}
            mentions={{
              people: [...delegable.members, ...delegable.others].map((a) => ({
                handle: a.handle,
                name: a.displayName,
              })),
              tasks: all.map((r) => r.task),
              projectKeys: projects.map((p) => p.key),
              personName: (h) => {
                const found = actors.data?.find(
                  (a) => a.handle === h.toLowerCase(),
                );
                return found && shownName(found);
              },
            }}
            onSend={choose}
            onRetry={(change) => {
              const { ids } = selection;
              if (ids && change) retry.current.set(ids, change);
              else if (ids) retry.current.delete(ids);
            }}
            onDone={close}
            onCloseAutoFocus={returnFocus}
          />
        ) : null}
      </Dialog>
      <Dialog open={key === "move"} onOpenChange={close}>
        {key === "move" && move && (
          <MoveTaskForm
            title={`Move ${move.tasks.length > 1 ? `${move.tasks.length} tasks` : move.tasks[0]?.identifier}`}
            description="Tasks that move get new numbers. Their old identifiers still open them."
            targets={move.targets}
            warning={(_, target) =>
              target && (
                <MoveWarnings
                  tasks={move.tasks}
                  target={target}
                  person={me.id}
                />
              )
            }
            disabled={!write.available}
            onMove={async (target) => {
              submitted.current = move;
              const refused = await selection.change(
                write,
                { projectId: target.id },
                move.tasks,
              );
              const count = move.tasks.filter(
                ({ id, projectId }) =>
                  projectId !== target.id && !refused?.has(id),
              ).length;
              if (count)
                announce(
                  `Moved ${count} ${count === 1 ? "task" : "tasks"} to ${target.name}.`,
                  true,
                );
            }}
            onDone={close}
            onCloseAutoFocus={returnFocus}
          />
        )}
      </Dialog>
      <Popover.Root modal open={key === "due"} onOpenChange={close}>
        <Popover.Anchor virtualRef={{ current: opened?.anchor ?? null }} />
        <Popover.Portal>
          <Popover.Content
            ref={trackOverlayFocus}
            align="start"
            sideOffset={4}
            aria-label="Change due date"
            className={menuSurface}
            onCloseAutoFocus={(event) => {
              preserveOverlayFocus(event);
              returnFocus(event);
            }}
          >
            <DueChoices
              initial={same("dueOn") ? task?.dueOn : undefined}
              onChoose={(dueOn) => choose({ dueOn })}
            />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </Menu>
  );
}
