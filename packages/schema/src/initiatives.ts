import { createRoute, z } from "@hono/zod-openapi";
import { ActorId } from "./actors.ts";
import {
  authenticated,
  missingScopeResponse,
  unauthenticatedResponse,
} from "./auth.ts";
import { brandedId } from "./branded-id.ts";
import { fromYearOne } from "./dates.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse, validationResponse } from "./problem.ts";
import { BooleanQuery, IdempotencyKey, TaskId } from "./tasks.ts";

export const planningNotice =
  "Planning is not available yet, so this answers 503 planning-suspended.";

export const replayNotice =
  "This was saved by an earlier request with the same key. It may have changed since.";

export const InitiativeId = brandedId("InitiativeId");
export type InitiativeId = z.infer<typeof InitiativeId>;

const fields = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(/[^\s\u0085]/),
  goal: z
    .string()
    .regex(/[^\s\u0085]/)
    .openapi({ description: "Markdown." }),
  ownerId: ActorId,
  targetOn: fromYearOne(z.iso.date()).openapi({ format: "date" }),
};
const etag = z.string().openapi({
  description:
    "Send it unchanged, with its quotes, as `If-Match`. Running `admin mark-restored` after a database restore changes it.",
});

export const Initiative = z
  .object({
    id: InitiativeId,
    homeOutcomeId: OutcomeId,
    ...fields,
    name: z.string(),
    goal: z.string().openapi({ description: "Markdown." }),
    ownerNeedsReassignment: z.boolean().openapi({
      description:
        "True when the owner can no longer own it as far as the teams visible to the caller show.",
    }),
    withdrawn: z.boolean(),
    etag,
  })
  .openapi("Initiative");
export type Initiative = z.infer<typeof Initiative>;

export const InitiativeList = page(Initiative)
  .extend({ etag })
  .openapi("InitiativeList");
export type InitiativeList = z.infer<typeof InitiativeList>;

export const CreateInitiative = z
  .strictObject({
    ...fields,
    taskIds: z.array(TaskId).min(1).max(1000).openapi({
      description:
        "The tasks that the initiative requires. All are unarchived tasks of the home project.",
    }),
  })
  .openapi("CreateInitiative");
export type CreateInitiative = z.infer<typeof CreateInitiative>;

export const UpdateInitiative = z
  .strictObject({
    ...fields,
    withdrawn: z.boolean().openapi({
      description:
        "`true` withdraws the initiative and `false` reinstates it. Send it on its own.",
    }),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0)
  .refine(
    (value) => value.withdrawn === undefined || Object.keys(value).length === 1,
    { path: ["withdrawn"], message: "Send withdrawn on its own." },
  )
  .openapi("UpdateInitiative", { minProperties: 1 });
export type UpdateInitiative = z.infer<typeof UpdateInitiative>;

const json = <Schema extends z.ZodType>(schema: Schema) => ({
  content: { "application/json": { schema } },
});
const answer = <Schema extends z.ZodType>(
  description: string,
  schema: Schema,
) => ({
  description,
  headers: {
    ETag: {
      description: "The `etag` of the body.",
      schema: { type: "string" as const },
    },
  },
  ...json(schema),
});
const planning = { tags: ["Planning"], security: authenticated };
const errors = {
  400: validationResponse,
  401: unauthenticatedResponse,
  403: missingScopeResponse,
  404: problemResponse(
    "The project, initiative, owner or a task is unknown or hidden, or a task is not in the project.",
  ),
  503: problemResponse("planning-suspended"),
};
const ofProject = {
  path: "/api/v1/outcomes/{id}/initiatives",
  ...planning,
} as const;
const params = z.object({ id: OutcomeId });
const writeHeaders = (etagDescription: string) =>
  z.object({
    "idempotency-key": IdempotencyKey.regex(/^[\x20-\x7e]+$/).openapi({
      description:
        "Repeat the same request within 24 hours to get the initiative as it is now with `Idempotency-Replayed: true`, or 404 when you can no longer open it.",
    }),
    "if-match": z
      .string()
      .regex(/^"[^"]+"$/)
      .openapi({ description: etagDescription }),
  });

const ListQuery = PageQuery.extend({
  withdrawn: BooleanQuery.default(false).openapi({
    type: "string",
    enum: ["true", "false"],
    description: "Set to true for withdrawn initiatives only.",
  }),
});

export const listInitiativesRoute = createRoute({
  ...ofProject,
  method: "get",
  operationId: "listInitiatives",
  description: `${planningNotice} Lists the initiatives of a home project, newest first. Withdrawn ones are left out unless \`withdrawn=true\`.`,
  request: { params, query: ListQuery },
  responses: {
    200: answer(
      "A page of initiatives. The `etag` covers all initiatives of the project, withdrawn ones included.",
      InitiativeList,
    ),
    ...errors,
  },
});

export const createInitiativeRoute = createRoute({
  ...ofProject,
  method: "post",
  operationId: "createInitiative",
  description: `${planningNotice} Creates an initiative in its home project. Everyone who can open the project, now or later, sees the name, goal, owner and target date. Needs the \`read\` and \`tasks:write\` scopes.`,
  request: {
    params,
    headers: writeHeaders("The `etag` of the project's list of initiatives."),
    body: { required: true, ...json(CreateInitiative) },
  },
  responses: {
    201: answer("The initiative.", Initiative),
    ...errors,
    409: problemResponse("idempotency-key-in-use"),
    412: problemResponse(
      "precondition-failed, without a version. List the initiatives again before you decide.",
    ),
    422: problemResponse(
      "outcome-archived, task-archived, actor-not-member or idempotency-key-reused",
    ),
  },
});

export const getInitiativeRoute = createRoute({
  ...planning,
  method: "get",
  path: "/api/v1/initiatives/{id}",
  operationId: "getInitiative",
  description: `${planningNotice} Gets one initiative.`,
  request: { params: z.object({ id: InitiativeId }) },
  responses: { 200: answer("The initiative.", Initiative), ...errors },
});

export const updateInitiativeRoute = createRoute({
  ...planning,
  method: "patch",
  path: getInitiativeRoute.path,
  operationId: "updateInitiative",
  description: `${planningNotice} Changes the name, goal, owner or target date of an initiative, or withdraws or reinstates it. Everyone who can open its home project sees them. A withdrawn initiative accepts only \`withdrawn: false\`. An edit that changes nothing keeps the \`etag\`. Needs the \`read\` and \`tasks:write\` scopes.`,
  request: {
    params: getInitiativeRoute.request.params,
    headers: writeHeaders("The `etag` of the initiative."),
    body: { required: true, ...json(UpdateInitiative) },
  },
  responses: {
    200: answer("The initiative.", Initiative),
    ...errors,
    409: problemResponse("idempotency-key-in-use"),
    412: problemResponse(
      "precondition-failed, without a version. Get the initiative again before you decide.",
    ),
    422: problemResponse(
      "outcome-archived, initiative-withdrawn, actor-not-member or idempotency-key-reused",
    ),
  },
});
