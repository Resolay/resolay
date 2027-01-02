import { type Outcome, OutcomeState, ProjectKey } from "@resolay/schema";
import {
  type FilterKey,
  filtersFromSearch,
  searchWithFilters,
  type TaskFilters,
  type TeamSearch,
} from "./task-filters.ts";

export type OutcomeSort = "target" | "name";
export type OutcomeSearch = {
  team?: ProjectKey | undefined;
  state?: OutcomeState | "all" | undefined;
  archived?: boolean | undefined;
  q?: string | undefined;
  sort?: OutcomeSort | undefined;
};

export function outcomeSearch(search: Record<string, unknown>): OutcomeSearch {
  const team = ProjectKey.safeParse(search.team).data;
  const state =
    search.state === "all"
      ? search.state
      : OutcomeState.safeParse(search.state).data;
  const q = typeof search.q === "string" && search.q ? search.q : undefined;
  const sort =
    search.sort === "target" || search.sort === "name"
      ? search.sort
      : undefined;
  return {
    ...(team ? { team } : {}),
    ...(state ? { state } : {}),
    ...(search.archived === true || search.archived === "true"
      ? { archived: true }
      : {}),
    ...(q ? { q } : {}),
    ...(sort ? { sort } : {}),
  };
}

const fold = (text: string) => text.normalize("NFKC").toLowerCase();

export function visibleOutcomes(
  outcomes: readonly Outcome[],
  { state, q, sort }: Pick<OutcomeSearch, "state" | "q" | "sort">,
): Outcome[] {
  const words = q ? fold(q).split(/\s+/).filter(Boolean) : [];
  const filtered = outcomes.filter((item) => {
    if (!state && (item.state === "completed" || item.state === "canceled"))
      return false;
    const name = fold(item.name);
    return words.every((word) => name.includes(word));
  });
  if (!sort) return filtered;
  const byName = (a: Outcome, b: Outcome) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
    a.id.localeCompare(b.id);
  if (sort === "name") return filtered.sort(byName);
  return filtered.sort((a, b) => {
    if (a.targetOn && b.targetOn)
      return a.targetOn.localeCompare(b.targetOn) || byName(a, b);
    if (a.targetOn) return -1;
    if (b.targetOn) return 1;
    return byName(a, b);
  });
}

export const projectFilterFields: readonly FilterKey[] = [
  "assignee",
  "holder",
  "priority",
  "due",
  "updated",
];

export type ProjectTaskSearch = TeamSearch & {
  blocked?: boolean | undefined;
  finished?: "7d" | undefined;
  tasksTeam?: ProjectKey | undefined;
};

export function projectTaskSearch(
  search: Record<string, unknown>,
): ProjectTaskSearch {
  const base = filtersFromSearch(search);
  const filtered: TaskFilters = {
    ...base,
    status: [],
    label: [],
    project: [],
    pullRequest: [],
    not: base.not.filter((k) => projectFilterFields.includes(k)),
  };
  const tasksTeam = ProjectKey.safeParse(search.tasksTeam).data;
  return {
    ...searchWithFilters(filtered),
    ...(search.blocked === true || search.blocked === "true"
      ? { blocked: true }
      : {}),
    ...(search.finished === "7d" ? { finished: "7d" } : {}),
    ...(tasksTeam ? { tasksTeam } : {}),
  };
}
