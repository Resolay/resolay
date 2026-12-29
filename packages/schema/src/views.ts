import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { LabelId } from "./labels.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey } from "./projects.ts";
import { StatusId } from "./status-id.ts";
import { IdempotencyKey, TaskListQuery } from "./tasks.ts";
import { ViewId } from "./view-id.ts";
import { TeamViewType, viewPreferencesOf } from "./view-preferences.ts";

export const optionalDefaults = {
  fieldParent: true,
  fieldSubTasks: true,
  fieldLastHandoff: false,
  fieldTimeInStatus: true,
  fieldTimeWithHolder: true,
  orderByTimeInStatus: false,
  orderByRecentlyFinished: false,
  orderManually: false,
  showTimeline: false,
} as const;

const personalDisplay = viewPreferencesOf.allTasks.omit({
  viewOrderingDirection: true,
});

const options = viewPreferencesOf.allTasks.shape;
const display = {
  layout: options.layout.unwrap().default("list"),
  taskGrouping: options.taskGrouping.unwrap().default("status"),
  viewOrdering: options.viewOrdering.unwrap().default("priority"),
  fieldPriority: options.fieldPriority.unwrap().default(true),
  fieldAssignee: options.fieldAssignee.unwrap().default(true),
  fieldLabels: options.fieldLabels.unwrap().default(true),
  showEmptyGroupsList: options.showEmptyGroupsList.unwrap().default(false),
  showEmptyGroupsBoard: options.showEmptyGroupsBoard.unwrap().default(true),
  fieldTimeInStatus: options.fieldTimeInStatus,
  fieldTimeWithHolder: options.fieldTimeWithHolder,
  orderByTimeInStatus: options.orderByTimeInStatus,
  orderByRecentlyFinished: options.orderByRecentlyFinished,
  orderManually: options.orderManually,
  orderReversed: options.orderReversed,
  showTimeline: options.showTimeline,
  fieldParent: options.fieldParent,
  fieldSubTasks: options.fieldSubTasks,
  fieldLastHandoff: options.fieldLastHandoff,
};

export const ViewDisplay = z.object(display).partial().openapi("ViewDisplay", {
  description:
    "How the view shows its tasks. A later version can leave out an option.",
});
export type ViewDisplay = z.infer<typeof ViewDisplay>;

const condition = <Field extends string, Value extends z.ZodType>(
  field: Field,
  value: Value,
) =>
  z.strictObject({
    field: z.literal(field),
    operator: z.enum(["is", "isNot"]),
    values: z.array(value).min(1).max(100),
  });

export const UpdatedWindow = z.enum(["last7", "older30", "older60", "older90"]);
export const updatedDays = {
  last7: 7,
  older30: 30,
  older60: 60,
  older90: 90,
} as const satisfies Record<z.infer<typeof UpdatedWindow>, number>;

export const ViewFilter = z
  .array(
    z.discriminatedUnion("field", [
      condition("status", StatusId),
      condition("assignee", z.union([z.enum(["me", "none"]), ActorId])),
      condition("holder", z.union([z.enum(["me", "none"]), ActorId])),
      condition("priority", z.enum(["0", "1", "2", "3", "4"])),
      condition("label", z.union([z.literal("none"), LabelId])),
      condition("project", z.union([z.literal("none"), OutcomeId])),
      condition("due", z.enum(["overdue", "soon", "none"])),
      z.strictObject({
        field: z.literal("updated"),
        operator: z.enum(["is", "isNot"]),
        values: z.tuple([UpdatedWindow]),
      }),
      condition(
        "pullRequest",
        z.enum(["open", "draft", "merged", "closed", "none"]),
      ),
      z.strictObject({
        field: z.literal("text"),
        operator: z.literal("is"),
        values: z.tuple([TaskListQuery.shape.q.unwrap()]),
      }),
    ]),
  )
  .refine(
    (filter) =>
      new Set(filter.map(({ field }) => field)).size === filter.length,
    "Each field appears at most once.",
  )
  .openapi("ViewFilter", {
    description:
      "Conditions that all hold, each field at most once. `is` matches any of the values and `isNot` none of them. `me` is whoever reads the view. `soon` is today to 7 days ahead, and `overdue` and `soon` leave finished tasks out. `updated` compares one window with the task's update date: `last7` is today through 7 days ago, and `older30`, `older60` and `older90` are strictly before the date that many days ago. For `pullRequest`, `open` leaves drafts out, and a task whose linked pull requests show no details has none of the values.",
  });
export type ViewFilter = z.infer<typeof ViewFilter>;

export const ViewCondition = z
  .looseObject({
    field: z.string(),
    operator: z.string(),
    values: z.array(z.string()),
  })
  .openapi("ViewCondition", {
    description:
      "One condition of a view's filter. A later version can add fields and operators, so show no tasks when you do not know the whole condition, also its values and any other key.",
  });
export type ViewCondition = z.infer<typeof ViewCondition>;

const name = z.string().trim().min(1).max(80);

export const SavedView = z
  .object({
    id: ViewId,
    teamId: ProjectId,
    ownerId: ActorId,
    name: z.string(),
    shared: z.boolean().openapi({
      description:
        "True for everyone who can read the team, false for the owner only.",
    }),
    viewType: TeamViewType.openapi({
      description: "The list that the filter starts from.",
    }),
    filter: z.array(ViewCondition),
    display: ViewDisplay,
    personalDisplay: personalDisplay.strip().optional(),
    timeZone: z.string().openapi({
      description: "The time zone whose days `due` and `updated` use.",
    }),
    missing: z.array(z.string()).openapi({
      description:
        "The fields of the filter that name a status, label, person, agent or project that is gone. A project outside the team is also missing.",
    }),
    version: z.int().positive(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    updatedById: ActorId,
  })
  .openapi("SavedView");
export type SavedView = z.infer<typeof SavedView>;

function namesTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone });
    return /^[a-z]/i.test(timeZone);
  } catch {
    return false;
  }
}

const writable = z.strictObject({
  name,
  shared: z.boolean(),
  filter: ViewFilter,
  display: z.strictObject(display).openapi({
    description: "An option that is left out gets its default.",
  }),
});

export const CreateView = writable
  .extend({
    teamId: ProjectId,
    shared: writable.shape.shared.default(false),
    viewType: TeamViewType.default("allTasks"),
    filter: ViewFilter.default([]).openapi({ default: [] }),
    display: writable.shape.display.default(writable.shape.display.parse({})),
    timeZone: z
      .string()
      .refine(namesTimeZone, "Unknown time zone.")
      .default("UTC")
      .openapi({ description: "An IANA name, such as `Europe/Berlin`." }),
  })
  .openapi("CreateView");
export type CreateView = z.infer<typeof CreateView>;

export const UpdateView = writable
  .partial()
  .extend({ personalDisplay: personalDisplay.optional() })
  .openapi("UpdateView", {
    description:
      "Send personalDisplay alone to change your choices ({} resets them), or replace any other fields in full.",
  });
export type UpdateView = z.infer<typeof UpdateView>;

export const ViewListQuery = PageQuery.extend({
  team: ProjectKey.optional().openapi({
    description:
      "A team key, or a key the team used before. Without it, the views of every team the caller can read.",
  }),
});
export type ViewListQuery = z.infer<typeof ViewListQuery>;

const params = z.object({ id: ViewId });
const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const answer = {
  description: "The view.",
  headers: {
    ETag: {
      description: 'The version of the view, such as "3".',
      schema: { type: "string" as const },
    },
  },
  ...json(SavedView),
};
const readErrors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: missingScopeResponse,
  404: problemResponse("No such view is visible to the caller."),
};
const writeErrors = {
  ...readErrors,
  403: problemResponse(
    "The caller can read the view and not change it this way, the credentials lack the `tasks:write` scope, or the origin does not match.",
  ),
};
const teamNotFound = problemResponse("No such team is visible to the caller.");

export const listViewsRoute = createRoute({
  method: "get",
  path: "/api/v1/views",
  operationId: "listViews",
  security: authenticated,
  request: { query: ViewListQuery },
  responses: {
    200: {
      description: "Shared views and the caller's own, newest first.",
      ...json(page(SavedView)),
    },
    ...readErrors,
    404: teamNotFound,
  },
});

export const createViewRoute = createRoute({
  method: "post",
  path: "/api/v1/views",
  operationId: "createView",
  security: authenticated,
  request: {
    headers: z.object({ "idempotency-key": IdempotencyKey.optional() }),
    body: { required: true, ...json(CreateView) },
  },
  responses: {
    201: answer,
    ...writeErrors,
    404: teamNotFound,
    409: problemResponse("idempotency-key-in-use"),
    422: problemResponse("idempotency-key-reused"),
  },
});

export const getViewRoute = createRoute({
  method: "get",
  path: "/api/v1/views/{id}",
  operationId: "getView",
  security: authenticated,
  request: { params },
  responses: { 200: answer, ...readErrors },
});

const guarded = z.object({
  "if-match": z
    .string()
    .regex(/^(\*|"[0-9]+")$/)
    .optional()
    .openapi({ description: "The view's ETag or *." }),
});
const stale = problemResponse(
  "precondition-failed carries the current version.",
);

export const updateViewRoute = createRoute({
  method: "patch",
  path: "/api/v1/views/{id}",
  operationId: "updateView",
  security: authenticated,
  request: {
    params,
    headers: guarded,
    body: { required: true, ...json(UpdateView) },
  },
  responses: {
    200: answer,
    ...writeErrors,
    412: stale,
  },
});

export const deleteViewRoute = createRoute({
  method: "delete",
  path: "/api/v1/views/{id}",
  operationId: "deleteView",
  security: authenticated,
  request: { params, headers: guarded },
  responses: {
    204: { description: "The view is gone." },
    ...writeErrors,
    412: stale,
  },
});
