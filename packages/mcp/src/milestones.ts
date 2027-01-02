import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CreateMilestone,
  createMilestoneRoute,
  getMilestoneRoute,
  listMilestonesRoute,
  listMilestoneTasksRoute,
  MilestoneId,
  OutcomeId,
  requiredWorkPagesNotice,
  UpdateMilestone,
  updateMilestoneRoute,
  visibleWorkNotice,
} from "@resolay/schema";
import type { Client, RequestOptions } from "@resolay/sdk";
import { z } from "zod";
import {
  type Answer,
  plannedWrite,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const milestoneToolScopes = {
  list_milestones: "read",
  list_milestone_tasks: "read",
  get_milestone: "read",
  save_milestone: "tasks:write",
} as const;

export const outcomeId = OutcomeId.describe("A project ID from list_outcomes.");
const NewMilestone = CreateMilestone.extend({
  outcomeId,
  taskIds: CreateMilestone.shape.taskIds.describe(
    "Task UUIDs from full list_tasks rows (compact: false), all in the project and in no other milestone of it.",
  ),
});

export function registerMilestoneTools(
  register: Register<keyof typeof milestoneToolScopes>,
  answer: Answer,
  invalid: (error: z.ZodError) => CallToolResult,
  client: Client,
  signal: AbortSignal,
  listTasks: (
    options: RequestOptions<typeof listMilestoneTasksRoute>,
  ) => Promise<CallToolResult>,
): void {
  register(
    "list_milestones",
    {
      description: `List the milestones of a project, newest first. Pass the \`etag\` of the answer to save_milestone.`,
      inputSchema: z.strictObject({
        outcomeId,
        ...listMilestonesRoute.request.query.shape,
      }),
    },
    ({ outcomeId: id, ...query }) =>
      answer(() =>
        client.request(listMilestonesRoute, { params: { id }, query, signal }),
      ),
  );

  register(
    "get_milestone",
    {
      description: "Get a milestone by its ID.",
      inputSchema: z.strictObject({ id: MilestoneId }),
    },
    ({ id }) =>
      answer(() =>
        client.request(getMilestoneRoute, { params: { id }, signal }),
      ),
  );

  register(
    "save_milestone",
    {
      description: `Create a milestone in a project, or edit one by passing its \`id\`. To create, pass outcomeId and every other field. To edit, pass only the fields to change, without outcomeId and taskIds. Everyone who can open the project, now or later, sees the name and target date, so leave out facts from private teams. Name only tasks that you were asked to include. A 422 task-in-milestone means that another milestone of the project already includes one of them. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open it, although it may be saved. After a 412, call list_milestones again, or get_milestone for an edit, before you decide.`,
      inputSchema: z.strictObject({
        id: MilestoneId.optional().describe(
          "Required to edit. Omit to create.",
        ),
        ...NewMilestone.partial().shape,
        ...writeInput(
          "The etag unchanged, with its quotes: of the whole list_milestones answer to create, of the milestone to edit.",
        ),
      }),
    },
    ({ id, idempotencyKey, ifMatch, ...input }) => {
      const sent = { idempotencyKey, ifMatch };
      const { options, save } = plannedWrite(answer, sent, signal);
      if (id) {
        const patch = UpdateMilestone.safeParse(input);
        if (!patch.success) return invalid(patch.error);
        const edit = { ...options, params: { id }, body: patch.data };
        return save(() => client.request(updateMilestoneRoute, edit));
      }
      const created = NewMilestone.safeParse(input);
      if (!created.success) return invalid(created.error);
      const { outcomeId: project, ...body } = created.data;
      const creation = { ...options, params: { id: project }, body };
      return save(() => client.request(createMilestoneRoute, creation));
    },
  );

  register(
    "list_milestone_tasks",
    {
      description: `List the tasks that a milestone requires, with the counts of the whole milestone. Pass \`bucket\` to get the tasks behind one count. To see what is left, read both \`remaining\` and \`needsReview\`. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
      inputSchema: z.strictObject({
        milestoneId: MilestoneId.describe(
          "A milestone ID from list_milestones.",
        ),
        ...listMilestoneTasksRoute.request.query.shape,
      }),
    },
    ({ milestoneId: id, ...query }) => listTasks({ params: { id }, query }),
  );
}

export const milestoneTemplates = (client: Client) => [
  {
    kind: "outcomes",
    suffix: "/milestones",
    label: "Milestones of a Project",
    description: "The first 200 milestones of a project, newest first.",
    id: OutcomeId,
    read: (id: string, signal: AbortSignal) =>
      client.request(listMilestonesRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  },
  {
    kind: "milestones",
    label: "Milestone",
    description: "The name and target date of a milestone.",
    id: MilestoneId,
    read: (id: string, signal: AbortSignal) =>
      client.request(getMilestoneRoute, { params: { id }, signal }),
  },
  {
    kind: "milestones",
    suffix: "/tasks",
    label: "Tasks of a milestone",
    description: `The first 200 required tasks. ${visibleWorkNotice} ${requiredWorkPagesNotice}`,
    id: MilestoneId,
    read: (id: string, signal: AbortSignal) =>
      client.request(listMilestoneTasksRoute, {
        params: { id },
        query: { limit: 200 },
        signal,
      }),
  },
];
