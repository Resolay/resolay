import type { CreateView, StatusType, ViewCondition } from "../src/index.ts";

export const instant = "2026-12-25T23:30:00.000Z";
export const people = ["reader", "other", "leaver"] as const;
export const labelNames = ["bug", "docs", "gone label"] as const;
export type Name =
  | (typeof people)[number]
  | (typeof labelNames)[number]
  | StatusType
  | "gone status";

type CaseTask = {
  title: string;
  statusType: StatusType;
  priority: number;
  assignee?: (typeof people)[number];
  delegate?: (typeof people)[number];
  labels?: (typeof labelNames)[number][];
  dueOn?: string;
  updatedAt?: string;
  pullRequest?: "open" | "draft" | "merged" | "closed" | "unknown";
};

export const caseTasks: CaseTask[] = [
  {
    title: "triaged",
    statusType: "triage",
    priority: 0,
    updatedAt: "2026-09-25T10:00:00.000Z",
  },
  {
    title: "eighth day",
    statusType: "backlog",
    priority: 4,
    assignee: "leaver",
    labels: ["docs"],
    dueOn: "2027-01-03",
    updatedAt: "2026-10-26T14:59:59.000Z",
    pullRequest: "open",
  },
  {
    title: "yesterday",
    statusType: "unstarted",
    priority: 1,
    assignee: "reader",
    labels: ["bug"],
    dueOn: "2026-12-25",
    updatedAt: "2026-10-26T15:00:00.000Z",
    pullRequest: "draft",
  },
  {
    title: "seventh day",
    statusType: "started",
    priority: 2,
    assignee: "other",
    delegate: "reader",
    labels: ["bug", "docs"],
    dueOn: "2027-01-02",
    updatedAt: "2026-12-18T15:00:00.000Z",
    pullRequest: "merged",
  },
  {
    title: "today",
    statusType: "unstarted",
    priority: 3,
    assignee: "reader",
    delegate: "other",
    dueOn: "2026-12-26",
    pullRequest: "closed",
  },
  {
    title: "done late",
    statusType: "completed",
    priority: 1,
    assignee: "reader",
    labels: ["bug"],
    dueOn: "2026-12-01",
    pullRequest: "unknown",
  },
  {
    title: "canceled",
    statusType: "canceled",
    priority: 2,
    dueOn: "2026-12-26",
  },
  {
    title: "done undated",
    statusType: "completed",
    priority: 0,
    assignee: "other",
    labels: ["docs"],
  },
];

type Case = {
  viewType?: CreateView["viewType"];
  timeZone?: string;
  filter: ViewCondition[];
  shows: string[];
};

const every = caseTasks.map(({ title }) => title);
const but = (...left: string[]) => every.filter((at) => !left.includes(at));

function both(field: string, values: string[], shows: string[]): Case[] {
  return [
    { filter: [{ field, operator: "is", values }], shows },
    { filter: [{ field, operator: "isNot", values }], shows: but(...shows) },
  ];
}

const due = (timeZone: string, values: string[], shows: string[]) =>
  both("due", values, shows).map((at) => ({ ...at, timeZone }));

export const cases: Case[] = [
  { filter: [], shows: every },
  {
    viewType: "activeTasks",
    filter: [],
    shows: ["yesterday", "seventh day", "today"],
  },
  { viewType: "backlog", filter: [], shows: ["triaged", "eighth day"] },
  {
    viewType: "activeTasks",
    filter: [{ field: "status", operator: "is", values: ["completed"] }],
    shows: [],
  },
  {
    viewType: "backlog",
    filter: [{ field: "label", operator: "isNot", values: ["docs"] }],
    shows: ["triaged"],
  },
  ...both(
    "status",
    ["unstarted", "canceled"],
    ["yesterday", "today", "canceled"],
  ),
  ...both("status", ["gone status"], []),
  ...both("status", ["gone status", "started"], ["seventh day"]),
  ...both("assignee", ["me"], ["yesterday", "today", "done late"]),
  ...both("assignee", ["none"], ["triaged", "canceled"]),
  ...both("assignee", ["other"], ["seventh day", "done undated"]),
  ...both("assignee", ["leaver"], ["eighth day"]),
  ...both("holder", ["me"], ["yesterday", "seventh day", "done late"]),
  ...both("holder", ["none"], ["triaged", "canceled"]),
  ...both("holder", ["other"], ["today", "done undated"]),
  ...both(
    "assignee",
    ["me", "none"],
    ["triaged", "yesterday", "today", "done late", "canceled"],
  ),
  ...both("priority", ["0"], ["triaged", "done undated"]),
  ...both("priority", ["1", "4"], ["eighth day", "yesterday", "done late"]),
  ...both("label", ["bug"], ["yesterday", "seventh day", "done late"]),
  ...both("label", ["none"], ["triaged", "today", "canceled"]),
  ...both(
    "label",
    ["docs", "none"],
    [
      "triaged",
      "eighth day",
      "seventh day",
      "today",
      "canceled",
      "done undated",
    ],
  ),
  ...both("label", ["gone label"], []),
  ...both("label", ["gone label", "none"], ["triaged", "today", "canceled"]),
  ...both("pullRequest", ["open"], ["eighth day"]),
  ...both("pullRequest", ["draft"], ["yesterday"]),
  ...both("pullRequest", ["merged"], ["seventh day"]),
  ...both("pullRequest", ["closed"], ["today"]),
  ...both("pullRequest", ["none"], ["triaged", "canceled", "done undated"]),
  ...both(
    "pullRequest",
    ["open", "draft", "merged", "closed", "none"],
    but("done late"),
  ),
  ...due("Asia/Tokyo", ["overdue"], ["yesterday"]),
  ...due("Asia/Tokyo", ["soon"], ["seventh day", "today"]),
  ...due("Asia/Tokyo", ["none"], ["triaged", "done undated"]),
  ...due("UTC", ["overdue"], []),
  ...due("UTC", ["soon"], ["yesterday", "today"]),
  ...due("UTC", ["overdue", "none"], ["triaged", "done undated"]),
  ...both(
    "updated",
    ["last7"],
    ["seventh day", "today", "done late", "canceled", "done undated"],
  ).map((at) => ({ ...at, timeZone: "Asia/Tokyo" })),
  ...both("updated", ["older30"], ["triaged", "eighth day", "yesterday"]),
  ...both("updated", ["older60"], ["triaged"]).map((at) => ({
    ...at,
    timeZone: "UTC",
  })),
  ...both("updated", ["older60"], ["triaged", "eighth day"]).map((at) => ({
    ...at,
    timeZone: "Asia/Tokyo",
  })),
  ...both("updated", ["older90"], ["triaged"]),
  {
    viewType: "activeTasks",
    timeZone: "Asia/Tokyo",
    filter: [
      { field: "assignee", operator: "is", values: ["me"] },
      { field: "label", operator: "isNot", values: ["bug"] },
      { field: "due", operator: "is", values: ["soon", "overdue"] },
    ],
    shows: ["today"],
  },
];

export const named = (
  filter: ViewCondition[],
  ids: Partial<Record<Name, string>>,
): ViewCondition[] =>
  filter.map((condition) => ({
    ...condition,
    values: condition.values.map((value) => ids[value as Name] ?? value),
  }));
