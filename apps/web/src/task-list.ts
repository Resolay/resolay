import type {
  ActorId,
  ListedTask,
  Priority,
  Status,
  StatusType,
  Task,
  TaskSort,
  TeamViewType,
  UpdateTask,
} from "@resolay/schema";
import type { Grouping } from "./display-options.ts";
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

const updatedAt: SortKey = (task) => task.updatedAt;
const createdAt: SortKey = (task) => task.createdAt;
const myActivityAt: SortKey = (task) => task.myActivityAt ?? "";

const sortOrders: Record<TaskSort, { keyOf: SortKey; direction: 1 | -1 }> = {
  updatedAt: { keyOf: updatedAt, direction: 1 },
  "-updatedAt": { keyOf: updatedAt, direction: -1 },
  createdAt: { keyOf: createdAt, direction: 1 },
  "-createdAt": { keyOf: createdAt, direction: -1 },
  priority: { keyOf: priorityRank, direction: 1 },
  "-priority": { keyOf: priorityRank, direction: -1 },
  myActivityAt: { keyOf: myActivityAt, direction: 1 },
  "-myActivityAt": { keyOf: myActivityAt, direction: -1 },
};

function compare(a: number | string, b: number | string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inSortOrder(sort: TaskSort) {
  const { keyOf, direction } = sortOrders[sort];
  return (a: ListedTask, b: ListedTask): number =>
    direction * (compare(keyOf(a), keyOf(b)) || compare(a.id, b.id));
}

export function mergeInSortOrder<Listed extends ListedTask>(
  lists: readonly (readonly Listed[])[],
  sort: TaskSort,
): Listed[] {
  return uniqueById(lists.flat()).sort(inSortOrder(sort));
}

export type GroupHeading =
  | { kind: "status"; status: Status }
  | { kind: "statusType"; type: StatusType; label: string }
  | { kind: "priority"; priority: Priority; label: string }
  | { kind: "text"; label: string };

export type CardDrop = UpdateTask | "same" | "refused";

export function cardDropWrite(
  { task, statusChoices }: Pick<TaskRowData, "task" | "statusChoices">,
  heading: GroupHeading | null,
): CardDrop {
  if (!heading || heading.kind === "text") return "refused";
  if (heading.kind === "priority")
    return heading.priority === task.priority
      ? "same"
      : { priority: heading.priority };
  const matches = statusChoices.filter(
    (s) =>
      s.projectId === task.projectId &&
      (heading.kind === "status"
        ? s.id === heading.status.id
        : s.type === heading.type),
  );
  if (matches.some((s) => s.id === task.statusId)) return "same";
  return matches.length === 1 && matches[0]
    ? { statusId: matches[0].id }
    : "refused";
}

export type TaskGroup<Row> = {
  key: string;
  heading: GroupHeading | null;
  rows: Row[];
};

export type HoldingRole = "assignee" | "delegate";

export type TaskRowData = {
  task: ListedTask;
  status: Status | null;
  statusChoices: Status[];
  role: HoldingRole | null;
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

export function holdingRole(task: Task, me: ActorId): HoldingRole | null {
  if (task.delegateId === me) return "delegate";
  if (task.assigneeId === me) return "assignee";
  return null;
}

export function taskRows(
  tasks: readonly ListedTask[],
  statuses: readonly Status[],
  me: ActorId,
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
    role: holdingRole(task, me),
  }));
}

export type GroupContext = {
  statuses: readonly Status[];
  activityDate: Intl.DateTimeFormat;
};

export const localActivityDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
});

const statusTypeGroups: readonly { type: StatusType; label: string }[] = [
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

type GroupedRow = Pick<TaskRowData, "task" | "status">;

export function groupRows<Row extends GroupedRow>(
  rows: readonly Row[],
  grouping: Grouping,
  { statuses, activityDate }: GroupContext,
): TaskGroup<Row>[] {
  switch (grouping) {
    case "status":
      return [...statuses]
        .sort((a, b) => a.position - b.position)
        .map((status) => ({
          key: status.id,
          heading: { kind: "status", status },
          rows: rows.filter((row) => row.task.statusId === status.id),
        }));
    case "statusType":
      return [
        ...statusTypeGroups.map(({ type, label }) => ({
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
    case "activityDate":
      return groupByActivityDate(rows, activityDate);
    case "none":
      return [{ key: "all", heading: null, rows: [...rows] }];
  }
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
): TaskGroup<Row>[] {
  return groups.filter((group) => group.rows.length > 0);
}
