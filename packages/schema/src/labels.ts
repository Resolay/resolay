import { createRoute, z } from "@hono/zod-openapi";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { Color, ProjectId, ProjectKey } from "./projects.ts";

import { teamInput } from "./team-input.ts";

export const LabelGroupId = z
  .uuid()
  .brand<"LabelGroupId">()
  .openapi("LabelGroupId");
export type LabelGroupId = z.infer<typeof LabelGroupId>;

export const LabelId = z.uuid().brand<"LabelId">().openapi("LabelId");
export type LabelId = z.infer<typeof LabelId>;

const scopeDescription =
  "The project it belongs to. Null means workspace-wide, visible in every project.";

export const LabelGroup = z
  .object({
    id: LabelGroupId,
    projectId: z.nullable(ProjectId).openapi({ description: scopeDescription }),
    teamId: z.nullable(ProjectId).optional(),
    name: z.string(),
  })
  .openapi("LabelGroup", {
    description: "A task carries at most one label from each group.",
  });
export type LabelGroup = z.infer<typeof LabelGroup>;

export const Label = z
  .object({
    id: LabelId,
    groupId: z.nullable(LabelGroupId),
    projectId: z.nullable(ProjectId).openapi({ description: scopeDescription }),
    teamId: z.nullable(ProjectId).optional(),
    name: z.string(),
    color: Color,
  })
  .openapi("Label");
export type Label = z.infer<typeof Label>;

export const LabelName = z.string().trim().min(1).max(50);

const LabelScope = z.nullable(ProjectId).default(null).openapi({
  description:
    "The project it belongs to. Null or absent makes it workspace-wide, which needs a workspace admin.",
});

export const CreateLabelGroup = z
  .object({ name: LabelName, projectId: LabelScope })
  .openapi("CreateLabelGroup");
export type CreateLabelGroup = z.infer<typeof CreateLabelGroup>;

export const UpdateLabelGroup = z
  .strictObject({ name: LabelName })
  .openapi("UpdateLabelGroup");
export type UpdateLabelGroup = z.infer<typeof UpdateLabelGroup>;

export const CreateLabel = z
  .object({
    name: LabelName,
    color: Color,
    groupId: z.nullable(LabelGroupId).default(null).openapi({
      description:
        "A group of the label's own scope: of the same project for a project label, or workspace-wide for a workspace-wide label.",
    }),
    projectId: LabelScope,
    replaceProjectLabels: z.boolean().default(false).openapi({
      description:
        "For a workspace-wide label: true converts the project labels that hold its name into it. Every task that carries one of them gets the new label instead, with a history entry and `task.updated`, and the project labels are deleted. Without it, those project labels answer `409 name-taken`. Ignored for a project label.",
    }),
  })
  .openapi("CreateLabel");
export type CreateLabel = z.infer<typeof CreateLabel>;

const TeamLabelScope = z.nullable(ProjectId).optional();

const CreateLabelGroupRequest = teamInput(
  z
    .object({ ...CreateLabelGroup.shape, teamId: TeamLabelScope })
    .transform(({ projectId, teamId, ...fields }) => ({
      ...fields,
      projectId: teamId === undefined ? projectId : teamId,
    }))
    .openapi("CreateLabelGroup"),
  "projectId",
  "teamId",
);

export const CreateLabelRequest = teamInput(
  z
    .object({ ...CreateLabel.shape, teamId: TeamLabelScope })
    .transform(({ projectId, teamId, ...fields }) => ({
      ...fields,
      projectId: teamId === undefined ? projectId : teamId,
    }))
    .openapi("CreateLabel"),
  "projectId",
  "teamId",
);

export const UpdateLabel = z
  .strictObject({
    name: LabelName,
    color: Color,
    groupId: z.nullable(LabelGroupId).openapi({
      description:
        "A group of the label's own scope, or null to ungroup the label. The tasks that carry the label follow it into the group.",
    }),
  })
  .partial()
  .extend({
    replaceProjectLabels: z.boolean().default(false).openapi({
      description:
        "For a workspace-wide label renamed onto a name that project labels hold: true converts those project labels into it, as `replaceProjectLabels` does on create. Without it, they answer `409 name-taken`. Ignored for a project label.",
    }),
  })
  .openapi("UpdateLabel");
export type UpdateLabel = z.infer<typeof UpdateLabel>;

export const LabelScopeQuery = PageQuery.extend({
  project: ProjectKey.optional().openapi({
    description:
      "A project key. The list then holds that project's entries as well as the workspace-wide ones.",
  }),
});

export const LabelScopeInput = LabelScopeQuery.extend({
  team: ProjectKey.optional(),
});

const LabelScopeRequest = teamInput(
  LabelScopeInput.overwrite(({ team, project, ...query }) => ({
    ...query,
    project: team ?? project,
  })),
  "project",
  "team",
);

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});

const projectNotFound = problemResponse(
  "No such project is visible to the caller.",
);
const manageForbidden = problemResponse(
  "A project-scoped entry needs a project admin or a workspace admin, and a workspace-wide one needs a workspace admin. Or the credentials lack the `tasks:write` scope, or the origin does not match.",
);
const groupNotFound = problemResponse(
  "No such label group is visible to the caller.",
);
const labelNotFound = problemResponse(
  "No such label is visible to the caller.",
);
const nameTaken = problemResponse(
  "`name-taken`: the name is in use. Two entries of one scope never share a name, and neither do a workspace-wide entry and an entry of any project. Entries of two different projects may.",
);

export const listLabelGroupsRoute = createRoute({
  method: "get",
  path: "/api/v1/label-groups",
  operationId: "listLabelGroups",
  security: authenticated,
  request: { query: LabelScopeRequest },
  responses: {
    200: {
      description:
        "Workspace-wide label groups, and the project's when `project` is given.",
      ...json(page(LabelGroup)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: projectNotFound,
  },
});

export const createLabelGroupRoute = createRoute({
  method: "post",
  path: "/api/v1/label-groups",
  operationId: "createLabelGroup",
  security: authenticated,
  request: { body: { required: true, ...json(CreateLabelGroupRequest) } },
  responses: {
    201: { description: "The label group.", ...json(LabelGroup) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: manageForbidden,
    404: projectNotFound,
    409: nameTaken,
  },
});

export const updateLabelGroupRoute = createRoute({
  method: "patch",
  path: "/api/v1/label-groups/{id}",
  operationId: "updateLabelGroup",
  security: authenticated,
  request: {
    params: z.object({ id: LabelGroupId }),
    body: { required: true, ...json(UpdateLabelGroup) },
  },
  responses: {
    200: { description: "The renamed label group.", ...json(LabelGroup) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: manageForbidden,
    404: groupNotFound,
    409: nameTaken,
  },
});

export const listLabelsRoute = createRoute({
  method: "get",
  path: "/api/v1/labels",
  operationId: "listLabels",
  security: authenticated,
  request: { query: LabelScopeRequest },
  responses: {
    200: {
      description:
        "Workspace-wide labels, and the project's when `project` is given.",
      ...json(page(Label)),
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: missingScopeResponse,
    404: projectNotFound,
  },
});

export const createLabelRoute = createRoute({
  method: "post",
  path: "/api/v1/labels",
  operationId: "createLabel",
  security: authenticated,
  request: { body: { required: true, ...json(CreateLabelRequest) } },
  responses: {
    201: { description: "The label.", ...json(Label) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: manageForbidden,
    404: problemResponse(
      "No such project or label group is visible to the caller.",
    ),
    409: problemResponse(
      "`name-taken`: the name is in use. Two labels of one scope never share a name, and neither do a workspace-wide label and a label of any project. Labels of two different projects may. When only project labels hold the name of a new workspace-wide label, the problem's `detail` says that `replaceProjectLabels: true` converts them. `labels-would-share-group`: with `replaceProjectLabels`, a task that carries one of those project labels already carries a label of the new label's group; the problem's `tasks` lists them.",
    ),
    422: problemResponse(
      "The label group belongs to another project, or to the workspace while the label belongs to a project, or the other way round.",
    ),
  },
});

const labelParams = z.object({ id: LabelId });

export const updateLabelRoute = createRoute({
  method: "patch",
  path: "/api/v1/labels/{id}",
  operationId: "updateLabel",
  security: authenticated,
  request: {
    params: labelParams,
    body: { required: true, ...json(UpdateLabel) },
  },
  responses: {
    200: { description: "The updated label.", ...json(Label) },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: manageForbidden,
    404: problemResponse(
      "No such label, or no such label group, is visible to the caller.",
    ),
    409: problemResponse(
      "`name-taken`: another label of the same scope, or a workspace-wide label for a project label, or a project label for a workspace-wide one, has this name. When only project labels hold the new name of a workspace-wide label, the problem's `detail` says that `replaceProjectLabels: true` converts them. `labels-would-share-group`: some tasks would carry two labels of the label's group, through the move or through the conversion; the problem's `tasks` lists them.",
    ),
    422: problemResponse(
      "The label group belongs to another project, or to the workspace while the label belongs to a project, or the other way round.",
    ),
  },
});

export const deleteLabelRoute = createRoute({
  method: "delete",
  path: "/api/v1/labels/{id}",
  operationId: "deleteLabel",
  security: authenticated,
  request: { params: labelParams },
  responses: {
    204: {
      description:
        "The label is gone. Every task that carried it lost it through a task write, with a history entry and `task.updated`.",
    },
    400: validationResponse,
    401: unauthenticatedResponse,
    403: manageForbidden,
    404: labelNotFound,
  },
});
