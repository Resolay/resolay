import {
  type CreateView,
  page,
  SavedView,
  updateWorkspaceViewRoute,
  type ViewCondition,
  ViewDisplay,
  ViewFilter,
  viewPreferencesOf,
  WorkspaceView,
  WorkspaceViewFilter,
} from "@resolay/schema";
import {
  type Display,
  type DisplayOrder,
  displayViews,
  shownLayout,
} from "./display-options.ts";
import {
  filterKeys,
  filtersFromSearch,
  filterValues,
  hasCondition,
  type TaskFilters,
} from "./task-filters.ts";

export const viewFilterOf = (filters: TaskFilters): ViewFilter =>
  ViewFilter.parse([
    ...filterKeys
      .filter((field) => filters[field].length > 0)
      .map((field) => ({
        field,
        operator: filters.not.includes(field) ? "isNot" : "is",
        values: filters[field],
      })),
    ...(filters.q
      ? [{ field: "text", operator: "is", values: [filters.q] }]
      : []),
  ]);

export function filtersOfView(
  conditions: readonly ViewCondition[],
): TaskFilters | null {
  const known = ViewFilter.safeParse(conditions);
  if (!known.success) return null;
  return filtersFromSearch(
    Object.fromEntries(
      known.data.map(({ field, operator, values }) =>
        field === "text"
          ? ["q", values[0]]
          : [field, `${operator === "isNot" ? "!" : ""}${values.join(",")}`],
      ),
    ),
  );
}

const ViewPage = page(SavedView);

export const isKnownList = (at: unknown) => ViewPage.safeParse(at).success;

const KnownView = SavedView.extend({
  filter: ViewFilter,
  display: ViewDisplay.strict(),
});

export const isKnownView = (at: unknown) => KnownView.safeParse(at).success;

const parts = { version: true, filter: true, display: true } as const;
const KnownDraft = KnownView.pick(parts)
  .partial({ display: true })
  .strict()
  .optional();
export type ViewDraft = Pick<CreateView, "filter"> &
  Partial<Pick<CreateView, "display">> &
  Pick<SavedView, "version">;

export const isKnownDraft = (at: unknown): at is ViewDraft | undefined =>
  KnownDraft.safeParse(at).success;

export const displayOf = ({ viewType, display }: SavedView) =>
  ({ ...displayViews[viewType].builtIn, ...display }) as Display;

const shownDisplay = (display: Display) => {
  const { viewOrdering, layout, orderManually, orderReversed, ...shown } =
    display;
  const ordering = orderManually
    ? "manual"
    : shown.orderByRecentlyFinished
      ? "recentlyFinished"
      : shown.orderByTimeInStatus || viewOrdering;
  return JSON.stringify([
    shown,
    ordering,
    !orderManually && !!orderReversed,
    shownLayout({ ...shown, layout }),
  ]);
};

export const sameDisplay = (a: Display, b: Display) =>
  shownDisplay(a) === shownDisplay(b);

const comparable = (filter: readonly ViewCondition[]) =>
  filter
    .map((c) => JSON.stringify([c.field, c.operator, c.values.toSorted()]))
    .sort()
    .join("\n");

export const viewTextOf = ({ filter }: SavedView) =>
  filter.find(({ field }) => field === "text")?.values[0];

export const sameFilter = (a: SavedView, b: SavedView | ViewDraft) =>
  comparable(a.filter) === comparable(b.filter);

export const isChanged = (view: SavedView, draft: ViewDraft) =>
  !sameFilter(view, draft) ||
  !sameDisplay(displayOf(view), displayOf({ ...view, ...draft }));

export const workspaceFields = [
  "team",
  "statusType",
  "assignee",
  "holder",
  "priority",
  "label",
  "project",
  "due",
  "updated",
] as const;

export function workspaceFilterFromAddress(input: unknown) {
  const parsed = WorkspaceViewFilter.safeParse(
    input === undefined ? [] : input,
  );
  return parsed.success &&
    parsed.data.every(
      ({ field, operator, values }) =>
        values.length > 0 && workspaceFieldEditable({ field, operator }),
    )
    ? parsed.data
    : null;
}

export function workspaceFilterControls(
  filter: WorkspaceViewFilter,
): TaskFilters {
  const controls: TaskFilters = filtersFromSearch({});
  for (const { field, values, operator } of filter) {
    if (field === "text") controls.q = values[0];
    else {
      controls[field] = values;
      if (operator === "isNot") controls.not.push(field);
    }
  }
  return controls;
}

export const workspaceFilterOf = (filters: TaskFilters) =>
  WorkspaceViewFilter.parse([
    ...workspaceFields
      .filter((field) => hasCondition(filters, field))
      .map((field) => ({
        field,
        operator: filters.not.includes(field) ? "isNot" : "is",
        values: filterValues(filters, field),
      })),
    ...(filters.q
      ? [{ field: "text", operator: "is", values: [filters.q] }]
      : []),
  ]);

export const workspaceFieldEditable = ({
  field,
  operator,
}: Pick<ViewCondition, "field" | "operator">) =>
  field === "text"
    ? operator === "is"
    : workspaceFields.some((key) => key === field);

const workspaceDraft = updateWorkspaceViewRoute.request.body.content[
  "application/json"
].schema
  .pick({ filter: true, removeFields: true })
  .required()
  .extend({ version: WorkspaceView.shape.version })
  .optional();
export const readWorkspaceDraft = (draft: unknown) =>
  workspaceDraft.safeParse(draft);
export type WorkspaceDraft = NonNullable<
  ReturnType<typeof workspaceDraft.parse>
>;

const workspaceOrder = viewPreferencesOf.allTasks
  .pick({
    viewOrdering: true,
    orderByTimeInStatus: true,
    orderByRecentlyFinished: true,
    orderReversed: true,
  })
  .required()
  .strip();
export const readWorkspaceOrder = (order: unknown) =>
  workspaceOrder.safeParse(order).data;
export const workspaceOrderOf = ({
  orderReversed = false,
  ...display
}: DisplayOrder) => workspaceOrder.parse({ ...display, orderReversed });

export const workspaceGroupings = [
  ["statusType", "Status type"],
  ["team", "Team"],
  ["assignee", "Assignee"],
  ["priority", "Priority"],
  ["project", "Project"],
] as const;
export type WorkspaceGrouping = (typeof workspaceGroupings)[number][0];
export const workspaceGroupingOf = (value: unknown) =>
  workspaceGroupings.find(([grouping]) => grouping === value)?.[0];
export const savedGroupingOf = ({
  taskGrouping,
  groupByProject,
}: WorkspaceView["display"]): WorkspaceGrouping =>
  taskGrouping === "none" && groupByProject
    ? "project"
    : (workspaceGroupingOf(taskGrouping) ?? "statusType");
export const groupingChoice = (group: WorkspaceGrouping) =>
  group === "project"
    ? ({ taskGrouping: "none", groupByProject: true } as const)
    : { taskGrouping: group, groupByProject: undefined };

export const patchWorkspaceFilter = (
  base: WorkspaceViewFilter,
  next: WorkspaceViewFilter,
) => ({
  filter: next.filter(
    (condition) =>
      !base.some((old) => comparable([old]) === comparable([condition])),
  ),
  removeFields: base
    .filter(({ field }) => !next.some((condition) => condition.field === field))
    .map(({ field }) => field),
});

export const applyWorkspacePatch = (
  base: WorkspaceViewFilter,
  { filter, removeFields }: Omit<WorkspaceDraft, "version">,
) =>
  base
    .filter(
      ({ field }) =>
        !removeFields.includes(field) && !filter.some((c) => c.field === field),
    )
    .concat(filter);
