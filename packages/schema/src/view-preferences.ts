import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey, projectNotFoundResponse } from "./projects.ts";

export const ViewPreferencesId = brandedId("ViewPreferencesId");
export type ViewPreferencesId = z.infer<typeof ViewPreferencesId>;

export const ViewPreferencesType = z
  .enum(["user", "workspace"])
  .openapi("ViewPreferencesType", {
    description:
      "`user` is the caller's own preferences for a view. `workspace` is the view's shared default, which anyone who can see the view writes.",
  });
export type ViewPreferencesType = z.infer<typeof ViewPreferencesType>;

export const TeamViewType = z.enum(["allTasks", "activeTasks", "backlog"]);
export type TeamViewType = z.infer<typeof TeamViewType>;

export const ViewType = z
  .enum([
    ...TeamViewType.options,
    "myTasks",
    "myTasksCreatedByMe",
    "myTasksSubscribedTo",
    "myTasksActivity",
    "outcomeTasks",
  ])
  .openapi("ViewType", {
    description:
      "`allTasks`, `activeTasks` and `backlog` are a project's task views. The others are the tabs of My tasks and a project's tasks.",
  });
export type ViewType = z.infer<typeof ViewType>;

const times = {
  fieldTimeInStatus: z.boolean(),
  fieldTimeWithHolder: z.boolean(),
  orderByTimeInStatus: z.boolean().openapi({
    description:
      "`true` orders by time in status, longest first, instead of `viewOrdering`.",
  }),
  orderByRecentlyFinished: z.boolean().openapi({
    description:
      "`true` orders by finish time, newest first, instead of `viewOrdering`.",
  }),
};

const rowFields = { fieldParent: z.boolean(), fieldSubTasks: z.boolean() };

const preferenceValues = {
  layout: z.enum(["list", "board"]),
  taskGrouping: z.enum([
    "status",
    "statusType",
    "priority",
    "assignee",
    "holder",
    "activityDate",
    "none",
  ]),
  viewOrdering: z.enum([
    "priority",
    "dateCreated",
    "dateUpdated",
    "dateMyActivity",
  ]),
  viewOrderingDirection: z.enum(["asc", "desc"]),
  orderReversed: z.boolean().openapi({
    description: "Reverses the chosen ordering when it is not manual.",
  }),
  showCompletedTasks: z.enum(["all", "none"]),
  fieldPriority: z.boolean(),
  fieldAssignee: z.boolean(),
  fieldLabels: z.boolean(),
  fieldLastHandoff: z.boolean(),
  showEmptyGroupsList: z.boolean(),
  showEmptyGroupsBoard: z.boolean(),
  showTimeline: z.boolean().openapi({
    description: "`true` shows the timeline instead of `layout`.",
  }),
  orderManually: z.boolean(),
  ...times,
  ...rowFields,
};

const {
  layout,
  taskGrouping,
  viewOrdering,
  viewOrderingDirection,
  orderReversed,
  showCompletedTasks,
  fieldPriority,
  fieldAssignee,
  fieldLabels,
  fieldLastHandoff,
  showEmptyGroupsList,
  showEmptyGroupsBoard,
  showTimeline,
} = preferenceValues;

const taskViewOrdering = viewOrdering.extract([
  "priority",
  "dateCreated",
  "dateUpdated",
]);

const myTasksPreferences = {
  taskGrouping: taskGrouping.extract([
    "statusType",
    "priority",
    "holder",
    "none",
  ]),
  viewOrdering: taskViewOrdering,
  viewOrderingDirection,
  orderReversed,
  showCompletedTasks,
  fieldPriority,
  fieldAssignee,
  fieldLabels,
  ...times,
  ...rowFields,
};

const myTasksTab = z.strictObject(myTasksPreferences).partial();

const teamView = z
  .strictObject({
    layout,
    taskGrouping: taskGrouping.extract([
      "status",
      "priority",
      "assignee",
      "holder",
      "none",
    ]),
    viewOrdering: taskViewOrdering,
    viewOrderingDirection,
    orderReversed,
    fieldPriority,
    fieldAssignee,
    fieldLabels,
    fieldLastHandoff,
    showEmptyGroupsList,
    showEmptyGroupsBoard,
    showTimeline,
    orderManually: preferenceValues.orderManually,
    ...times,
    ...rowFields,
  })
  .partial();

export const viewPreferencesOf = {
  allTasks: teamView,
  activeTasks: teamView,
  backlog: teamView,
  myTasks: myTasksTab,
  myTasksCreatedByMe: myTasksTab,
  myTasksSubscribedTo: myTasksTab,
  myTasksActivity: z
    .strictObject({
      ...myTasksPreferences,
      taskGrouping: taskGrouping.extract([
        "statusType",
        "priority",
        "activityDate",
        "holder",
        "none",
      ]),
      viewOrdering,
    })
    .partial(),
  outcomeTasks: z
    .strictObject({
      ...myTasksPreferences,
      layout,
      taskGrouping: taskGrouping.extract([
        "statusType",
        "status",
        "priority",
        "assignee",
        "none",
      ]),
    })
    .partial(),
} satisfies { [View in ViewType]: z.ZodType };

export const ViewPreferencesValues = z
  .object(preferenceValues)
  .partial()
  .openapi("ViewPreferencesValues", {
    description:
      "The keys and values the record's view type takes. A stored key or value the view type no longer takes is left out.",
  });
export type ViewPreferencesValues = z.infer<typeof ViewPreferencesValues>;

export const ViewPreferences = z
  .object({
    id: ViewPreferencesId,
    type: ViewPreferencesType,
    viewType: ViewType,
    projectId: z.nullable(ProjectId).openapi({
      description:
        "The project of an `allTasks`, `activeTasks` or `backlog` view. Null for the other view types.",
    }),
    preferences: ViewPreferencesValues,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi("ViewPreferences");
export type ViewPreferences = z.infer<typeof ViewPreferences>;

const projectKeyDescription =
  "A project key, or a key the project used before.";

function creating<View extends ViewType>(viewType: View) {
  return z.strictObject({
    type: ViewPreferencesType,
    viewType: z.literal(viewType),
    preferences: viewPreferencesOf[viewType],
  });
}

const ofProject = {
  project: ProjectKey.openapi({ description: projectKeyDescription }),
};

export const CreateViewPreferences = z
  .discriminatedUnion("viewType", [
    creating("allTasks").extend(ofProject),
    creating("activeTasks").extend(ofProject),
    creating("backlog").extend(ofProject),
    creating("myTasks"),
    creating("myTasksCreatedByMe"),
    creating("myTasksSubscribedTo"),
    creating("myTasksActivity"),
    creating("outcomeTasks"),
  ])
  .openapi("CreateViewPreferences", {
    description:
      "Each view type takes only its own keys and values. `allTasks`, `activeTasks` and `backlog` need `project`, and the other view types take none.",
  });
export type CreateViewPreferences = z.infer<typeof CreateViewPreferences>;

export const UpdateViewPreferences = z
  .strictObject({
    preferences: z.strictObject(preferenceValues).partial().openapi({
      description:
        "Replaces the stored preferences whole, and `{}` empties them. The record's view type takes only its own keys and values, as on create.",
    }),
  })
  .openapi("UpdateViewPreferences");
export type UpdateViewPreferences = z.infer<typeof UpdateViewPreferences>;

export const ViewPreferencesQuery = z
  .object({
    viewType: ViewType,
    project: ProjectKey.optional().openapi({
      description: `${projectKeyDescription} Required for \`allTasks\`, \`activeTasks\` and \`backlog\`, and refused for the other view types.`,
    }),
  })
  .refine(
    ({ viewType, project }) =>
      TeamViewType.safeParse(viewType).success === (project !== undefined),
    {
      error:
        "A project's task view needs a project, and only a project's task view takes one.",
      path: ["project"],
    },
  );
export type ViewPreferencesQuery = z.infer<typeof ViewPreferencesQuery>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const viewPreferencesParams = z.object({ id: ViewPreferencesId });
const recordNotFound = problemResponse(
  "No such record is visible to the caller: it is another person's own, or of a project the caller cannot see.",
);

export const listViewPreferencesRoute = createRoute({
  method: "get",
  path: "/api/v1/view-preferences",
  operationId: "listViewPreferences",
  security: authenticated,
  request: { query: ViewPreferencesQuery },
  responses: {
    200: {
      description:
        "The caller's own record and the shared default of the view, each when it exists.",
      ...json(z.object({ data: z.array(ViewPreferences) })),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: projectNotFoundResponse,
  },
});

export const createViewPreferencesRoute = createRoute({
  method: "post",
  path: "/api/v1/view-preferences",
  operationId: "createViewPreferences",
  description:
    "Saves a view's preferences: the caller's own with `user`, or the view's shared default with `workspace`. A record of the same type, view type, and project is replaced, so a retry converges.",
  security: authenticated,
  request: { body: { required: true, ...json(CreateViewPreferences) } },
  responses: {
    201: { description: "The saved record.", ...json(ViewPreferences) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: projectNotFoundResponse,
  },
});

export const updateViewPreferencesRoute = createRoute({
  method: "patch",
  path: "/api/v1/view-preferences/{id}",
  operationId: "updateViewPreferences",
  security: authenticated,
  request: {
    params: viewPreferencesParams,
    body: { required: true, ...json(UpdateViewPreferences) },
  },
  responses: {
    200: { description: "The updated record.", ...json(ViewPreferences) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: humansOnlyResponse,
    404: recordNotFound,
  },
});

export const deleteViewPreferencesRoute = createRoute({
  method: "delete",
  path: "/api/v1/view-preferences/{id}",
  operationId: "deleteViewPreferences",
  description:
    "Deletes the caller's own record, also of a project the caller no longer sees. A shared default is not deleted. Empty it with `{}` instead.",
  security: authenticated,
  request: { params: viewPreferencesParams },
  responses: {
    204: { description: "The record is gone, or was already." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: problemResponse(
      "`forbidden`: the record is a shared default, or the credentials lack the `tasks:write` scope. `humans-only`: the caller is an agent.",
    ),
    404: problemResponse(
      "Deprecated: a later release answers `204` instead. The record is another person's own, or of a project the caller cannot see.",
    ),
  },
});
