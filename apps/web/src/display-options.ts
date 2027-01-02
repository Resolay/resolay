import type {
  CreateViewPreferences,
  ProjectKey,
  TaskSort,
  TeamViewType,
  ViewPreferences,
  ViewPreferencesType,
  ViewPreferencesValues,
  ViewType,
} from "@resolay/schema";
import { optionalDefaults, viewPreferencesOf } from "@resolay/schema";

type Stored = Omit<
  ViewPreferencesValues,
  "viewOrderingDirection" | "orderReversed"
>;

export type Display = {
  [Key in keyof Stored]-?: Exclude<Stored[Key], undefined>;
} & Pick<ViewPreferencesValues, "orderReversed">;
export type Layout = Display["layout"];
export type ShownLayout = Layout | "timeline";
export type Grouping = Display["taskGrouping"];
export type Ordering = Display["viewOrdering"];
export type DisplayOrder = Pick<
  Display,
  | "viewOrdering"
  | "orderReversed"
  | "orderByTimeInStatus"
  | "orderByRecentlyFinished"
>;

export type DisplayView =
  | { viewType: TeamViewType; project: ProjectKey }
  | { viewType: Exclude<ViewType, TeamViewType> };

type Choices<Value> = readonly { value: Value; label: string }[];

export type DisplayChoices = {
  layout: Choices<Layout> | null;
  taskGrouping: Choices<Grouping>;
  viewOrdering: Choices<Ordering>;
  showCompletedTasks: Choices<Display["showCompletedTasks"]> | null;
};

const commonDefaults = {
  fieldPriority: true,
  fieldAssignee: true,
  fieldLabels: true,
  showEmptyGroupsList: false,
  showEmptyGroupsBoard: true,
  ...optionalDefaults,
} as const;

export const emptyGroupsKey = {
  list: "showEmptyGroupsList",
  board: "showEmptyGroupsBoard",
  timeline: "showEmptyGroupsList",
} as const satisfies Record<ShownLayout, keyof Display>;

const statusTypeGrouping = { value: "statusType", label: "Status" } as const;
const priorityGrouping = { value: "priority", label: "Priority" } as const;
const holder = { value: "holder", label: "Holder" } as const;
const noGrouping = { value: "none", label: "No grouping" } as const;

const orderings = [
  { value: "priority", label: "Priority" },
  { value: "dateUpdated", label: "Recently updated" },
  { value: "dateCreated", label: "Newest created" },
] as const;

export const layoutChoices = [
  { value: "list", label: "List" },
  { value: "board", label: "Board" },
] as const;

export const teamLayouts = [
  ...layoutChoices,
  { value: "timeline", label: "Timeline" },
] as const;

export function layoutFor(
  narrow: boolean,
  linked: boolean,
  choice?: ShownLayout,
) {
  return narrow && !linked ? (choice ?? "list") : undefined;
}

type LayoutKeys = Pick<Display, "layout" | "showTimeline">;

export const shownLayout = (display: LayoutKeys): ShownLayout =>
  display.showTimeline ? "timeline" : display.layout;

export const showsHandoffLine = (display: Display) =>
  display.fieldLastHandoff && shownLayout(display) === "list";

export const layoutChange = (
  chosen: ShownLayout,
  { layout }: LayoutKeys,
): LayoutKeys =>
  chosen === "timeline"
    ? { layout, showTimeline: true }
    : { layout: chosen, showTimeline: false };

const myTasksChoices: DisplayChoices = {
  layout: null,
  taskGrouping: [statusTypeGrouping, priorityGrouping, holder, noGrouping],
  viewOrdering: orderings,
  showCompletedTasks: [
    { value: "all", label: "All" },
    { value: "none", label: "None" },
  ],
};

const openByStatusType: Display = {
  layout: "list",
  taskGrouping: "statusType",
  viewOrdering: "priority",
  showCompletedTasks: "none",
  ...commonDefaults,
};

type ViewDisplay = { builtIn: Display; choices: DisplayChoices };

const teamView: ViewDisplay = {
  builtIn: {
    layout: "list",
    taskGrouping: "status",
    viewOrdering: "priority",
    showCompletedTasks: "all",
    ...commonDefaults,
  },
  choices: {
    layout: layoutChoices,
    taskGrouping: [
      { value: "status", label: "Status" },
      priorityGrouping,
      { value: "assignee", label: "Assignee" },
      holder,
      noGrouping,
    ],
    viewOrdering: orderings,
    showCompletedTasks: null,
  },
};

export const displayViews: Record<ViewType, ViewDisplay> = {
  allTasks: teamView,
  activeTasks: teamView,
  backlog: teamView,
  myTasks: {
    builtIn: openByStatusType,
    choices: myTasksChoices,
  },
  myTasksCreatedByMe: {
    builtIn: {
      layout: "list",
      taskGrouping: "none",
      viewOrdering: "dateCreated",
      showCompletedTasks: "all",
      ...commonDefaults,
    },
    choices: myTasksChoices,
  },
  myTasksSubscribedTo: {
    builtIn: openByStatusType,
    choices: myTasksChoices,
  },
  myTasksActivity: {
    builtIn: {
      layout: "list",
      taskGrouping: "activityDate",
      viewOrdering: "dateMyActivity",
      showCompletedTasks: "all",
      ...commonDefaults,
    },
    choices: {
      ...myTasksChoices,
      taskGrouping: [
        statusTypeGrouping,
        priorityGrouping,
        holder,
        { value: "activityDate", label: "Activity date" },
        noGrouping,
      ],
      viewOrdering: [
        ...orderings,
        { value: "dateMyActivity", label: "Recent activity" },
      ],
    },
  },
  outcomeTasks: {
    builtIn: {
      layout: "list",
      taskGrouping: "statusType",
      viewOrdering: "priority",
      showCompletedTasks: "all",
      ...commonDefaults,
      fieldTimeWithHolder: false,
    },
    choices: {
      layout: layoutChoices,
      taskGrouping: [
        { value: "statusType", label: "Status type" },
        { value: "status", label: "Status" },
        priorityGrouping,
        { value: "assignee", label: "Assignee" },
        noGrouping,
      ],
      viewOrdering: orderings,
      showCompletedTasks: myTasksChoices.showCompletedTasks,
    },
  },
};

export const sortOf = {
  priority: "priority",
  dateUpdated: "-updatedAt",
  dateCreated: "-createdAt",
  dateMyActivity: "-myActivityAt",
} as const satisfies Record<Ordering, TaskSort>;

export const taskSort = (display: Display) =>
  display.orderManually ? "manual" : sortOf[display.viewOrdering];

export function boardGrouping(
  grouping: Grouping,
  fallback: Grouping = "status",
): Grouping {
  return grouping === "none" ? fallback : grouping;
}

export type StoredDisplay = {
  personal: ViewPreferences | null;
  shared: ViewPreferences | null;
};

export function storedDisplay(
  records: readonly ViewPreferences[],
): StoredDisplay {
  return {
    personal: records.find((record) => record.type === "user") ?? null,
    shared: records.find((record) => record.type === "workspace") ?? null,
  };
}

export type LocalDisplay = {
  base: "personal" | "shared";
  changes: Partial<Display>;
};

export const untouched: LocalDisplay = { base: "personal", changes: {} };

export function withOrdering<T extends ViewPreferencesValues>(options: T) {
  const { orderManually, orderByRecentlyFinished, orderByTimeInStatus } =
    options;
  return orderManually ||
    orderByRecentlyFinished ||
    orderByTimeInStatus ||
    options.viewOrdering
    ? {
        ...options,
        orderManually: !!orderManually,
        orderByRecentlyFinished: !orderManually && !!orderByRecentlyFinished,
        orderByTimeInStatus:
          !orderManually && !orderByRecentlyFinished && !!orderByTimeInStatus,
      }
    : options;
}

function optionsOf(record: ViewPreferences | null): Partial<Display> {
  if (record === null) return {};
  const { viewOrderingDirection: _, ...options } = record.preferences;
  return withOrdering({
    ...(options.layout && { showTimeline: false }),
    ...options,
  } as Partial<Display>);
}

export function resolveDisplay(
  viewType: ViewType,
  stored: StoredDisplay,
  local: LocalDisplay,
): Display {
  return {
    ...displayViews[viewType].builtIn,
    ...optionsOf(stored.shared),
    ...(local.base === "personal" ? optionsOf(stored.personal) : {}),
    ...withOrdering(local.changes),
  };
}

export function savable(
  viewType: ViewType,
  options: Partial<Display>,
): Partial<Display> {
  const taken = viewPreferencesOf[viewType].shape;
  return Object.fromEntries(
    Object.entries(options).filter(([key]) => key in taken),
  );
}

export function viewDisplay(viewType: ViewType, display: Display) {
  const builtIn: Partial<Display> = {
    ...optionalDefaults,
    orderReversed: false,
  };
  return Object.fromEntries(
    Object.entries(savable(viewType, display)).filter(
      ([key, value]) => builtIn[key as keyof Display] !== value,
    ),
  );
}

export function personalSave(
  viewType: ViewType,
  stored: StoredDisplay,
  local: LocalDisplay,
): Partial<Display> {
  return savable(viewType, {
    ...(local.base === "personal" ? optionsOf(stored.personal) : {}),
    ...withOrdering(local.changes),
  });
}

export function creating(
  view: DisplayView,
  type: ViewPreferencesType,
  preferences: Partial<Display>,
): CreateViewPreferences {
  return { ...view, type, preferences } as CreateViewPreferences;
}
