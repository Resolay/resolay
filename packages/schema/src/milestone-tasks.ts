import { createRoute, z } from "@hono/zod-openapi";
import { InitiativeTask, saveInitiativeTaskRoute } from "./initiative-tasks.ts";
import { getMilestoneRoute, MilestoneId } from "./milestones.ts";
import {
  answer,
  json,
  planning,
  refusals,
  writeHeaders,
  writeRefusals,
} from "./planning.ts";
import { TaskId } from "./tasks.ts";

export const MilestoneTask = z
  .object({
    ...InitiativeTask.shape,
    inScope: z.boolean().openapi({
      description: "Whether the task is in the project of the milestone.",
    }),
    origin: InitiativeTask.shape.origin.openapi({
      description: "`null` when the milestone never required the task.",
    }),
    included: z.boolean().openapi({
      description: "Whether the milestone requires the task now.",
    }),
  })
  .openapi("MilestoneTask");
export type MilestoneTask = z.infer<typeof MilestoneTask>;

const tagHeader = (description: string) =>
  writeHeaders("task", description).shape["if-match"];

const SaveMilestoneTask = z
  .strictObject({
    ...saveInitiativeTaskRoute.request.body.content["application/json"].schema
      .shape,
    from: z
      .strictObject({
        milestoneId: MilestoneId,
        etag: tagHeader("The `etag` of this task in that milestone."),
      })
      .optional()
      .openapi({
        description:
          "Moves the task: the milestone named here excludes it in the same step. It is another milestone of the same project and includes the task now. Needs `included: true`.",
      }),
  })
  .refine(({ included, from }) => included || !from, {
    path: ["from"],
    message: "Set included to true to move a task.",
  })
  .openapi("SaveMilestoneTask");

const shared = {
  ...planning,
  path: "/api/v1/milestones/{id}/tasks/{taskId}",
} as const;
const params = getMilestoneRoute.request.params.extend({ taskId: TaskId });
const responses = {
  ...refusals(
    "A milestone or the task is unknown or hidden, or the task is outside the project. You can still read and exclude a required task outside it when you can open the team where it last was in the project.",
  ),
  200: answer("The task and its place in the milestone.", MilestoneTask),
};

export const getMilestoneTaskRoute = createRoute({
  ...shared,
  method: "get",
  operationId: "getMilestoneTask",
  description:
    "Gets one task and its place in the milestone, also before the milestone requires it.",
  request: { params },
  responses,
});

export const saveMilestoneTaskRoute = createRoute({
  ...shared,
  method: "put",
  operationId: "saveMilestoneTask",
  description:
    "Adds one task of the project to what the milestone requires, excludes it or restores it, or moves it here from another milestone with `from`. A move changes both milestones or neither. An archived task can only be excluded. A request that changes nothing is not recorded. Needs the `read` and `tasks:write` scopes.",
  request: {
    params,
    headers: writeHeaders(
      "task",
      "The `etag` of this task in this milestone, also for a move.",
    ),
    body: { required: true, ...json(SaveMilestoneTask) },
  },
  responses: {
    ...responses,
    ...writeRefusals(
      "Get the task",
      "outcome-archived, task-archived, task-in-milestone, task-not-in-milestone",
    ),
  },
});
