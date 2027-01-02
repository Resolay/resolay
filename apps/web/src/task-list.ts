import type {
  ActorId,
  ActorSummary,
  ListedTask,
  Notification,
  Priority,
  ProjectMember,
  Status,
  StatusType,
  TaskSort,
  TeamViewType,
  TeamVisibility,
  UpdateTask,
} from "@resolay/schema";
import {
  type Display,
  type DisplayOrder,
  type Grouping,
  sortOf,
} from "./display-options.ts";
import { duplicateNames } from "./team-actors.ts";
import { isClosed } from "./ui/elapsed.tsx";
import { priorities } from "./ui/priority.tsx";

export function uniqueById<Listed extends { id: string }>(
  tasks: readonly Listed[],
): Listed[] {
  const seen = new Set<string>();
  return tasks.filter((task) => !seen.has(task.id) && seen.add(task.id));
}

function priorityRank(task: ListedTask): number {
  return task.priority === 0 ? 5 : task.priority;
}

type SortKey = (task: ListedTask) => number | string;
type LocalSort = Exclude<TaskSort, "statusHolderSince" | "manual">;

const updatedAt: SortKey = (task) => task.updatedAt;
const createdAt: SortKey = (task) => task.createdAt;
const myActivityAt: SortKey = (task) => task.myActivityAt ?? "";
const statusSince: SortKey = (task) => task.statusSince ?? "~";
const holderSince: SortKey = (task) => task.holderSince ?? "";
const finishedAt =
  (none: string): SortKey =>
  (task) =>
    task.completedAt ?? task.canceledAt ?? none;
const priorityDueOn: SortKey = (task) =>
  `${priorityRank(task)}${task.dueOn === null ? "1" : `0${task.dueOn}`}`;

const sortOrders: Record<LocalSort, { keyOf: SortKey; direction: 1 | -1 }> = {
  updatedAt: { keyOf: updatedAt, direction: 1 },
  "-updatedAt": { keyOf: updatedAt, direction: -1 },
  createdAt: { keyOf: createdAt, direction: 1 },
  "-createdAt": { keyOf: createdAt, direction: -1 },
  priority: { keyOf: priorityRank, direction: 1 },
  "-priority": { keyOf: priorityRank, direction: -1 },
  priorityDueOn: { keyOf: priorityDueOn, direction: 1 },
  myActivityAt: { keyOf: myActivityAt, direction: 1 },
  "-myActivityAt": { keyOf: myActivityAt, direction: -1 },
  statusSince: { keyOf: statusSince, direction: 1 },
  "-statusSince": { keyOf: (task) => task.statusSince ?? "", direction: -1 },
  holderSince: { keyOf: holderSince, direction: 1 },
  "-holderSince": { keyOf: holderSince, direction: -1 },
  finishedAt: { keyOf: finishedAt("~"), direction: 1 },
  "-finishedAt": { keyOf: finishedAt(""), direction: -1 },
};

function compare(a: number | string, b: number | string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inSortOrder(sort: LocalSort) {
  const { keyOf, direction } = sortOrders[sort];
  return (a: ListedTask, b: ListedTask): number =>
    direction * (compare(keyOf(a), keyOf(b)) || compare(a.id, b.id));
}

export function mergeInSortOrder<Listed extends ListedTask>(
  lists: readonly (readonly Listed[])[],
  sort: LocalSort,
): Listed[] {
  return uniqueById(lists.flat()).sort(inSortOrder(sort));
}

const reverseSort = {
  priority: "-priority",
  dateUpdated: "updatedAt",
  dateCreated: "createdAt",
  dateMyActivity: "myActivityAt",
} as const satisfies Record<Display["viewOrdering"], LocalSort>;

export const displaySort = ({
  viewOrdering,
  orderReversed,
  orderByTimeInStatus,
  orderByRecentlyFinished,
}: DisplayOrder): LocalSort => {
  if (orderByRecentlyFinished)
    return orderReversed ? "finishedAt" : "-finishedAt";
  if (orderByTimeInStatus)
    return orderReversed ? "-statusSince" : "statusSince";
  return orderReversed ? reverseSort[viewOrdering] : sortOf[viewOrdering];
};

export const inDisplayOrder = (
  tasks: readonly ListedTask[],
  display: DisplayOrder,
) =>
  display.orderByRecentlyFinished ||
  display.orderByTimeInStatus ||
  display.orderReversed
    ? mergeInSortOrder([tasks], displaySort(display))
    : tasks;

export type GroupHeading =
  | { kind: "status"; status: Status }
  | { kind: "statusType"; type: StatusType; label: string }
  | { kind: "priority"; priority: Priority; label: string }
  | {
      kind: "assignee" | "holder";
      actorId: ActorId | null;
      label: string;
      handle?: string | undefined;
      startable: boolean;
      assignable: boolean;
    }
  | { kind: "agent"; label: string; link: React.ReactNode }
  | { kind: "outcome"; label: string }
  | { kind: "text"; label: string; oldest?: string | null | undefined };

export type CardDrop = UpdateTask | "same" | "refused";

export function cardDropWrite(
  { task, statusChoices }: Pick<TaskRowData, "task" | "statusChoices">,
  h: GroupHeading | null,
  first = false,
): CardDrop {
  if (!h || h.kind === "text" || h.kind === "holder" || h.kind === "outcome")
    return "refused";
  if (h.kind === "agent") return "refused";
  if (h.kind === "priority")
    return h.priority === task.priority ? "same" : { priority: h.priority };
  if ("actorId" in h)
    return h.actorId === task.assigneeId
      ? "same"
      : h.assignable
        ? { assigneeId: h.actorId }
        : "refused";
  const hit = statusChoices.filter(
    (s) =>
      s.projectId === task.projectId &&
      (h.kind === "status" ? s.id === h.status.id : s.type === h.type),
  );
  if (hit.some((s) => s.id === task.statusId)) return "same";
  return (first || hit.length === 1) && hit[0]
    ? { statusId: hit[0].id }
    : "refused";
}

export type TaskGroup<Row> = {
  key: string;
  heading: GroupHeading | null;
  rows: Row[];
  count?: number | string;
};

export type AgentMention = NonNullable<Notification["holderMention"]> & {
  task: Notification["task"];
  markRead: () => void;
};

export type TaskRowData = {
  task: ListedTask;
  status: Status | null;
  statusChoices: Status[];
  delegatedToMe: boolean;
  mention?: AgentMention | undefined;
  snoozedUntil?: string | undefined;
};

export function identifierWidth(
  groups: readonly { rows: readonly { task: { identifier: string } }[] }[],
): number {
  return groups.reduce(
    (width, group) =>
      group.rows.reduce(
        (max, row) => Math.max(max, row.task.identifier.length),
        width,
      ),
    0,
  );
}

export function taskRows(
  tasks: readonly ListedTask[],
  statuses: readonly Status[],
  me: ActorId | undefined,
): TaskRowData[] {
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const choicesByProject = new Map<string, Status[]>();
  for (const status of [...statuses].sort((a, b) => a.position - b.position)) {
    choicesByProject.set(status.projectId, [
      ...(choicesByProject.get(status.projectId) ?? []),
      status,
    ]);
  }
  return tasks.map((task) => ({
    task,
    status: statusById.get(task.statusId) ?? null,
    statusChoices: choicesByProject.get(task.projectId) ?? [],
    delegatedToMe: task.delegateId === me,
  }));
}

type AssigneeContext = {
  me: ActorId | undefined;
  actors: readonly ActorSummary[];
  members?: readonly ProjectMember[];
  visibility?: TeamVisibility;
  serverDecides?: boolean;
};

export type GroupContext = {
  finishedFirst?: boolean;
  statuses: readonly Status[];
  activityDate: Intl.DateTimeFormat;
  assignee?: AssigneeContext;
};

export const localActivityDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

export const statusTypeGroups: readonly { type: StatusType; label: string }[] =
  [
    { type: "started", label: "In Progress" },
    { type: "unstarted", label: "Todo" },
    { type: "triage", label: "Triage" },
    { type: "backlog", label: "Backlog" },
    { type: "completed", label: "Done" },
    { type: "canceled", label: "Canceled" },
  ];

export const teamViews = {
  allTasks: { label: "All", to: "/teams/$key", types: null },
  activeTasks: {
    label: "Active",
    to: "/teams/$key/active",
    types: ["unstarted", "started"],
  },
  backlog: {
    label: "Backlog",
    to: "/teams/$key/backlog",
    types: ["triage", "backlog"],
  },
} as const;

export function inTeamView(
  viewType: TeamViewType,
  tasks: readonly ListedTask[],
  statuses: readonly Status[],
) {
  const types: readonly StatusType[] | null = teamViews[viewType].types;
  if (types === null) return { tasks, statuses };
  const shown = statuses.filter(({ type }) => types.includes(type));
  const ids = new Set(shown.map(({ id }) => id));
  return {
    tasks: tasks.filter((task) => ids.has(task.statusId)),
    statuses: shown,
  };
}

type GroupedRow = Pick<TaskRowData, "task" | "status" | "snoozedUntil">;

export function groupRows<Row extends GroupedRow>(
  rows: readonly Row[],
  grouping: Grouping,
  { statuses, activityDate, assignee, finishedFirst }: GroupContext,
): TaskGroup<Row>[] {
  const rank = ({ type }: Pick<Status, "type">) =>
    Number(!!finishedFirst && isClosed(type));
  const types = statusTypeGroups.toSorted((a, b) => rank(b) - rank(a));
  switch (grouping) {
    case "status":
      return [...statuses]
        .sort((a, b) => rank(b) - rank(a) || a.position - b.position)
        .map((status) => ({
          key: status.id,
          heading: { kind: "status", status },
          rows: rows.filter((row) => row.task.statusId === status.id),
        }));
    case "statusType":
      return [
        ...types.map(({ type, label }) => ({
          key: type,
          heading: { kind: "statusType", type, label } as const,
          rows: rows.filter((row) => row.status?.type === type),
        })),
        {
          key: "other",
          heading: { kind: "text", label: "Other" },
          rows: rows.filter((row) => row.status === null),
        },
      ];
    case "priority":
      return priorities.map(({ value: priority, label }) => ({
        key: String(priority),
        heading: { kind: "priority", priority, label },
        rows: rows.filter((row) => row.task.priority === priority),
      }));
    case "assignee":
    case "holder":
      return assignee ? groupByActor(rows, assignee, grouping) : [];
    case "activityDate":
      return groupByActivityDate(rows, activityDate);
    case "none":
      return [{ key: "all", heading: null, rows: [...rows] }];
  }
}

export function waitingFirst<Row extends GroupedRow>(
  rows: readonly Row[],
  me: ActorId,
  group: (others: Row[]) => TaskGroup<Row>[],
  showEmpty = false,
  snoozed: ReadonlyMap<string, string> = new Map(),
): TaskGroup<Row>[] {
  const waits = ({ task }: Row) =>
    task.isWaiting === true && task.holderId === me;
  const since = (task: ListedTask) => task.waitingSince ?? task.holderSince;
  const waiting = rows
    .filter(waits)
    .map((row) => ({ ...row, snoozedUntil: snoozed.get(row.task.id) }))
    .sort(
      (a, b) =>
        Number(Boolean(a.snoozedUntil)) - Number(Boolean(b.snoozedUntil)) ||
        compare(since(a.task) ?? "", since(b.task) ?? "") ||
        compare(a.task.id, b.task.id),
    );
  const awake = waiting.filter((row) => !row.snoozedUntil);
  const oldest = awake[0] && (since(awake[0].task) ?? undefined);
  if (!waiting.length && !showEmpty) return group([...rows]);
  const heading = { kind: "text", label: "Waiting for you", oldest } as const;
  return [
    { key: "waiting", heading, rows: waiting, count: awake.length },
    ...group(rows.filter((row) => !waits(row))),
  ];
}

function groupByActor<Row extends GroupedRow>(
  rows: readonly Row[],
  { me, actors, members = [], visibility, serverDecides }: AssigneeContext,
  kind: "assignee" | "holder",
): TaskGroup<Row>[] {
  const byId = new Map(actors.map((actor) => [actor.id, actor]));
  const active = new Set(
    members.flatMap(({ actor }) => (actor.deactivatedAt ? [] : [actor.id])),
  );
  const visits = (id: ActorId) => {
    const actor = byId.get(id);
    return (
      visibility === "public" && actor?.kind === "human" && !actor.deactivatedAt
    );
  };
  const name = (id: ActorId) => byId.get(id)?.displayName ?? "A former member";
  const field = kind === "holder" ? "holderId" : "assigneeId";
  const assigned = rows.flatMap(({ task }) => task[field] ?? []);
  const ids = [...new Set([...active, ...assigned])].sort(
    (a, b) =>
      Number(b === me) - Number(a === me) ||
      name(a).localeCompare(name(b)) ||
      compare(a, b),
  );
  const duplicates = duplicateNames(ids.flatMap((id) => byId.get(id) ?? []));
  const handle = (id: ActorId) =>
    duplicates.has(name(id)) ? byId.get(id)?.handle : undefined;
  const starts = (id: ActorId) =>
    active.has(id) && (kind === "assignee" || byId.get(id)?.kind === "human");
  return [...ids, null].map((actorId) => ({
    key: actorId ?? "unassigned",
    heading: {
      kind,
      actorId,
      label: actorId ? name(actorId) : "Unassigned",
      handle: actorId ? handle(actorId) : undefined,
      startable: !actorId || starts(actorId),
      assignable:
        !actorId || serverDecides || active.has(actorId) || visits(actorId),
    },
    rows: rows.filter((row) => row.task[field] === actorId),
  }));
}

export function groupByProject<Row extends GroupedRow>(
  rows: readonly Row[],
  names: ReadonlyMap<string, string>,
): TaskGroup<Row>[] {
  const name = (id: string) => names.get(id) ?? "Project";
  const ids = [...new Set(rows.flatMap(({ task }) => task.outcomeId ?? []))];
  ids.sort((a, b) => name(a).localeCompare(name(b)) || compare(a, b));
  return [...ids, null].map((id) => ({
    key: id ?? "none",
    heading: { kind: "outcome", label: id ? name(id) : "No project" },
    rows: rows.filter((row) => row.task.outcomeId === id),
  }));
}

function groupByActivityDate<Row extends GroupedRow>(
  rows: readonly Row[],
  activityDate: Intl.DateTimeFormat,
): TaskGroup<Row>[] {
  const dated = rows.map((row) => ({
    row,
    at: row.task.myActivityAt ?? row.task.updatedAt,
  }));
  const groups = new Map<string, { latest: string; rows: Row[] }>();
  for (const { row, at } of dated) {
    const label = activityDate.format(new Date(at));
    const group = groups.get(label);
    if (group === undefined) groups.set(label, { latest: at, rows: [row] });
    else {
      group.rows.push(row);
      if (at > group.latest) group.latest = at;
    }
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => compare(b.latest, a.latest))
    .map(([label, group]) => ({
      key: label,
      heading: { kind: "text", label },
      rows: group.rows,
    }));
}

export function withoutEmptyGroups<Row>(
  groups: readonly TaskGroup<Row>[],
  keep?: string,
): TaskGroup<Row>[] {
  return groups.filter((group) => group.rows.length > 0 || group.key === keep);
}
