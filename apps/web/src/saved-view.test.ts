import { SavedView, ViewCondition } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  displayOf,
  filtersOfView,
  isKnownList,
  isKnownView,
  viewFilterOf,
} from "./saved-view.ts";
import { filtersFromSearch, type TaskFilters } from "./task-filters.ts";

const id = "0190f6a0-0000-7000-8000-0000000000a1";
const other = "0190f6a0-0000-7000-8000-0000000000a2";
const none = {
  status: [],
  assignee: [],
  priority: [],
  label: [],
  due: [],
  not: [],
};
const fields = [
  ["status", [id, other]],
  ["assignee", ["me", "none", id]],
  ["priority", ["0", "1", "2", "3", "4"]],
  ["label", ["none", id]],
  ["due", ["overdue", "soon", "none"]],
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
      "isNot",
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
      not: ["assignee", "label"],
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
