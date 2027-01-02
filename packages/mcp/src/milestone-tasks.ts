import {
  getMilestoneTaskRoute,
  MilestoneId,
  saveMilestoneTaskRoute,
  TaskId,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import {
  type Answer,
  plannedWrite,
  type Read,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const milestoneTaskToolScopes = {
  get_milestone_task: "read",
  save_milestone_task: "tasks:write",
} as const;

const { body } = saveMilestoneTaskRoute.request;
const target = {
  milestoneId: MilestoneId.describe("A milestone ID from list_milestones."),
  taskId: TaskId,
};

export function registerMilestoneTaskTools(
  register: Register<keyof typeof milestoneTaskToolScopes>,
  read: Read<keyof typeof milestoneTaskToolScopes>,
  answer: Answer,
  client: Client,
  signal: AbortSignal,
): void {
  read(
    "get_milestone_task",
    {
      description: `Get a task and its place in a milestone, also before the milestone requires it. Pass the \`etag\` of the answer to save_milestone_task.`,
      inputSchema: z.strictObject(target),
    },
    ({ milestoneId: id, taskId }, signal) =>
      client.request(getMilestoneTaskRoute, { params: { id, taskId }, signal }),
  );

  register(
    "save_milestone_task",
    {
      description: `Add one task of the project to what a milestone requires, exclude it or restore it. Change only a task that you were asked to change. An archived task, or one that left the project, can only be excluded. A 422 task-in-milestone means that another milestone of the project includes the task. To find it, call list_milestones and then get_milestone_task for each until \`included\` is true. To move the task from there, call get_milestone_task for both milestones, then call this tool for the new one with \`included: true\` and the old one in \`from\`. A move changes both milestones or neither. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open the task or milestone, although the change may be saved. After a 412, call get_milestone_task again before you decide, for both milestones of a move.`,
      inputSchema: z.strictObject({
        ...target,
        ...body.content["application/json"].schema.shape,
        ...writeInput(
          "The etag from get_milestone_task for milestoneId, unchanged, with its quotes.",
        ),
      }),
    },
    ({ milestoneId: id, taskId, idempotencyKey, ifMatch, ...body }) => {
      const sent = { idempotencyKey, ifMatch };
      const { options, save } = plannedWrite(answer, sent, signal);
      const change = { ...options, params: { id, taskId }, body };
      return save(() => client.request(saveMilestoneTaskRoute, change));
    },
  );
}
