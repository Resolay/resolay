import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import {
  Color,
  ProjectId,
  projectNotFoundResponse,
  projectParams,
  settingsForbiddenResponse,
} from "./projects.ts";

export const StatusId = z.uuid().brand<"StatusId">().openapi("StatusId");
export type StatusId = z.infer<typeof StatusId>;

export const StatusType = z
  .enum(["triage", "backlog", "unstarted", "started", "completed", "canceled"])
  .openapi("StatusType");
export type StatusType = z.infer<typeof StatusType>;

export const defaultStatusColors = {
  triage: "#82868e",
  backlog: "#82868e",
  unstarted: "#82868e",
  started: "#ad8100",
  completed: "#2e9e52",
  canceled: "#82868e",
} as const satisfies Record<StatusType, string>;

export const StatusName = z.string().trim().min(1).max(50);

export const StatusPosition = z.number().int().min(0).openapi({
  description:
    "The zero-based place in the project's status order. Other statuses shift to make room, and a value past the end means the end.",
});

export const Status = z
  .object({
    id: StatusId,
    projectId: ProjectId,
    teamId: ProjectId.optional(),
    name: z.string(),
    type: StatusType,
    color: Color,
    position: z.number().int().min(0),
  })
  .openapi("Status");
export type Status = z.infer<typeof Status>;

export const CreateStatus = z
  .object({
    name: StatusName,
    type: StatusType,
    color: Color,
    position: StatusPosition.optional(),
  })
  .openapi("CreateStatus");
export type CreateStatus = z.infer<typeof CreateStatus>;

export const UpdateStatus = z
  .strictObject({ name: StatusName, color: Color, position: StatusPosition })
  .partial()
  .openapi("UpdateStatus", {
    description: "The type never changes, so it is not accepted here.",
  });
export type UpdateStatus = z.infer<typeof UpdateStatus>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const statusParams = z.object({ id: StatusId });
const statusNotFound = problemResponse(
  "No such status is in a project visible to the caller.",
);
const nameTaken = problemResponse(
  "Another status of the project has this name.",
);

export const listStatusesRoute = createRoute({
  method: "get",
  path: "/api/v1/projects/{key}/statuses",
  operationId: "listStatuses",
  security: authenticated,
  request: { params: projectParams },
  responses: {
    200: {
      description: "The project's statuses in order.",
      ...json(z.object({ data: z.array(Status) })),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: projectNotFoundResponse,
  },
});

export const createStatusRoute = createRoute({
  method: "post",
  path: "/api/v1/projects/{key}/statuses",
  operationId: "createStatus",
  security: authenticated,
  request: {
    params: projectParams,
    body: { required: true, ...json(CreateStatus) },
  },
  responses: {
    201: {
      description: "The status, placed at `position` or at the end.",
      ...json(Status),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: projectNotFoundResponse,
    409: nameTaken,
  },
});

export const updateStatusRoute = createRoute({
  method: "patch",
  path: "/api/v1/statuses/{id}",
  operationId: "updateStatus",
  security: authenticated,
  request: {
    params: statusParams,
    body: { required: true, ...json(UpdateStatus) },
  },
  responses: {
    200: { description: "The updated status.", ...json(Status) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: statusNotFound,
    409: nameTaken,
  },
});

export const deleteStatusRoute = createRoute({
  method: "delete",
  path: "/api/v1/statuses/{id}",
  operationId: "deleteStatus",
  security: authenticated,
  request: {
    params: statusParams,
    query: z.object({
      moveTo: StatusId.openapi({
        description:
          "Another status of the same project, which receives this status's tasks.",
      }),
    }),
  },
  responses: {
    204: { description: "The status is gone." },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: settingsForbiddenResponse,
    404: statusNotFound,
    409: problemResponse(
      "This is the project's last status of its type. Only `triage` may run out.",
    ),
    422: problemResponse(
      "`moveTo` is this status, or not a status of the same project.",
    ),
  },
});
