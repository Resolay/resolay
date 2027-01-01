import {
  getInitiativeTaskRoute,
  InitiativeId,
  saveInitiativeTaskRoute,
  TaskId,
} from "@resolay/schema";
import type { Client } from "@resolay/sdk";
import { z } from "zod";
import {
  type Answer,
  plannedWrite,
  type Register,
  writeInput,
} from "./planned-writes.ts";

export const initiativeTaskToolScopes = {
  get_initiative_task: "read",
  save_initiative_task: "tasks:write",
} as const;

const { body } = saveInitiativeTaskRoute.request;
const target = {
  initiativeId: InitiativeId.describe(
    "An initiative ID from list_initiatives.",
  ),
  taskId: TaskId.describe(
    "A task UUID from list_initiative_tasks or a full list_tasks row (compact: false).",
  ),
};

export function registerInitiativeTaskTools(
  register: Register<keyof typeof initiativeTaskToolScopes>,
  answer: Answer,
  client: Client,
  signal: AbortSignal,
): void {
  register(
    "get_initiative_task",
    {
      description: `Get a task and its place in an initiative, also before the initiative requires it. Pass the \`etag\` of the answer to save_initiative_task.`,
      inputSchema: z.strictObject(target),
    },
    ({ initiativeId: id, taskId }) => {
      const options = { params: { id, taskId }, signal };
      return answer(() => client.request(getInitiativeTaskRoute, options));
    },
  );

  register(
    "save_initiative_task",
    {
      description: `Add one task to what an initiative requires, exclude it or restore it. Change only a task that you were asked to change. An archived task, or one outside the linked projects, can only be excluded. After a lost answer or a 5xx other than planning-suspended, repeat the same call with the same idempotencyKey. A 404 on a repeat means that you can no longer open the task or initiative, although the change may be saved. After a 412, call get_initiative_task again before you decide.`,
      inputSchema: z.strictObject({
        ...target,
        ...body.content["application/json"].schema.shape,
        ...writeInput(
          "The etag from get_initiative_task, unchanged, with its quotes.",
        ),
      }),
    },
    ({ initiativeId: id, taskId, included, idempotencyKey, ifMatch }) => {
      const sent = { idempotencyKey, ifMatch };
      const { options, save } = plannedWrite(answer, sent, signal);
      const change = { ...options, params: { id, taskId }, body: { included } };
      return save(() => client.request(saveInitiativeTaskRoute, change));
    },
  );
}
