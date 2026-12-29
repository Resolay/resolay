import {
  ActorId,
  LabelId,
  ListedTask,
  ProjectId,
  Status,
  StatusId,
  StatusType,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  cases,
  caseTasks,
  instant,
  type Name,
  named,
} from "../../../packages/schema/test/view-filter-cases.ts";
import { calendarDay } from "./due.ts";
import type { KeyPress } from "./shell-keys.ts";
import {
  clearFilter,
  filtersFromSearch,
  filterTasks,
  flipFilter,
  forReader,
  hasFilters,
  isFilterKey,
  searchWithFilters,
  startOf,
  teamSearchOf,
  toggleFilter,
} from "./task-filters.ts";
import { inTeamView } from "./task-list.ts";

const projectId = ProjectId.parse("0190f6a0-0000-7000-8000-0000000000e1");
const at = "2026-12-25T10:00:00.000Z";
const todoId = StatusId.parse("0190f6a0-0000-7000-8000-000000000501");
const activeId = StatusId.parse("0190f6a0-0000-7000-8000-000000000502");
const doneId = StatusId.parse("0190f6a0-0000-7000-8000-000000000503");
const canceledId = StatusId.parse("0190f6a0-0000-7000-8000-000000000504");
const goneStatusId = StatusId.parse("0190f6a0-0000-7000-8000-000000000599");
const ada = ActorId.parse("0190f6a0-0000-7000-8000-00000000000a");
const grace = ActorId.parse("0190f6a0-0000-7000-8000-00000000000b");
const bug = LabelId.parse("0190f6a0-0000-7000-8000-000000000601");
const docs = LabelId.parse("0190f6a0-0000-7000-8000-000000000602");

const statuses: Status[] = [
  Status.parse({
    id: todoId,
    projectId,
    name: "Todo",
    type: "unstarted",
    color: "#666666",
    position: 0,
  }),
  Status.parse({
    id: activeId,
    projectId,
    name: "In Progress",
    type: "started",
    color: "#2266cc",
    position: 1,
  }),
  Status.parse({
    id: doneId,
    projectId,
    name: "Done",
    type: "completed",
    color: "#229944",
    position: 2,
  }),
  Status.parse({
    id: canceledId,
    projectId,
    name: "Canceled",
    type: "canceled",
    color: "#999999",
    position: 3,
  }),
];

let nextNumber = 1;
function makeTask(
  overrides: Partial<ListedTask> & { title: string },
): ListedTask {
  const n = nextNumber++;
  return ListedTask.parse({
    id: `0190f6a0-0000-7000-8000-0000000007${String(n).padStart(2, "0")}`,
    identifier: `ENG-${n}`,
    projectId,
    number: n,
    description: "",
    statusId: todoId,
    priority: 0,
    assigneeId: null,
    delegateId: null,
    parentId: null,
    labelIds: [],
    dueOn: null,
    holderId: overrides.delegateId ?? overrides.assigneeId ?? null,
    creatorId: ada,
    isBlocked: false,
    childCounts: {
      triage: 0,
      backlog: 0,
      unstarted: 0,
      started: 0,
      completed: 0,
      canceled: 0,
    },
    version: 1,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
    canceledAt: null,
    archivedAt: null,
    pullRequestCount: 0,
    pullRequestState: null,
    ...overrides,
  });
}

const tasks = [
  makeTask({
    title: "Overdue bug",
    statusId: todoId,
    assigneeId: ada,
    priority: 1,
    labelIds: [bug],
    dueOn: "2026-12-24",
  }),
  makeTask({
    title: "Soon docs",
    statusId: activeId,
    assigneeId: grace,
    priority: 2,
    labelIds: [docs],
    dueOn: "2027-01-01",
  }),
  makeTask({
    title: "Later unassigned",
    statusId: todoId,
    assigneeId: null,
    priority: 0,
    labelIds: [],
    dueOn: "2027-01-02",
  }),
  makeTask({
    title: "Undated done",
    statusId: doneId,
    assigneeId: ada,
    priority: 3,
    labelIds: [bug, docs],
    dueOn: null,
  }),
  makeTask({
    title: "Old done",
    statusId: doneId,
    assigneeId: grace,
    priority: 4,
    labelIds: [],
    dueOn: "2026-12-01",
  }),
  makeTask({
    title: "Old canceled",
    statusId: canceledId,
    assigneeId: null,
    priority: 2,
    labelIds: [],
    dueOn: "2026-12-25",
  }),
];

const today = "2026-12-25";
const titles = (search: Record<string, unknown>) =>
  filterTasks(tasks, filtersFromSearch(search), statuses, today).map(
    (t) => t.title,
  );

describe("filterTasks", () => {
  test("returns all tasks when no filters are active", () => {
    expect(titles({})).toEqual(tasks.map((t) => t.title));
  });

  test("matches any value within one property", () => {
    expect(titles({ status: `${todoId},${activeId}` })).toEqual([
      "Overdue bug",
      "Soon docs",
      "Later unassigned",
    ]);
    expect(titles({ assignee: `${ada},none` })).toEqual([
      "Overdue bug",
      "Later unassigned",
      "Undated done",
      "Old canceled",
    ]);
    expect(titles({ priority: "1,4" })).toEqual(["Overdue bug", "Old done"]);
    expect(titles({ label: `${bug},none` })).toEqual([
      "Overdue bug",
      "Later unassigned",
      "Undated done",
      "Old done",
      "Old canceled",
    ]);
  });

  test("matches all active properties together", () => {
    expect(
      titles({
        status: todoId,
        assignee: ada,
        priority: "1",
        label: bug,
        due: "overdue",
      }),
    ).toEqual(["Overdue bug"]);
  });

  test("applies the row due-date rule for overdue, next 7 days, and no due date", () => {
    expect(titles({ due: "overdue" })).toEqual(["Overdue bug"]);
    expect(titles({ due: "soon" })).toEqual(["Soon docs"]);
    expect(titles({ due: "none" })).toEqual(["Undated done"]);
    expect(titles({ due: "overdue,none" })).toEqual([
      "Overdue bug",
      "Undated done",
    ]);
  });

  test("keeps gone status IDs as active filters that match nothing", () => {
    expect(titles({ status: goneStatusId })).toEqual([]);
  });

  test("matches uppercase UUIDs in search parameters", () => {
    expect(
      titles({
        status: todoId.toUpperCase(),
        assignee: ada.toUpperCase(),
        label: bug.toUpperCase(),
      }),
    ).toEqual(["Overdue bug"]);
    expect(
      teamSearchOf({ status: `${todoId.toUpperCase()},${todoId}` }),
    ).toEqual({ status: todoId });
  });

  test("excludes tasks matching any chosen value when negated", () => {
    expect(titles({ status: `!${doneId}` })).toEqual([
      "Overdue bug",
      "Soon docs",
      "Later unassigned",
      "Old canceled",
    ]);
    expect(titles({ assignee: `!${ada}` })).toEqual([
      "Soon docs",
      "Later unassigned",
      "Old done",
      "Old canceled",
    ]);
    expect(titles({ assignee: "!none" })).toEqual([
      "Overdue bug",
      "Soon docs",
      "Undated done",
      "Old done",
    ]);
    expect(titles({ assignee: `!${ada},${grace}` })).toEqual([
      "Later unassigned",
      "Old canceled",
    ]);
    expect(titles({ priority: "!1,2" })).toEqual([
      "Later unassigned",
      "Undated done",
      "Old done",
    ]);
    expect(titles({ label: `!${bug}` })).toEqual([
      "Soon docs",
      "Later unassigned",
      "Old done",
      "Old canceled",
    ]);
    expect(titles({ label: "!none" })).toEqual([
      "Overdue bug",
      "Soon docs",
      "Undated done",
    ]);
    expect(titles({ label: `!${bug},${docs}` })).toEqual([
      "Later unassigned",
      "Old done",
      "Old canceled",
    ]);
    expect(titles({ due: "!overdue" })).toEqual([
      "Soon docs",
      "Later unassigned",
      "Undated done",
      "Old done",
      "Old canceled",
    ]);
    expect(titles({ due: "!none" })).toEqual([
      "Overdue bug",
      "Soon docs",
      "Later unassigned",
      "Old done",
      "Old canceled",
    ]);
    expect(titles({ status: `!${doneId}`, assignee: ada })).toEqual([
      "Overdue bug",
    ]);
  });
});

const pullRequestIn = (
  shown: (typeof caseTasks)[number]["pullRequest"],
): Partial<ListedTask> => {
  if (!shown) return {};
  if (shown === "unknown") return { pullRequestCount: 1 };
  return shown === "draft"
    ? { pullRequestCount: 1, pullRequestState: "open", pullRequestDraft: true }
    : { pullRequestCount: 1, pullRequestState: shown };
};

test.each([
  [ada, grace],
  [grace, ada],
])("filterTasks shows the shared cases for reader %s", (reader, other) => {
  const id = (n: number) =>
    `0190f6a0-0000-7000-8000-000000000a${String(n).padStart(2, "0")}`;
  const caseStatuses = StatusType.options.map((type, position) =>
    Status.parse({
      id: id(position),
      projectId,
      name: type,
      type,
      color: "#666666",
      position,
    }),
  );
  const ids: Partial<Record<Name, string>> = {
    "gone status": id(20),
    "gone label": id(21),
    bug,
    docs,
    reader,
    other,
    leaver: id(22),
  };
  for (const status of caseStatuses) ids[status.type] = status.id;
  const listedTasks = caseTasks.map((at) =>
    makeTask({
      title: at.title,
      priority: at.priority,
      statusId: StatusId.parse(ids[at.statusType]),
      assigneeId: at.assignee ? ActorId.parse(ids[at.assignee]) : null,
      delegateId: at.delegate ? ActorId.parse(ids[at.delegate]) : null,
      labelIds: at.labels?.map((name) => LabelId.parse(ids[name])) ?? [],
      dueOn: at.dueOn ?? null,
      updatedAt: at.updatedAt ?? instant,
      ...pullRequestIn(at.pullRequest),
    }),
  );
  const observed = cases.map((at) => {
    const search = named(at.filter, ids).map(({ field, operator, values }) => [
      field,
      `${operator === "isNot" ? "!" : ""}${values.join(",")}`,
    ]);
    const shows = filterTasks(
      inTeamView(at.viewType ?? "allTasks", listedTasks, caseStatuses).tasks,
      forReader(filtersFromSearch(Object.fromEntries(search)), reader),
      caseStatuses,
      calendarDay(new Date(instant), at.timeZone ?? "UTC"),
      at.timeZone ?? "UTC",
    );
    return { ...at, shows: shows.map(({ title }) => title) };
  });
  expect(observed).toEqual(cases);
});

describe("Me in the assignee filter", () => {
  const delegated = makeTask({
    title: "Delegated",
    assigneeId: ada,
    delegateId: grace,
    holderId: grace,
  });
  const all = [...tasks, delegated];
  const seenBy = (reader: typeof ada, assignee: string) =>
    filterTasks(
      all,
      forReader(filtersFromSearch({ assignee }), reader),
      statuses,
      today,
    ).map((t) => t.title);
  const adas = ["Overdue bug", "Undated done", "Delegated"];
  const graces = ["Soon docs", "Old done"];
  const unassigned = ["Later unassigned", "Old canceled"];

  test.each([
    ["me", ada, adas],
    ["me", grace, graces],
    ["!me", ada, [...graces, ...unassigned].sort()],
    ["!me", grace, [...adas, ...unassigned].sort()],
    [`me,${ada}`, ada, adas],
    [`!me,${ada}`, ada, [...graces, ...unassigned].sort()],
    [`me,${ada}`, grace, [...adas, ...graces].sort()],
    [`me,${grace}`, ada, [...adas, ...graces].sort()],
    [ada, grace, adas],
    ["me,none", grace, [...graces, ...unassigned].sort()],
  ])("%s read by %s", (assignee, reader, expected) => {
    expect(seenBy(reader, assignee).sort()).toEqual([...expected].sort());
  });

  test("the address keeps me, also with is not and other people", () => {
    for (const assignee of ["me", "!me", `me,${ada}`, `!me,none`]) {
      expect(teamSearchOf({ assignee })).toEqual({ assignee });
    }
    expect(teamSearchOf({ assignee: "ME" })).toEqual({ assignee: "me" });
    const chosen = toggleFilter(filtersFromSearch({}), "assignee", "me");
    expect(searchWithFilters(chosen)).toEqual({ assignee: "me" });
  });

  test("a new task starts with the reader, once, when Me is the one person", () => {
    const from = (assignee: string) =>
      startOf(forReader(filtersFromSearch({ assignee }), grace));
    expect(from("me")).toEqual({ assigneeId: grace });
    expect(from(`me,${grace}`)).toEqual({ assigneeId: grace });
    expect(from(`me,${ada}`)).toEqual({});
    expect(from("!me")).toEqual({});
  });
});

describe("teamSearchOf and helpers", () => {
  test("an Updated choice replaces the previous window and keeps its operator", () => {
    const filters = filtersFromSearch({ updated: "!unknown,Older60,older90" });
    expect(searchWithFilters(filters)).toEqual({ updated: "!older60" });
    const next = toggleFilter(filters, "updated", "older90");
    expect(searchWithFilters(next)).toEqual({ updated: "!older90" });
    expect(searchWithFilters(toggleFilter(next, "updated", "older90"))).toEqual(
      {},
    );
  });

  test("keeps valid values, deduplicates, preserves view, and ignores broken ones", () => {
    expect(
      teamSearchOf({
        view: "board",
        status: `${todoId},not-a-uuid,${todoId}`,
        assignee: `none,${ada},bad`,
        priority: "1,9,1.5,0",
        label: `${bug},nope,none`,
        due: "overdue,later,soon,bad",
        pullRequest: "Merged,unknown,none",
        extra: "ignored",
      }),
    ).toEqual({
      view: "board",
      status: todoId,
      assignee: `none,${ada}`,
      priority: "1,0",
      label: `${bug},none`,
      due: "overdue,soon",
      pullRequest: "merged,none",
    });
    expect(teamSearchOf({ priority: 4 })).toEqual({ priority: 4 });
    expect(teamSearchOf({ view: "grid", priority: "bad" })).toEqual({});
    expect(
      teamSearchOf({
        status: `!${todoId.toUpperCase()},bad`,
        priority: "!1",
        label: "!",
        assignee: `!not-a-uuid`,
        due: `!!overdue`,
      }),
    ).toEqual({
      status: `!${todoId}`,
      priority: "!1",
    });
  });

  test("toggles, flips, and clears filter values while resetting negation when empty", () => {
    const empty = filtersFromSearch({});
    expect(hasFilters(empty)).toBe(false);
    const added = toggleFilter(empty, "priority", "2");
    expect(hasFilters(added)).toBe(true);
    expect(searchWithFilters(added, "list")).toEqual({
      view: "list",
      priority: 2,
    });
    const negated = flipFilter(added, "priority");
    expect(searchWithFilters(negated, "list")).toEqual({
      view: "list",
      priority: "!2",
    });
    expect(searchWithFilters(flipFilter(negated, "priority"))).toEqual({
      priority: 2,
    });
    const clearedByToggle = toggleFilter(negated, "priority", "2");
    expect(hasFilters(clearedByToggle)).toBe(false);
    expect(clearedByToggle.not).toEqual([]);
    const cleared = clearFilter(negated, "priority");
    expect(hasFilters(cleared)).toBe(false);
    expect(cleared.not).toEqual([]);
  });
});

describe("isFilterKey", () => {
  const press = (key: string, mods: Partial<KeyPress> = {}): KeyPress => ({
    key,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    repeat: false,
    target: null,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 0,
    ...mods,
  });
  const inside = (selector: string): EventTarget =>
    Object.assign(new EventTarget(), {
      closest: (s: string) =>
        s.split(",").some((each) => each.trim() === selector) ? {} : null,
    });

  test("fires on F when single-key shortcuts are on", () => {
    expect(isFilterKey(press("f"), () => true)).toBe(true);
    expect(isFilterKey(press("F"), () => true)).toBe(true);
    expect(isFilterKey(press("f"), () => false)).toBe(false);
  });

  test.each<[string, Partial<KeyPress>]>([
    ["f", { ctrlKey: true }],
    ["f", { metaKey: true }],
    ["f", { altKey: true }],
    ["f", { shiftKey: true }],
    ["f", { repeat: true }],
    ["f", { defaultPrevented: true }],
    ["f", { isComposing: true }],
    ["f", { keyCode: 229 }],
    ["f", { target: inside("input") }],
    ["f", { target: inside('[role="menu"]') }],
    ["f", { target: inside('[role="dialog"]') }],
    ["c", {}],
  ])("ignores %s with %o", (key, mods) => {
    expect(isFilterKey(press(key, mods), () => true)).toBe(false);
  });
});

describe("startOf", () => {
  const from = (search: Record<string, unknown>) =>
    startOf(filtersFromSearch(search));

  test("a new task takes each filter that is positive and has one value", () => {
    expect(
      from({ status: todoId, assignee: ada, priority: 0, label: bug }),
    ).toEqual({
      statusId: todoId,
      assigneeId: ada,
      priority: 0,
      labelIds: [bug],
    });
  });

  test("it takes nothing from several values, is not, none, a due date or a pull request", () => {
    expect(
      from({
        status: `${todoId},${doneId}`,
        assignee: "none",
        priority: "!1",
        label: `${bug},${docs}`,
        due: "soon",
        pullRequest: "merged",
      }),
    ).toEqual({});
    expect(from({ assignee: `!${ada}`, label: "none" })).toEqual({});
  });
});
