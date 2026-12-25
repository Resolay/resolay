import {
  ActorId,
  LabelId,
  type ListedTask,
  Priority,
  type Status,
  StatusId,
} from "@resolay/schema";
import type { Layout } from "./display-options.ts";
import { dueOf } from "./due.ts";
import { composing, insideKeyOwner, type KeyPress } from "./shell-keys.ts";

export const filterKeys = [
  "status",
  "assignee",
  "priority",
  "label",
  "due",
] as const;
export type FilterKey = (typeof filterKeys)[number];
export type TaskFilters = Record<FilterKey, string[]>;
export type TeamSearch = Partial<Record<FilterKey, string | number>> & {
  view?: Layout;
};

const valid: Record<FilterKey, (t: string) => boolean> = {
  status: (t) => StatusId.safeParse(t).success,
  assignee: (t) => t === "none" || ActorId.safeParse(t).success,
  priority: (t) => /^[0-4]$/.test(t) && Priority.safeParse(Number(t)).success,
  label: (t) => t === "none" || LabelId.safeParse(t).success,
  due: (t) => t === "overdue" || t === "soon" || t === "none",
};

export const filtersFromSearch = (s: Record<string, unknown>) =>
  Object.fromEntries(
    filterKeys.map((k) => {
      const raw = typeof s[k] === "number" ? String(s[k]) : s[k];
      return [
        k,
        typeof raw === "string" && raw
          ? [...new Set(raw.toLowerCase().split(",").filter(valid[k]))]
          : [],
      ];
    }),
  ) as TaskFilters;

export const searchWithFilters = (f: TaskFilters, view?: Layout): TeamSearch =>
  Object.fromEntries([
    ...(view ? [["view", view]] : []),
    ...filterKeys
      .filter((k) => f[k].length)
      .map((k) => [
        k,
        k === "priority" && f[k].length === 1
          ? Number(f[k][0])
          : f[k].join(","),
      ]),
  ]);

export const teamSearchOf = (s: Record<string, unknown>): TeamSearch =>
  searchWithFilters(
    filtersFromSearch(s),
    s.view === "board" || s.view === "list" ? s.view : undefined,
  );

export const hasFilters = (f: TaskFilters) =>
  filterKeys.some((k) => f[k].length > 0);
export const toggleFilter = (f: TaskFilters, k: FilterKey, v: string) => ({
  ...f,
  [k]: f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v],
});

export function filterTasks(
  tasks: readonly ListedTask[],
  f: TaskFilters,
  statuses: readonly Status[],
  today: string,
): ListedTask[] {
  if (!hasFilters(f)) return [...tasks];
  const byId = f.due.length ? new Map(statuses.map((s) => [s.id, s])) : null;
  return tasks.filter((t) => {
    const ok =
      (!f.status.length || f.status.includes(t.statusId)) &&
      (!f.assignee.length || f.assignee.includes(t.assigneeId ?? "none")) &&
      (!f.priority.length || f.priority.includes(String(t.priority))) &&
      (!f.label.length ||
        (t.labelIds.length
          ? t.labelIds.some((id) => f.label.includes(id))
          : f.label.includes("none")));
    if (!ok || !byId) return ok;
    if (t.dueOn === null) return f.due.includes("none");
    const type = byId.get(t.statusId)?.type;
    const d = dueOf(
      t.dueOn,
      today,
      type === "completed" || type === "canceled",
    );
    return d !== "later" && f.due.includes(d);
  });
}

export const isFilterKey = (e: KeyPress, on: () => boolean) =>
  !(e.defaultPrevented || e.repeat || composing(e)) &&
  !(e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) &&
  !insideKeyOwner(e.target) &&
  on() &&
  e.key.toLowerCase() === "f";
