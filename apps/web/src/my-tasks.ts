import type {
  ActorId,
  ListedTask,
  listTasksRoute,
  Project,
  ProjectKey,
  Status,
  StatusType,
  Task,
} from "@resolay/schema";
import type { RequestOptions } from "@resolay/sdk";

export type MyTasksTab = "assigned" | "created" | "subscribed" | "activity";

export type MyTasksView =
  | "holder"
  | "assigneeOrDelegate"
  | "created"
  | "subscribed"
  | "activity";

export type TaskListRequest = NonNullable<
  RequestOptions<typeof listTasksRoute>["query"]
>;

type PriorityRequest = TaskListRequest & { sort: "priority" };

type Grouping = "statusType" | "activityDate" | "none";

type ViewSpec = {
  requests:
    | readonly [TaskListRequest]
    | readonly [PriorityRequest, PriorityRequest, ...PriorityRequest[]];
  grouping: Grouping;
  empty: { title: string; body: string };
};

export const myTasksViews: Record<MyTasksView, ViewSpec> = {
  holder: {
    requests: [{ holder: "me", open: "true", sort: "priority" }],
    grouping: "statusType",
    empty: {
      title: "No open tasks you hold",
      body: "Open tasks you hold as the assignee or the delegate show up here.",
    },
  },
  assigneeOrDelegate: {
    requests: [
      { assignee: "me", open: "true", sort: "priority" },
      { delegate: "me", open: "true", sort: "priority" },
    ],
    grouping: "statusType",
    empty: {
      title: "No open tasks assigned or delegated to you",
      body: "Open tasks where you're the assignee or the delegate show up here.",
    },
  },
  created: {
    requests: [{ creator: "me", sort: "-createdAt" }],
    grouping: "none",
    empty: {
      title: "No tasks you created",
      body: "Tasks you create show up here, newest first.",
    },
  },
  subscribed: {
    requests: [{ subscriber: "me", open: "true", sort: "priority" }],
    grouping: "statusType",
    empty: {
      title: "No open tasks you're subscribed to",
      body: "Open tasks you subscribe to show up here.",
    },
  },
  activity: {
    requests: [{ activity: "me", sort: "-myActivityAt" }],
    grouping: "activityDate",
    empty: {
      title: "No activity of yours yet",
      body: "Tasks you create, change or comment on show up here, and tasks assigned or delegated to you whose status changes.",
    },
  },
};

export const myTasksTabs: readonly {
  tab: MyTasksTab;
  label: string;
  path: `/my-tasks/${MyTasksTab}`;
}[] = [
  { tab: "assigned", label: "Assigned", path: "/my-tasks/assigned" },
  { tab: "created", label: "Created", path: "/my-tasks/created" },
  { tab: "subscribed", label: "Subscribed", path: "/my-tasks/subscribed" },
  { tab: "activity", label: "Activity", path: "/my-tasks/activity" },
];

export type AssignedSearch = { holder?: "any" };

export function assignedView({
  holder,
}: AssignedSearch): "holder" | "assigneeOrDelegate" {
  return holder === "any" ? "assigneeOrDelegate" : "holder";
}

function priorityRank(task: Task): number {
  return task.priority === 0 ? 5 : task.priority;
}

export function mergeByPriority<Listed extends Task>(
  lists: readonly (readonly Listed[])[],
): Listed[] {
  const byId = new Map(lists.flat().map((task) => [task.id, task]));
  return [...byId.values()].sort(
    (a, b) =>
      priorityRank(a) - priorityRank(b) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export type HoldingRole = "assignee" | "delegate";

export type MyTaskRow = {
  task: ListedTask;
  status: Status | null;
  role: HoldingRole | null;
};

export type MyTaskGroup = { label: string | null; rows: MyTaskRow[] };

const statusTypeGroups: { type: StatusType; label: string }[] = [
  { type: "started", label: "In progress" },
  { type: "unstarted", label: "Todo" },
  { type: "triage", label: "Triage" },
  { type: "backlog", label: "Backlog" },
];

export function holdingRole(task: Task, me: ActorId): HoldingRole | null {
  if (task.delegateId === me) return "delegate";
  if (task.assigneeId === me) return "assignee";
  return null;
}

export function projectKeysOf(
  tasks: readonly Task[],
  projects: readonly Project[],
): ProjectKey[] {
  const listed = new Set(tasks.map((task) => task.projectId));
  return projects
    .filter((project) => listed.has(project.id))
    .map((project) => project.key);
}

export function myTaskRows(
  tasks: readonly ListedTask[],
  statuses: readonly Status[],
  me: ActorId,
): MyTaskRow[] {
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  return tasks.map((task) => ({
    task,
    status: statusById.get(task.statusId) ?? null,
    role: holdingRole(task, me),
  }));
}

export function groupMyTasks(
  rows: readonly MyTaskRow[],
  grouping: Grouping,
  activityDate: Intl.DateTimeFormat,
): MyTaskGroup[] {
  switch (grouping) {
    case "statusType":
      return groupByStatusType(rows);
    case "activityDate":
      return groupByActivityDate(rows, activityDate);
    case "none":
      return rows.length === 0 ? [] : [{ label: null, rows: [...rows] }];
  }
}

function groupByStatusType(rows: readonly MyTaskRow[]): MyTaskGroup[] {
  const grouped = statusTypeGroups.map(({ type, label }) => ({
    label,
    rows: rows.filter((row) => row.status?.type === type),
  }));
  const ungrouped = rows.filter(
    (row) => !statusTypeGroups.some(({ type }) => row.status?.type === type),
  );
  return [...grouped, { label: "Other", rows: ungrouped }].filter(
    (group) => group.rows.length > 0,
  );
}

function groupByActivityDate(
  rows: readonly MyTaskRow[],
  activityDate: Intl.DateTimeFormat,
): MyTaskGroup[] {
  const groups: MyTaskGroup[] = [];
  for (const row of rows) {
    const label = activityDate.format(
      new Date(row.task.myActivityAt ?? row.task.updatedAt),
    );
    const last = groups.at(-1);
    if (last?.label === label) last.rows.push(row);
    else groups.push({ label, rows: [row] });
  }
  return groups;
}
