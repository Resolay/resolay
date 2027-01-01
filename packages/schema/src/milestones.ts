import { createRoute, z } from "@hono/zod-openapi";
import { brandedId } from "./branded-id.ts";
import {
  CreateInitiative,
  Initiative,
  listInitiativesRoute,
} from "./initiatives.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import {
  answer,
  json,
  planning,
  refusals,
  writeHeaders,
  writeRefusals,
} from "./planning.ts";
import { problemResponse } from "./problem.ts";
import {
  listInitiativeTasksRoute,
  RequiredWorkQuery,
  requiredWorkPagesNotice,
  visibleWorkNotice,
} from "./required-work.ts";

export const MilestoneId = brandedId("MilestoneId");
export type MilestoneId = z.infer<typeof MilestoneId>;

const { name, targetOn, taskIds } = CreateInitiative.shape;
const { etag } = Initiative.shape;

export const Milestone = z
  .object({
    id: MilestoneId,
    outcomeId: OutcomeId,
    name: z.string(),
    targetOn,
    etag,
  })
  .openapi("Milestone");
export type Milestone = z.infer<typeof Milestone>;

export const MilestoneList = page(Milestone)
  .extend({ etag })
  .openapi("MilestoneList");
export type MilestoneList = z.infer<typeof MilestoneList>;

export const CreateMilestone = z
  .strictObject({
    name,
    targetOn,
    taskIds: taskIds.openapi({
      description:
        "The tasks that the milestone requires. All are unarchived tasks of the project, and no other milestone of the project includes them.",
    }),
  })
  .openapi("CreateMilestone");
export type CreateMilestone = z.infer<typeof CreateMilestone>;

export const UpdateMilestone = z
  .strictObject({ name, targetOn })
  .partial()
  .refine((value) => Object.keys(value).length > 0)
  .openapi("UpdateMilestone", { minProperties: 1 });
export type UpdateMilestone = z.infer<typeof UpdateMilestone>;

const errors = refusals(
  "The project, milestone or a task is unknown or hidden, or a task is not in the project.",
);
const ofProject = {
  path: "/api/v1/outcomes/{id}/milestones",
  ...planning,
} as const;
export const listMilestonesRoute = createRoute({
  ...ofProject,
  method: "get",
  operationId: "listMilestones",
  description: "Lists the milestones of a project, newest first.",
  request: {
    params: listInitiativesRoute.request.params,
    query: PageQuery,
  },
  responses: {
    ...errors,
    200: answer(
      "A page of milestones. The `etag` covers all milestones of the project.",
      MilestoneList,
    ),
  },
});

export const createMilestoneRoute = createRoute({
  ...ofProject,
  method: "post",
  operationId: "createMilestone",
  description:
    "Creates a milestone in a project, where it stays. Everyone who can open the project, now or later, sees the name and target date. Needs the `read` and `tasks:write` scopes.",
  request: {
    params: listInitiativesRoute.request.params,
    headers: writeHeaders(
      "milestone",
      "The `etag` of the project's list of milestones.",
    ),
    body: { required: true, ...json(CreateMilestone) },
  },
  responses: {
    201: answer("The milestone.", Milestone),
    ...errors,
    ...writeRefusals(
      "List the milestones",
      "outcome-archived, task-archived, task-in-milestone",
    ),
  },
});

export const getMilestoneRoute = createRoute({
  ...planning,
  method: "get",
  path: "/api/v1/milestones/{id}",
  operationId: "getMilestone",
  description: "Gets one milestone.",
  request: { params: z.object({ id: MilestoneId }) },
  responses: { ...errors, 200: answer("The milestone.", Milestone) },
});

export const updateMilestoneRoute = createRoute({
  ...planning,
  method: "patch",
  path: getMilestoneRoute.path,
  operationId: "updateMilestone",
  description:
    "Changes the name or target date of a milestone. Everyone who can open its project sees them. An edit that changes nothing keeps the `etag`. Needs the `read` and `tasks:write` scopes.",
  request: {
    params: getMilestoneRoute.request.params,
    headers: writeHeaders("milestone", "The `etag` of the milestone."),
    body: { required: true, ...json(UpdateMilestone) },
  },
  responses: {
    ...errors,
    200: answer("The milestone.", Milestone),
    ...writeRefusals("Get the milestone", "outcome-archived"),
  },
});

export const listMilestoneTasksRoute = createRoute({
  ...planning,
  method: "get",
  path: "/api/v1/milestones/{id}/tasks",
  operationId: "listMilestoneTasks",
  description: `Lists the tasks that a milestone requires, newest first, beside the counts of the whole milestone. Filters narrow the tasks and never the counts. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
  request: {
    params: getMilestoneRoute.request.params,
    query: RequiredWorkQuery.omit({ outcomeId: true }),
  },
  responses: {
    ...listInitiativeTasksRoute.responses,
    404: problemResponse("The milestone or team is unknown or hidden."),
  },
});
