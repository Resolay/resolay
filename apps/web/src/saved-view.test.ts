import {
  ProjectId,
  SavedView,
  ViewCondition,
  type WorkspaceViewFilter,
} from "@resolay/schema";
import {
  defaultParseSearch,
  defaultStringifySearch,
} from "@tanstack/react-router";
import { describe, expect, test } from "vitest";
import {
  applyWorkspacePatch,
  displayOf,
  filtersOfView,
  isChanged,
  isKnownDraft,
  isKnownList,
  isKnownView,
  patchWorkspaceFilter,
  readWorkspaceDraft,
  type ViewDraft,
  viewFilterOf,
  workspaceFilterControls,
  workspaceFilterFromAddress,
  workspaceFilterOf,
} from "./saved-view.ts";
import { filtersFromSearch, type TaskFilters } from "./task-filters.ts";

const id = "0190f6a0-0000-7000-8000-0000000000a1";
const other = "0190f6a0-0000-7000-8000-0000000000a2";
const none = {
  status: [],
  assignee: [],
  holder: [],
  priority: [],
  label: [],
  project: [],
  due: [],
  updated: [],
  pullRequest: [],
  not: [],
};
const fields = [
  ["status", [id, other]],
  ["assignee", ["me", "none", id]],
  ["holder", [other]],
  ["priority", ["0", "1", "2", "3", "4"]],
  ["label", ["none", id]],
  ["project", ["none", id, other]],
  ["due", ["overdue", "soon", "none"]],
  ["updated", ["older60"]],
  ["pullRequest", ["open", "draft", "merged", "closed", "none"]],
] as const;

describe("the filter of a view", () => {
  test.each(fields)("reads %s with is and is not", (field, values) => {
    expect(
      filtersOfView([{ field, operator: "is", values: [...values] }]),
    ).toEqual({ ...none, [field]: values });
    expect(
      filtersOfView([{ field, operator: "isNot", values: [...values] }]),
    ).toEqual({ ...none, [field]: values, not: [field] });
  });

  test.each(
    fields.flatMap(([field, values]) =>
      ["is", "isNot"].map((operator) => ({ field, operator, values })),
    ),
  )("goes to the API and back with $field $operator", (condition) => {
    const { field, operator, values } = condition;
    const search = `${operator === "isNot" ? "!" : ""}${values.join(",")}`;
    const filters = filtersFromSearch({ [field]: search });
    const sent = viewFilterOf(filters);
    expect(sent).toEqual([condition]);
    expect(filtersOfView(sent)).toEqual(filters);
  });

  test("goes to the API and back with all fields together, and with none", () => {
    const all = { ...Object.fromEntries(fields), not: ["assignee", "due"] };
    const filters = all as unknown as TaskFilters;
    expect(viewFilterOf(filters).map(({ operator }) => operator)).toEqual([
      "is",
      "isNot",
      "is",
      "is",
      "is",
      "is",
      "isNot",
      "is",
      "is",
    ]);
    expect(filtersOfView(viewFilterOf(filters))).toEqual(filters);
    expect(viewFilterOf(filtersFromSearch({}))).toEqual([]);
  });

  test("reads all fields together, and no condition as no filter", () => {
    const filter = fields.map(([field, values], at) => ({
      field,
      operator: at % 2 ? "isNot" : "is",
      values: [...values],
    }));
    expect(filtersOfView(filter)).toEqual({
      ...Object.fromEntries(fields),
      not: ["assignee", "priority", "project", "updated"],
    });
    expect(filtersOfView([])).toEqual(none);
  });

  const known = { field: "due", operator: "is", values: ["overdue"] };
  test.each<[string, object[]]>([
    ["field", [{ ...known, field: "estimate" }]],
    ["operator", [{ ...known, operator: "before" }]],
    ["value", [{ ...known, values: ["overdue", "later"] }]],
    ["key of a condition", [{ ...known, unless: "blocked" }]],
    ["second condition", [known, { ...known, field: "estimate" }]],
    ["repeated field", [known, known]],
    [
      "second update window",
      [{ field: "updated", operator: "is", values: ["older30", "older60"] }],
    ],
    ["empty condition", [{ ...known, values: [] }]],
  ])("reads nothing when it does not know a %s", (_, filter) => {
    expect(filtersOfView(filter.map((at) => ViewCondition.parse(at)))).toBe(
      null,
    );
  });
});

const view = {
  id,
  teamId: id,
  ownerId: id,
  name: "Open bugs",
  shared: true,
  viewType: "activeTasks",
  filter: [{ field: "label", operator: "is", values: [id] }],
  display: { layout: "board", viewOrdering: "dateCreated" },
  timeZone: "Asia/Tokyo",
  missing: [],
  version: 3,
  createdAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:00:00.000Z",
  updatedById: id,
};

describe("the answer with a view", () => {
  test("is known with some or all display options, which fall back to the built-in ones", () => {
    expect(isKnownView(view)).toBe(true);
    expect(displayOf(SavedView.parse(view))).toMatchObject({
      layout: "board",
      viewOrdering: "dateCreated",
      taskGrouping: "status",
      fieldLabels: true,
    });
  });

  test.each<[string, object | null]>([
    ["display key", { display: { ...view.display, density: "high" } }],
    ["display value", { display: { layout: "timeline" } }],
    ["starting list", { viewType: "triage" }],
    ["field", { filter: [{ ...view.filter[0], field: "estimate" }] }],
  ])("is not known with another %s", (_, change) => {
    expect(isKnownView({ ...view, ...change })).toBe(false);
  });

  test("a list is known with a view that has another field, and not with another display value", () => {
    const list = (change: object) => ({
      data: [{ ...view, ...change }],
      nextCursor: null,
    });
    expect(
      isKnownList(list({ filter: [{ ...view.filter[0], field: "x" }] })),
    ).toBe(true);
    expect(isKnownList(list({ display: { layout: "timeline" } }))).toBe(false);
    expect(isKnownView(null)).toBe(false);
  });
});

describe("a change of an open view", () => {
  const saved = SavedView.parse({
    ...view,
    filter: [
      { field: "label", operator: "is", values: [id, other] },
      { field: "due", operator: "isNot", values: ["none"] },
    ],
  });
  const { showCompletedTasks: _, ...display } = displayOf(saved);
  const search = { label: `${id},${other}`, due: "!none" };
  const draft = {
    version: 2,
    filter: viewFilterOf(filtersFromSearch(search)),
    display,
  } as Required<ViewDraft>;

  test("goes into the address and back, and is known only as a whole", () => {
    const sent = JSON.parse(JSON.stringify(draft));
    expect(isKnownDraft(sent)).toBe(true);
    expect(sent).toEqual(draft);
    expect(isKnownDraft(undefined)).toBe(true);
    for (const part of [
      { version: 0 },
      { version: undefined },
      { filter: null },
      { display: { ...display, layout: "timeline" } },
      { more: true },
    ])
      expect(isKnownDraft({ ...sent, ...part })).toBe(false);
  });

  test("is none when only the order of conditions and values, the version or built-in options differ", () => {
    expect(isChanged(saved, draft)).toBe(false);
    const turned = draft.filter
      .toReversed()
      .map((at) => ({ ...at, values: at.values.toReversed() }));
    expect(
      isChanged(saved, { ...draft, filter: turned as typeof draft.filter }),
    ).toBe(false);
  });

  test("is one with another operator, value, condition or display option", () => {
    for (const change of [
      { due: "none" },
      { label: id },
      { priority: "1" },
      { due: undefined },
    ]) {
      const filter = viewFilterOf(filtersFromSearch({ ...search, ...change }));
      expect(isChanged(saved, { ...draft, filter })).toBe(true);
    }
    const plain = { ...draft.display, fieldLabels: false };
    expect(isChanged(saved, { ...draft, display: plain })).toBe(true);
  });

  test("is none when the timeline is chosen again after another layout, and one with that layout", () => {
    const own = { ...draft.display, showTimeline: true };
    const again = { ...own, layout: "list" } as typeof own;
    const timeline = { ...saved, display: own } as typeof saved;
    expect(isChanged(timeline, { ...draft, display: again })).toBe(false);
    const other = { ...again, showTimeline: false };
    expect(isChanged(timeline, { ...draft, display: other })).toBe(true);
  });

  test("is none when Time in status is chosen again after another ordering", () => {
    const own = { ...draft.display, orderByTimeInStatus: true };
    const again = { ...own, viewOrdering: "dateUpdated" } as typeof own;
    const ordered = { ...saved, display: own } as typeof saved;
    expect(isChanged(ordered, { ...draft, display: again })).toBe(false);
    const other = { ...again, orderByTimeInStatus: false };
    expect(isChanged(ordered, { ...draft, display: other })).toBe(true);
  });

  test("is none when Recently finished is chosen again after another ordering", () => {
    const own = { ...draft.display, orderByRecentlyFinished: true };
    const again = { ...own, viewOrdering: "dateUpdated" } as typeof own;
    const ordered = { ...saved, display: own } as typeof saved;
    expect(isChanged(ordered, { ...draft, display: again })).toBe(false);
    const other = { ...again, orderByRecentlyFinished: false };
    expect(isChanged(ordered, { ...draft, display: other })).toBe(true);
  });
});

test("a workspace link keeps each condition and its operator", () => {
  const filter = [
    { field: "team", operator: "is", values: [id, other] },
    { field: "statusType", operator: "isNot", values: ["canceled"] },
    { field: "priority", operator: "isNot", values: ["0", "3"] },
    { field: "project", operator: "is", values: ["none"] },
    { field: "text", operator: "is", values: ["a & b #1"] },
  ];
  const fromLink = (value: unknown) => {
    const parsed = defaultParseSearch(
      defaultStringifySearch({ filter: value }),
    );
    return (parsed as { filter?: unknown }).filter;
  };
  const controls = workspaceFilterControls(
    workspaceFilterFromAddress(fromLink(filter)) ?? [],
  );
  expect(controls).toMatchObject({
    team: [id, other],
    statusType: ["canceled"],
    not: ["statusType", "priority"],
    q: "a & b #1",
  });
  const written = workspaceFilterOf(controls);
  expect(written).toEqual(filter);
  expect(workspaceFilterFromAddress(fromLink(written))).toEqual(filter);
});

test("a workspace link distinguishes invalid conditions from no filter", () => {
  const condition = { field: "team", operator: "is", values: [id] };
  expect(workspaceFilterFromAddress(undefined)).toEqual([]);
  for (const input of [
    "broken",
    [{ ...condition, values: ["not-an-id"] }],
    [{ ...condition, values: [] }],
    [{ ...condition, field: "status" }],
    [{ field: "text", operator: "isNot", values: ["word"] }],
    [{ ...condition, unknown: true }],
    [condition, condition],
  ])
    expect(workspaceFilterFromAddress(input)).toBeNull();
});

test("a workspace view draft survives a copied address and rejects invalid patches", () => {
  const draft = {
    version: 3,
    filter: [{ field: "priority", operator: "isNot", values: ["2"] }],
    removeFields: ["statusType"],
  };
  const link = defaultStringifySearch({ draft });
  const parsed = defaultParseSearch(link) as { draft?: unknown };
  expect(readWorkspaceDraft(parsed.draft)).toMatchObject({
    success: true,
    data: draft,
  });
  expect(readWorkspaceDraft(undefined)).toMatchObject({ success: true });
  for (const value of [
    { ...draft, version: 0 },
    { ...draft, filter: [{ field: "unknown", operator: "is", values: ["2"] }] },
    { ...draft, removeFields: ["unknown"] },
  ]) {
    expect(readWorkspaceDraft(value)).toMatchObject({ success: false });
  }
});

test("saving a workspace view changes only the edited fields of its newest version", () => {
  const redacted = {
    field: "team",
    operator: "is",
    values: [ProjectId.parse(id)],
  } satisfies WorkspaceViewFilter[number];
  const known: WorkspaceViewFilter = [
    redacted,
    { field: "statusType", operator: "is", values: ["unstarted"] },
  ];
  const next: WorkspaceViewFilter = [
    redacted,
    { field: "priority", operator: "is", values: ["2"] },
  ];
  const patch = patchWorkspaceFilter(known, next);
  expect(patch).toEqual({ filter: [next[1]], removeFields: ["statusType"] });
  const latest: WorkspaceViewFilter = [
    { ...redacted, values: [ProjectId.parse(id), ProjectId.parse(other)] },
    { field: "statusType", operator: "is", values: ["started"] },
    { field: "priority", operator: "is", values: ["3"] },
    { field: "text", operator: "is", values: ["Harbor"] },
  ];
  expect(applyWorkspacePatch(latest, patch)).toEqual([
    latest[0],
    latest[3],
    next[1],
  ]);
});
