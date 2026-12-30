import {
  ActorId,
  LabelId,
  type ListedTask,
  OutcomeId,
  Priority,
  type Status,
  StatusId,
  TaskListQuery,
  UpdatedWindow,
  updatedDays,
} from "@resolay/schema";
import type { ComposeDraft, ComposeStart } from "./compose-draft.ts";
import type { Layout } from "./display-options.ts";
import { dueOf } from "./due.ts";
import { composing, insideKeyOwner, type KeyPress } from "./shell-keys.ts";

export const filterKeys = [
  "status",
  "assignee",
  "holder",
  "priority",
  "label",
  "project",
  "due",
  "updated",
  "pullRequest",
] as const;
export const allFilterKeys = [...filterKeys, "team", "statusType"] as const;
type TeamFilterKey = (typeof filterKeys)[number];
export type FilterKey = (typeof allFilterKeys)[number];
export type TextSearch = { q?: string | undefined };
export type TaskFilters = Record<TeamFilterKey, string[]> & {
  team?: string[];
  statusType?: string[];
  not: FilterKey[];
} & TextSearch;
export type TeamSearch = Partial<Record<TeamFilterKey, string | number>> & {
  view?: Layout;
  newView?: true | undefined;
} & TextSearch;

export const textOf = (value: unknown) =>
  TaskListQuery.shape.q.safeParse(value).data;

const valid: Record<TeamFilterKey, (t: string) => boolean> = {
  status: (t) => StatusId.safeParse(t).success,
  assignee: (t) => t === "me" || t === "none" || ActorId.safeParse(t).success,
  holder: (t) => valid.assignee(t),
  priority: (t) => /^[0-4]$/.test(t) && Priority.safeParse(Number(t)).success,
  label: (t) => t === "none" || LabelId.safeParse(t).success,
  project: (t) => t === "none" || OutcomeId.safeParse(t).success,
  due: (t) => t === "overdue" || t === "soon" || t === "none",
  updated: (t) => UpdatedWindow.safeParse(t).success,
  pullRequest: (t) => /^(open|draft|merged|closed|none)$/.test(t),
};

export const filtersFromSearch = (s: Record<string, unknown>) => {
  const f = Object.fromEntries(
    filterKeys.map((k) => {
      const raw = typeof s[k] === "number" ? String(s[k]) : s[k];
      const values =
        typeof raw === "string" && raw
          ? [
              ...new Set(
                raw.replace(/^!/, "").toLowerCase().split(",").filter(valid[k]),
              ),
            ]
          : [];
      return [k, k === "updated" ? values.slice(0, 1) : values];
    }),
  ) as Record<TeamFilterKey, string[]>;
  const not = filterKeys.filter(
    (k) => f[k].length > 0 && typeof s[k] === "string" && s[k].startsWith("!"),
  );
  const q = textOf(s.q);
  return { ...f, not, ...(q && { q }) };
};

export const searchWithFilters = (f: TaskFilters, view?: Layout): TeamSearch =>
  Object.fromEntries([
    ...(view ? [["view", view]] : []),
    ...(f.q ? [["q", f.q]] : []),
    ...filterKeys
      .filter((k) => f[k].length)
      .map((k) => [
        k,
        !f.not.includes(k) && k === "priority" && f[k].length === 1
          ? Number(f[k][0])
          : `${f.not.includes(k) ? "!" : ""}${f[k].join(",")}`,
      ]),
  ]);

export const teamSearchOf = (s: Record<string, unknown>): TeamSearch => ({
  ...searchWithFilters(
    filtersFromSearch(s),
    s.view === "board" || s.view === "list" ? s.view : undefined,
  ),
  ...(s.newView === true && { newView: true as const }),
});

export const hasFilters = (f: TaskFilters) =>
  !!f.q || allFilterKeys.some((k) => hasCondition(f, k));
export const filterValues = (f: TaskFilters, k: FilterKey) => f[k] ?? [];
export const hasCondition = (f: TaskFilters, k: FilterKey) =>
  filterValues(f, k).length > 0;
export const clearFilter = (f: TaskFilters, k: FilterKey): TaskFilters => ({
  ...f,
  [k]: [],
  not: f.not.filter((x) => x !== k),
});
export const toggleFilter = (f: TaskFilters, k: FilterKey, v: string) => {
  const values = filterValues(f, k);
  const next = values.includes(v)
    ? values.filter((x) => x !== v)
    : k === "updated"
      ? [v]
      : [...values, v];
  return next.length ? { ...f, [k]: next } : clearFilter(f, k);
};
export const flipFilter = (f: TaskFilters, k: FilterKey): TaskFilters => ({
  ...f,
  not: f.not.includes(k) ? f.not.filter((x) => x !== k) : [...f.not, k],
});

export const forReader = (f: TaskFilters, me: ActorId): TaskFilters => ({
  ...f,
  assignee: [...new Set(f.assignee.map((v) => (v === "me" ? me : v)))],
  holder: [...new Set(f.holder.map((v) => (v === "me" ? me : v)))],
});

export const startOf = (f: TaskFilters): ComposeStart => {
  const only = (k: TeamFilterKey) =>
    f.not.includes(k) || f[k].length > 1 ? undefined : f[k][0];
  const start = {
    statusId: StatusId.safeParse(only("status")).data,
    assigneeId: ActorId.safeParse(only("assignee")).data,
    holderId: ActorId.safeParse(only("holder")).data,
    priority: Priority.safeParse(Number(only("priority"))).data,
    labelIds: LabelId.array().safeParse([only("label")]).data,
  };
  const chosen = Object.entries(start).filter(([, v]) => v !== undefined);
  return Object.fromEntries(chosen);
};

const pass = (f: TaskFilters, k: TeamFilterKey, hit: boolean) =>
  !f[k].length || hit !== f.not.includes(k);

type FilterTask =
  | ListedTask
  | (ComposeDraft & { statusId: StatusId; holderId: ActorId | null });
const pullRequestOf = (t: ListedTask) =>
  t.pullRequestDraft
    ? "draft"
    : (t.pullRequestState ?? (t.pullRequestCount === 0 ? "none" : "unknown"));

export function filterTasks<T extends FilterTask>(
  tasks: readonly T[],
  f: TaskFilters,
  statuses: readonly Status[],
  today: string,
  timeZone?: string,
  projects?: ReadonlySet<string>,
): T[] {
  if (!hasFilters(f)) return [...tasks];
  if (projects && f.project.some((id) => id !== "none" && !projects.has(id)))
    return [];
  const byId = f.due.length ? new Map(statuses.map((s) => [s.id, s])) : null;
  const window = UpdatedWindow.safeParse(f.updated[0]).data;
  const updated = window && {
    cutoff: new Date(Date.parse(today) - updatedDays[window] * 86_400_000)
      .toISOString()
      .slice(0, 10),
    format: new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone }),
  };
  return tasks.filter((t) => {
    const pr = "pullRequestCount" in t ? pullRequestOf(t) : "none";
    const ok =
      pass(f, "status", f.status.includes(t.statusId)) &&
      pass(f, "assignee", f.assignee.includes(t.assigneeId ?? "none")) &&
      pass(f, "holder", f.holder.includes(t.holderId ?? "none")) &&
      pass(f, "project", f.project.includes(t.outcomeId ?? "none")) &&
      pass(f, "priority", f.priority.includes(String(t.priority))) &&
      pass(f, "pullRequest", f.pullRequest.includes(pr)) &&
      pass(
        f,
        "label",
        t.labelIds.length
          ? t.labelIds.some((id) => f.label.includes(id))
          : f.label.includes("none"),
      );
    if (ok && updated) {
      const day =
        "updatedAt" in t ? updated.format.format(new Date(t.updatedAt)) : today;
      const hit =
        window === "last7"
          ? updated.cutoff <= day && day <= today
          : day < updated.cutoff;
      if (!pass(f, "updated", hit)) return false;
    }
    if (!ok || !byId) return ok;
    const notDue = f.not.includes("due");
    if (t.dueOn === null) return f.due.includes("none") !== notDue;
    const type = byId.get(t.statusId)?.type;
    const d = dueOf(
      t.dueOn,
      today,
      type === "completed" || type === "canceled",
    );
    return (d !== "later" && f.due.includes(d)) !== notDue;
  });
}

export const isFilterKey = (e: KeyPress, on: () => boolean) =>
  !(e.defaultPrevented || e.repeat || composing(e)) &&
  !(e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) &&
  !insideKeyOwner(e.target) &&
  on() &&
  e.key.toLowerCase() === "f";
