import { createRoute, z } from "@hono/zod-openapi";
import { authenticated, unauthenticatedResponse } from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { ProjectId, ProjectKey } from "./projects.ts";

const id = brandedId("TemplateId");
export const TemplateFields = z.strictObject({
  name: z.string().trim().min(1).max(80),
  title: z.string().trim().max(500),
  description: z.string().max(10_000),
});
const identity = { id, teamId: ProjectId, version: z.int().positive() };
export const TaskTemplate = z
  .object({ ...TemplateFields.shape, ...identity })
  .openapi("TaskTemplate");
export type TaskTemplate = z.infer<typeof TaskTemplate>;

const patch = TemplateFields.partial();
export type UpdateTemplate = z.infer<typeof patch>;
const create = TemplateFields.extend({
  teamId: ProjectId,
  title: TemplateFields.shape.title.default(""),
  description: TemplateFields.shape.description.default(""),
});
const path = "/api/v1/templates";
const collection = { path, security: authenticated } as const;
const item = { path: `${path}/{id}` as const, security: authenticated };
const tag = /^(\*|"[0-9]+")$/;
const guarded = {
  params: z.object({ id }),
  headers: z.object({ "if-match": z.string().regex(tag).optional() }),
};
const json = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
});
const headers = { ETag: { schema: { type: "string" as const } } };
const answer = { description: "Template.", headers, ...json(TaskTemplate) };
const list = { description: "Templates by name.", ...json(page(TaskTemplate)) };
const errors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: problemResponse("The caller lacks permission for this operation."),
  404: problemResponse("No such team or template is visible."),
};
const writeErrors = {
  ...errors,
  409: problemResponse("name-taken"),
};

const stale = problemResponse("precondition-failed");
export const listTemplatesRoute = createRoute({
  ...collection,
  method: "get",
  operationId: "listTemplates",
  request: { query: z.object({ team: ProjectKey }) },
  responses: { 200: list, ...errors },
});
export const createTemplateRoute = createRoute({
  ...collection,
  method: "post",
  operationId: "createTemplate",
  request: { body: { required: true, ...json(create) } },
  responses: { 201: answer, ...writeErrors },
});
export const updateTemplateRoute = createRoute({
  ...item,
  method: "patch",
  operationId: "updateTemplate",
  request: { ...guarded, body: { required: true, ...json(patch) } },
  responses: { 200: answer, ...writeErrors, 412: stale },
});
export const deleteTemplateRoute = createRoute({
  ...item,
  method: "delete",
  operationId: "deleteTemplate",
  request: guarded,
  responses: {
    204: { description: "Template deleted." },
    ...errors,
    412: stale,
  },
});
