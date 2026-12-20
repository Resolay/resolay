import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  humansOnlyResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey, projectNotFoundResponse } from "./projects.ts";
import { teamInput } from "./team-input.ts";

export const ViewPreferencesId = z
  .uuid()
  .brand<"ViewPreferencesId">()
  .openapi("ViewPreferencesId");
export type ViewPreferencesId = z.infer<typeof ViewPreferencesId>;

export const ViewPreferencesType = z
  .enum(["user", "workspace"])
  .openapi("ViewPreferencesType", {
    description:
      "`user` is the caller's own preferences for a view. `workspace` is the view's shared default, which anyone who can see the view writes.",
  });
export type ViewPreferencesType = z.infer<typeof ViewPreferencesType>;

export const ViewType = z
  .enum([
    "allTasks",
    "myTasks",
    "myTasksCreatedByMe",
    "myTasksSubscribedTo",
    "myTasksActivity",
  ])
  .openapi("ViewType", {
    description:
      "`allTasks` is a project's task view. The others are the tabs of My tasks.",
  });
export type ViewType = z.infer<typeof ViewType>;

const preferenceValues = {
  layout: z.enum(["list", "board"]),
  taskGrouping: z.enum([
    "status",
    "statusType",
    "priority",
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
  showCompletedTasks: z.enum(["all", "none"]),
  fieldPriority: z.boolean(),
  fieldAssignee: z.boolean(),
};

const {
  layout,
  taskGrouping,
  viewOrdering,
  viewOrderingDirection,
  showCompletedTasks,
  fieldPriority,
  fieldAssignee,
} = preferenceValues;

const taskViewOrdering = viewOrdering.extract([
  "priority",
  "dateCreated",
  "dateUpdated",
]);

const myTasksPreferences = {
  taskGrouping: taskGrouping.extract(["statusType", "priority", "none"]),
  viewOrdering: taskViewOrdering,
  viewOrderingDirection,
  showCompletedTasks,
  fieldPriority,
  fieldAssignee,
};

const myTasksTab = z.strictObject(myTasksPreferences).partial();

export const viewPreferencesOf = {
  allTasks: z
    .strictObject({
      layout,
      taskGrouping: taskGrouping.extract(["status", "priority", "none"]),
      viewOrdering: taskViewOrdering,
      viewOrderingDirection,
      fieldPriority,
      fieldAssignee,
    })
    .partial(),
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
        "none",
      ]),
      viewOrdering,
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
        "The project of an `allTasks` view. Null for the other view types.",
    }),
    teamId: z.nullable(ProjectId).optional(),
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

export const CreateViewPreferences = z
  .discriminatedUnion("viewType", [
    creating("allTasks").extend({
      project: ProjectKey.openapi({ description: projectKeyDescription }),
    }),
    creating("myTasks"),
    creating("myTasksCreatedByMe"),
    creating("myTasksSubscribedTo"),
    creating("myTasksActivity"),
  ])
  .openapi("CreateViewPreferences", {
    description:
      "Each view type takes only its own keys and values. `allTasks` needs `project`, and the other view types take none.",
  });
export type CreateViewPreferences = z.infer<typeof CreateViewPreferences>;

const [allTasksView, ...otherViews] = CreateViewPreferences.options;

const CreateViewPreferencesRequest = teamInput(
  z
    .discriminatedUnion("viewType", [
      allTasksView
        .partial({ project: true })
        .extend({ team: ProjectKey.optional() }),
      ...otherViews,
    ])
    .transform((data, context): CreateViewPreferences => {
      if (data.viewType !== "allTasks") return data;
      const { team, project, ...fields } = data;
      const key = team ?? project;
      if (key === undefined) {
        context.addIssue({
          code: "custom",
          path: ["project"],
          message: "Provide team or project for an allTasks view.",
        });
        return z.NEVER;
      }
      return { ...fields, project: key };
    })
    .openapi("CreateViewPreferences", {
      description:
        "Each view type takes only its own keys and values. An allTasks view requires either team or project.",
    }),
  "project",
  "team",
);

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
      description: `${projectKeyDescription} Required for \`allTasks\`, and refused for the other view types.`,
    }),
  })
  .refine(
    ({ viewType, project }) =>
      (viewType === "allTasks") === (project !== undefined),
    {
      error:
        "A project's task view needs a project, and only a project's task view takes one.",
      path: ["project"],
    },
  );
export type ViewPreferencesQuery = z.infer<typeof ViewPreferencesQuery>;

const ViewPreferencesRequest = teamInput(
  z
    .object({
      ...ViewPreferencesQuery.shape,
      team: ProjectKey.optional(),
    })
    .superRefine(({ viewType, project, team }, context) => {
      if (
        (viewType === "allTasks") ===
        (project !== undefined || team !== undefined)
      )
        return;
      context.addIssue({
        code: "custom",
        path: [team === undefined ? "project" : "team"],
        message:
          "A team's task view needs a team, and only a team's task view takes one.",
      });
    })
    .overwrite(({ team, project, ...query }) => ({
      ...query,
      project: team ?? project,
    })),
  "project",
  "team",
);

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
  request: { query: ViewPreferencesRequest },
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
  request: { body: { required: true, ...json(CreateViewPreferencesRequest) } },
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
      "The record is another person's own, or of a project the caller cannot see.",
    ),
  },
});
