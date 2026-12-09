import type {
  ActorId,
  Project,
  ProjectKey,
  Status,
  StatusType,
  Task,
} from "@resolay/schema";

export type HoldingRole = "assignee" | "delegate";

export type MyTaskRow = {
  task: Task;
  status: Status | null;
  role: HoldingRole;
};

export type MyTaskGroup = { label: string; rows: MyTaskRow[] };

const groupOrder: { type: StatusType; label: string }[] = [
  { type: "started", label: "In progress" },
  { type: "unstarted", label: "Todo" },
  { type: "triage", label: "Triage" },
  { type: "backlog", label: "Backlog" },
];

export function holdingRole(task: Task, me: ActorId): HoldingRole {
  return task.delegateId === me ? "delegate" : "assignee";
}

export function projectKeysOf(
  tasks: readonly Task[],
  projects: readonly Project[],
): ProjectKey[] {
  const held = new Set(tasks.map((task) => task.projectId));
  return projects
    .filter((project) => held.has(project.id))
    .map((project) => project.key);
}

export function groupMyTasks(
  tasks: readonly Task[],
  statuses: readonly Status[],
  me: ActorId,
): MyTaskGroup[] {
  const statusById = new Map(statuses.map((status) => [status.id, status]));
  const rows = tasks.map((task) => ({
    task,
    status: statusById.get(task.statusId) ?? null,
    role: holdingRole(task, me),
  }));
  const grouped = groupOrder.map(({ type, label }) => ({
    label,
    rows: rows.filter((row) => row.status?.type === type),
  }));
  const ungrouped = rows.filter(
    (row) => !groupOrder.some(({ type }) => row.status?.type === type),
  );
  return [...grouped, { label: "Other", rows: ungrouped }].filter(
    (group) => group.rows.length > 0,
  );
}
