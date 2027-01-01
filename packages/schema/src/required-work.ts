import { createRoute, z } from "@hono/zod-openapi";
import { authenticated } from "./auth.ts";
import { getInitiativeRoute, planningNotice } from "./initiatives.ts";
import { OutcomeId } from "./outcome-id.ts";
import { PageQuery, page } from "./pagination.ts";
import { problemResponse } from "./problem.ts";
import { ProjectId } from "./projects.ts";
import { StatusType } from "./statuses.ts";
import { ResolvedStatusType, Task } from "./tasks.ts";

export const RequiredWorkBucket = z
  .enum([
    "initial",
    "added",
    "excluded",
    "required",
    "eligible",
    "needsReview",
    "completed",
    "remaining",
    "canceled",
  ])
  .openapi("RequiredWorkBucket");
export type RequiredWorkBucket = z.infer<typeof RequiredWorkBucket>;

export const RequiredWorkQuery = PageQuery.extend({
  bucket: RequiredWorkBucket.default("required").openapi({
    description: "Lists the tasks behind this count.",
  }),
  teamId: ProjectId.optional().openapi({
    description: "Lists only tasks that are in this team now.",
  }),
  outcomeId: OutcomeId.optional().openapi({
    description:
      "Lists only tasks that are now in this project, which must be linked to the initiative.",
  }),
});
export type RequiredWorkQuery = z.infer<typeof RequiredWorkQuery>;

export const RequiredWorkCounts = z
  .record(RequiredWorkBucket, z.int().nonnegative())
  .refine(
    ({ initial, added, excluded, required }) =>
      required === initial + added - excluded,
    "Required must equal initial plus added minus excluded.",
  )
  .refine(
    ({ required, eligible, needsReview }) =>
      required === eligible + needsReview,
    "Required must equal eligible plus needs review.",
  )
  .refine(
    ({ eligible, completed, remaining, canceled }) =>
      eligible === completed + remaining + canceled,
    "Eligible must equal completed plus remaining plus canceled.",
  )
  .openapi("RequiredWorkCounts", { required: [...RequiredWorkBucket.options] });
export type RequiredWorkCounts = z.infer<typeof RequiredWorkCounts>;

export const RequiredWorkReviewReason = z
  .enum(["outsideScope", "archivedUnfinished"])
  .openapi("RequiredWorkReviewReason");
export type RequiredWorkReviewReason = z.infer<typeof RequiredWorkReviewReason>;

export const RequiredWorkTask = Task.pick({
  id: true,
  identifier: true,
  title: true,
  statusId: true,
  assigneeId: true,
  delegateId: true,
})
  .extend({
    teamId: ProjectId,
    outcomeId: z.nullable(OutcomeId),
    statusType: StatusType,
    origin: z.enum(["initial", "added"]),
    included: z.boolean(),
    reviewReasons: z
      .array(RequiredWorkReviewReason)
      .refine(
        (reasons) =>
          reasons.join() ===
          RequiredWorkReviewReason.options
            .filter((reason) => reasons.includes(reason))
            .join(),
        "List each review reason once, outsideScope first.",
      ),
  })
  .refine(({ included, reviewReasons }) => included || !reviewReasons.length, {
    path: ["reviewReasons"],
    message: "Excluded work needs no review.",
  })
  .refine(
    ({ statusType, reviewReasons }) =>
      !reviewReasons.includes("archivedUnfinished") ||
      !ResolvedStatusType.safeParse(statusType).success,
    {
      path: ["reviewReasons"],
      message: "Completed and canceled work is not unfinished.",
    },
  )
  .openapi("RequiredWorkTask");
export type RequiredWorkTask = z.infer<typeof RequiredWorkTask>;

export const visibleWorkNotice = "Only work visible to you is counted.";

export const requiredWorkPagesNotice =
  "What is left is `remaining` together with `needsReview`, which can also hold unfinished tasks. A list is complete for its moment only when the first answer has `nextCursor: null`. Over several pages a task can be missed even when no count changes, so never report such a list as all the remaining work.";

export const RequiredWorkPage = page(RequiredWorkTask)
  .extend({
    notice: z.string().openapi({
      description: "Says that the counts and tasks leave out hidden work.",
    }),
    counts: RequiredWorkCounts,
    completion: z.number().min(0).max(1).nullable(),
  })
  .refine(
    ({ counts: { completed, remaining }, completion }) =>
      completion ===
      (completed + remaining ? completed / (completed + remaining) : null),
    {
      path: ["completion"],
      message: "Completion must match the completed and remaining counts.",
    },
  )
  .openapi("RequiredWorkPage");
export type RequiredWorkPage = z.infer<typeof RequiredWorkPage>;

export const listInitiativeTasksRoute = createRoute({
  tags: ["Planning"],
  security: authenticated,
  method: "get",
  path: "/api/v1/initiatives/{id}/tasks",
  operationId: "listInitiativeTasks",
  description: `${planningNotice} Lists the tasks that an initiative requires, newest first, beside the counts of the whole initiative. Filters narrow the tasks and never the counts. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
  request: {
    params: getInitiativeRoute.request.params,
    query: RequiredWorkQuery,
  },
  responses: {
    ...getInitiativeRoute.responses,
    200: {
      description: "The counts and a page of tasks.",
      content: { "application/json": { schema: RequiredWorkPage } },
    },
    404: problemResponse(
      "The initiative, team or project is unknown or hidden, or the project is not linked to the initiative.",
    ),
  },
});
