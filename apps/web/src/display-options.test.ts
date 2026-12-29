import {
  ProjectKey,
  ViewDisplay,
  ViewPreferences,
  ViewPreferencesValues,
} from "@resolay/schema";
import { expect, test } from "vitest";
import {
  boardGrouping,
  creating,
  displayViews,
  type LocalDisplay,
  layoutChange,
  layoutFor,
  personalSave,
  resolveDisplay,
  savable,
  shownLayout,
  storedDisplay,
  untouched,
  viewDisplay,
} from "./display-options.ts";

const at = "2026-12-09T10:00:00.000Z";
const optional = {
  fieldParent: true,
  fieldSubTasks: true,
  fieldTimeInStatus: true,
  fieldTimeWithHolder: true,
  orderByTimeInStatus: false,
  orderByRecentlyFinished: false,
};
const ofTeam = {
  ...optional,
  showTimeline: false,
  fieldLastHandoff: false,
  orderManually: false,
};

function record(
  type: "user" | "workspace",
  preferences: ViewPreferencesValues,
): ViewPreferences {
  return ViewPreferences.parse({
    id: `0190f6a0-0000-7000-8000-00000000000${type === "user" ? 1 : 2}`,
    type,
    viewType: "allTasks",
    projectId: "0190f6a0-0000-7000-8000-0000000000e1",
    preferences,
    createdAt: at,
    updatedAt: at,
  });
}

const shared = record("workspace", {
  layout: "board",
  taskGrouping: "priority",
  fieldAssignee: false,
});
const personal = record("user", {
  taskGrouping: "none",
  viewOrderingDirection: "asc",
});

test("each option comes from the person's own record, then the shared default, then the built-in default", () => {
  expect(
    resolveDisplay("allTasks", storedDisplay([shared, personal]), untouched),
  ).toEqual({
    layout: "board",
    taskGrouping: "none",
    viewOrdering: "priority",
    showCompletedTasks: "all",
    fieldPriority: true,
    fieldAssignee: false,
    fieldLabels: true,
    showEmptyGroupsList: false,
    showEmptyGroupsBoard: true,
    ...ofTeam,
  });
  expect(resolveDisplay("allTasks", storedDisplay([]), untouched)).toEqual(
    displayViews.allTasks.builtIn,
  );
});

test("a change on the page wins over both records, and after Reset to default the person's own record no longer counts", () => {
  const stored = storedDisplay([shared, personal]);
  const changed: LocalDisplay = {
    base: "personal",
    changes: { viewOrdering: "dateCreated" },
  };
  expect(resolveDisplay("allTasks", stored, changed)).toMatchObject({
    taskGrouping: "none",
    viewOrdering: "dateCreated",
  });
  expect(
    resolveDisplay("allTasks", stored, { base: "shared", changes: {} }),
  ).toMatchObject({ layout: "board", taskGrouping: "priority" });
});

test("a change saves the person's own record with their earlier options plus the change, not the shared default", () => {
  expect(
    personalSave("allTasks", storedDisplay([shared, personal]), {
      base: "personal",
      changes: { layout: "list" },
    }),
  ).toEqual({ taskGrouping: "none", layout: "list" });
  expect(
    personalSave("allTasks", storedDisplay([shared, personal]), {
      base: "shared",
      changes: { layout: "list" },
    }),
  ).toEqual({ layout: "list" });
});

test("Set as default saves every option the view offers, and leaves out those it does not, so the server takes them", () => {
  expect(savable("allTasks", displayViews.allTasks.builtIn)).toEqual({
    layout: "list",
    taskGrouping: "status",
    viewOrdering: "priority",
    fieldPriority: true,
    fieldAssignee: true,
    fieldLabels: true,
    showEmptyGroupsList: false,
    showEmptyGroupsBoard: true,
    ...ofTeam,
  });
  expect(savable("myTasks", displayViews.myTasks.builtIn)).toEqual({
    taskGrouping: "statusType",
    viewOrdering: "priority",
    showCompletedTasks: "none",
    fieldPriority: true,
    fieldAssignee: true,
    fieldLabels: true,
    ...optional,
  });
});

test("the active and backlog views of a team start grouped by status and ordered by priority, with the choices of the view of all tasks", () => {
  for (const viewType of ["activeTasks", "backlog"] as const) {
    expect(resolveDisplay(viewType, storedDisplay([]), untouched)).toEqual({
      layout: "list",
      taskGrouping: "status",
      viewOrdering: "priority",
      showCompletedTasks: "all",
      fieldPriority: true,
      fieldAssignee: true,
      fieldLabels: true,
      showEmptyGroupsList: false,
      showEmptyGroupsBoard: true,
      ...ofTeam,
    });
    expect(displayViews[viewType].choices).toEqual(
      displayViews.allTasks.choices,
    );
  }
});

test("a board never shows a list without grouping: no grouping becomes status grouping, and the other groupings stay", () => {
  expect(boardGrouping("none")).toBe("status");
  expect(boardGrouping("none", "statusType")).toBe("statusType");
  expect(boardGrouping("priority")).toBe("priority");
  expect(boardGrouping("assignee")).toBe("assignee");
});

test("outcomeTasks defaults to list grouped by statusType with all completed tasks and offers assignee grouping", () => {
  expect(resolveDisplay("outcomeTasks", storedDisplay([]), untouched)).toEqual({
    layout: "list",
    taskGrouping: "statusType",
    viewOrdering: "priority",
    showCompletedTasks: "all",
    fieldPriority: true,
    fieldAssignee: true,
    fieldLabels: true,
    showEmptyGroupsList: false,
    showEmptyGroupsBoard: true,
    fieldTimeInStatus: true,
    fieldTimeWithHolder: false,
    fieldParent: true,
    fieldSubTasks: true,
    fieldLastHandoff: false,
    orderManually: false,
    orderByTimeInStatus: false,
    orderByRecentlyFinished: false,
    showTimeline: false,
  });
  expect(
    displayViews.outcomeTasks.choices.taskGrouping.map((c) => c.value),
  ).toEqual(["statusType", "status", "priority", "assignee", "none"]);
});

test("team views offer assignee grouping and My tasks views do not", () => {
  for (const viewType of ["allTasks", "activeTasks", "backlog"] as const) {
    expect(
      displayViews[viewType].choices.taskGrouping.map((c) => c.value),
    ).toContain("assignee");
  }
  for (const viewType of [
    "myTasks",
    "myTasksCreatedByMe",
    "myTasksSubscribedTo",
    "myTasksActivity",
  ] as const) {
    expect(
      displayViews[viewType].choices.taskGrouping.map((c) => c.value),
    ).not.toContain("assignee");
  }
});

test("a project's record names its project, and a My tasks record names none", () => {
  expect(
    creating(
      { viewType: "allTasks", project: ProjectKey.parse("ENG") },
      "user",
      { layout: "board" },
    ),
  ).toEqual({
    viewType: "allTasks",
    project: "ENG",
    type: "user",
    preferences: { layout: "board" },
  });
  expect(creating({ viewType: "myTasks" }, "workspace", {})).toEqual({
    viewType: "myTasks",
    type: "workspace",
    preferences: {},
  });
});

test("a saved view that names no display option gets the built-in display of a team's list", () => {
  const { showCompletedTasks: _, ...builtIn } = displayViews.allTasks.builtIn;
  expect({ ...ofTeam, ...ViewDisplay.parse({}) }).toEqual(builtIn);
});

test("Time in status counts only in the record that the ordering is taken from", () => {
  const byTime = {
    viewOrdering: "priority",
    orderByTimeInStatus: true,
  } as const;
  const older = { viewOrdering: "dateCreated" } as const;
  const orderOf = (
    shared: ViewPreferencesValues,
    personal: ViewPreferencesValues,
  ) => {
    const records = [record("workspace", shared), record("user", personal)];
    const shown = resolveDisplay("allTasks", storedDisplay(records), untouched);
    return [shown.viewOrdering, shown.orderByTimeInStatus];
  };
  expect(orderOf(byTime, older)).toEqual(["dateCreated", false]);
  expect(orderOf(older, byTime)).toEqual(["priority", true]);
  expect(orderOf(byTime, { layout: "board" })).toEqual(["priority", true]);
});

test("a page from before the time options reads a saved record and shows the ordering chosen before", () => {
  const before = ViewPreferences.extend({
    preferences: ViewPreferencesValues.omit({
      fieldTimeInStatus: true,
      fieldTimeWithHolder: true,
      orderByTimeInStatus: true,
    }),
  });
  const saved = record("user", {
    viewOrdering: "dateUpdated",
    orderByTimeInStatus: true,
    fieldTimeInStatus: false,
  });
  expect(before.parse(saved).preferences).toEqual({
    viewOrdering: "dateUpdated",
  });
});

test("the timeline counts only in the record that the layout is taken from", () => {
  const timeline = { layout: "board", showTimeline: true } as const;
  const layoutOf = (
    shared: ViewPreferencesValues,
    personal: ViewPreferencesValues,
  ) => {
    const records = [record("workspace", shared), record("user", personal)];
    return shownLayout(
      resolveDisplay("allTasks", storedDisplay(records), untouched),
    );
  };
  expect(layoutOf(timeline, { layout: "list" })).toBe("list");
  expect(layoutOf({ layout: "list" }, timeline)).toBe("timeline");
  expect(layoutOf(timeline, { taskGrouping: "none" })).toBe("timeline");
});

test("the timeline is saved beside the layout chosen before, which a page from before it reads and shows", () => {
  const changes = layoutChange("timeline", displayViews.allTasks.builtIn);
  const sent = personalSave("allTasks", storedDisplay([]), {
    base: "personal",
    changes,
  });
  expect(sent).toEqual({ layout: "list", showTimeline: true });
  const before = ViewPreferences.extend({
    preferences: ViewPreferencesValues.omit({ showTimeline: true }),
  });
  const saved = record("user", sent as ViewPreferencesValues);
  expect(before.parse(saved).preferences).toEqual({ layout: "list" });
  expect(layoutChange("board", { layout: "list", showTimeline: true })).toEqual(
    { layout: "board", showTimeline: false },
  );
  expect(savable("myTasks", { showTimeline: true })).toEqual({});
});

test("a view stores a time option only when it differs from the built-in one", () => {
  const { builtIn } = displayViews.allTasks;
  const plain = viewDisplay("allTasks", builtIn);
  const timeline = viewDisplay("allTasks", { ...builtIn, showTimeline: true });
  expect(timeline).toEqual({ ...plain, showTimeline: true });
  expect(plain).toEqual(ViewDisplay.parse({}));
  expect(
    viewDisplay("allTasks", {
      ...builtIn,
      orderByTimeInStatus: true,
      fieldTimeWithHolder: false,
    }),
  ).toEqual({
    ...plain,
    orderByTimeInStatus: true,
    fieldTimeWithHolder: false,
  });
  expect(
    viewDisplay("allTasks", {
      ...builtIn,
      orderByRecentlyFinished: true,
    }),
  ).toEqual({
    ...plain,
    orderByRecentlyFinished: true,
  });
});

test("Recently finished counts only in the record the ordering is taken from and older readers fall back to viewOrdering", () => {
  const byFinished = {
    viewOrdering: "priority",
    orderByRecentlyFinished: true,
  } as const;
  const byTime = {
    viewOrdering: "priority",
    orderByTimeInStatus: true,
  } as const;
  const older = { viewOrdering: "dateCreated" } as const;
  const orderOf = (
    shared: ViewPreferencesValues,
    personal: ViewPreferencesValues,
  ) => {
    const records = [record("workspace", shared), record("user", personal)];
    const shown = resolveDisplay("allTasks", storedDisplay(records), untouched);
    return [
      shown.viewOrdering,
      shown.orderByTimeInStatus,
      shown.orderByRecentlyFinished,
    ];
  };
  expect(orderOf(byFinished, older)).toEqual(["dateCreated", false, false]);
  expect(orderOf(byTime, byFinished)).toEqual(["priority", false, true]);
  expect(orderOf(byFinished, { orderByTimeInStatus: true })).toEqual([
    "priority",
    true,
    false,
  ]);
  expect(orderOf(byTime, { orderByRecentlyFinished: true })).toEqual([
    "priority",
    false,
    true,
  ]);
  expect(
    orderOf(older, {
      orderByTimeInStatus: true,
      orderByRecentlyFinished: true,
    }),
  ).toEqual(["dateCreated", false, true]);
  expect(orderOf(byFinished, { layout: "board" })).toEqual([
    "priority",
    false,
    true,
  ]);
  expect(
    resolveDisplay(
      "allTasks",
      storedDisplay([record("workspace", byFinished)]),
      {
        base: "personal",
        changes: { orderByTimeInStatus: true },
      },
    ),
  ).toMatchObject({
    orderByTimeInStatus: true,
    orderByRecentlyFinished: false,
  });
  expect(
    personalSave("allTasks", storedDisplay([record("user", byFinished)]), {
      base: "personal",
      changes: { orderByTimeInStatus: true },
    }),
  ).toMatchObject({
    orderByTimeInStatus: true,
    orderByRecentlyFinished: false,
  });
  const before = ViewPreferences.extend({
    preferences: ViewPreferencesValues.omit({
      orderByRecentlyFinished: true,
    }),
  });
  const saved = record("user", {
    viewOrdering: "dateUpdated",
    orderByRecentlyFinished: true,
  });
  expect(before.parse(saved).preferences).toEqual({
    viewOrdering: "dateUpdated",
  });
});

test.each([
  [true, false, undefined, "list"],
  [true, false, "board", "board"],
  [true, false, "timeline", "timeline"],
  [true, true, "list", undefined],
  [false, false, "timeline", undefined],
  [false, true, "board", undefined],
] as const)(
  "layout at narrow=%s, linked=%s with choice %s",
  (narrow, linked, choice, expected) => {
    expect(layoutFor(narrow, linked, choice)).toBe(expected);
  },
);

test("Manual overrides another ordering and old preference readers ignore it", () => {
  const shared = record("workspace", { orderByTimeInStatus: true });
  const personal = record("user", { orderManually: true });
  const stored = storedDisplay([shared, personal]);
  expect(resolveDisplay("allTasks", stored, untouched)).toMatchObject({
    orderManually: true,
    orderByTimeInStatus: false,
  });
  expect(
    resolveDisplay("allTasks", stored, {
      base: "personal",
      changes: { orderByRecentlyFinished: true },
    }),
  ).toMatchObject({ orderManually: false, orderByRecentlyFinished: true });
  const before = ViewPreferencesValues.omit({ orderManually: true });
  expect(before.parse(personal.preferences)).toEqual({});
});
