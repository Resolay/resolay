import { createHash } from "node:crypto";
import {
  createCommentRoute,
  IdempotencyKey,
  type Scope,
  StatusId,
  TaskIdentifier,
  updateTaskRoute,
} from "@resolay/schema";
import {
  type Client,
  isProblem,
  OAuthTokenError,
  ProblemError,
} from "@resolay/sdk";
import { z } from "zod";

const TaskUpdate = z
  .strictObject({
    identifier: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,8}$/, {
        error: "Use an identifier such as ENG-42.",
      })
      .toUpperCase()
      .pipe(TaskIdentifier)
      .describe("The task's identifier, such as ENG-42."),
    statusId: StatusId.optional().describe(
      "A status ID of the task's team, from list_task_statuses.",
    ),
    ifMatch: z
      .int()
      .positive()
      .optional()
      .describe(
        "Only with `statusId`: requires the task `version` you last read.",
      ),
    comment: z.string().trim().min(1).max(500).optional(),
  })
  .refine(({ statusId, comment }) => statusId || comment, {
    error: "Give a statusId, a comment or both.",
  })
  .refine(({ statusId, ifMatch }) => statusId || ifMatch === undefined, {
    error: "ifMatch is only valid with statusId.",
    path: ["ifMatch"],
  });

export const TaskUpdates = z.strictObject({
  idempotencyKey: IdempotencyKey,
  items: z
    .array(TaskUpdate)
    .min(1)
    .max(50)
    .refine(
      (items) =>
        new Set(items.map(({ identifier }) => identifier)).size ===
        items.length,
      {
        error: "Name each task once.",
      },
    ),
});

type StepResult =
  | { result: "done"; commentId: string }
  | { result: "done" | "unchanged"; version: number }
  | { result: "refused"; code: string; reason: string; version?: number }
  | { result: "skipped"; reason: string; retryAfterSeconds?: number }
  | { result: "unknown"; reason: string };

const tasksAtOnce = 3;

export function scopesOfTaskUpdates(input: unknown): Scope[] {
  const { data } = TaskUpdates.safeParse(input);
  const needed: [Scope, boolean][] = [
    ["tasks:write", !data || data.items.some(({ statusId }) => statusId)],
    ["comments:write", !data || data.items.some(({ comment }) => comment)],
  ];
  return needed.flatMap(([scope, asked]) => (asked ? [scope] : []));
}

function failureOf(error: unknown, status: number): StepResult {
  if (
    status >= 500 ||
    status === 408 ||
    isProblem(error, "idempotency-key-in-use")
  )
    return {
      result: "unknown",
      reason:
        "The server may have saved this. Send this step again with the same idempotencyKey.",
    };
  const { problem, slug } =
    error instanceof ProblemError ? error : { problem: null, slug: null };
  return {
    result: "refused",
    code: slug ?? `http-${status}`,
    reason: error instanceof Error ? error.message.slice(0, 300) : "",
    ...(typeof problem?.version === "number"
      ? { version: problem.version }
      : {}),
  };
}

export async function updateTasks(
  client: Client,
  { idempotencyKey, items }: z.infer<typeof TaskUpdates>,
  signal: AbortSignal,
) {
  let limited: StepResult | null = null;

  async function take(
    identifier: TaskIdentifier,
    step: "status" | "comment",
    write: (key: string) => Promise<StepResult>,
  ): Promise<StepResult> {
    if (signal.aborted)
      return { result: "skipped", reason: "The call was canceled." };
    if (limited) return limited;
    try {
      return await write(
        createHash("sha256")
          .update(
            JSON.stringify(["update_tasks", idempotencyKey, identifier, step]),
          )
          .digest("hex"),
      );
    } catch (error) {
      const status =
        error instanceof ProblemError || error instanceof OAuthTokenError
          ? error.status
          : 500;
      if (status !== 429) return failureOf(error, status);
      const wait = error instanceof ProblemError && error.retryAfterSeconds;
      limited = {
        result: "skipped",
        reason:
          "The request limit was reached. Send this step again later with the same idempotencyKey.",
        ...(wait ? { retryAfterSeconds: wait } : {}),
      };
      return limited;
    }
  }

  async function update({
    identifier,
    statusId,
    ifMatch,
    comment,
  }: (typeof items)[number]) {
    const status =
      statusId &&
      (await take(identifier, "status", async (key) => {
        const { task, change } = await client.request(updateTaskRoute, {
          params: { ref: identifier },
          headers: {
            "idempotency-key": key,
            "if-match": ifMatch ? `"${ifMatch}"` : undefined,
          },
          body: { statusId },
        });
        return {
          result: change ? "done" : "unchanged",
          version: task.version,
        };
      }));
    const mayComment =
      !status || status.result === "done" || status.result === "unchanged";
    const posted =
      comment &&
      (mayComment
        ? await take(identifier, "comment", async (key) => {
            const { id: commentId } = await client.request(createCommentRoute, {
              params: { ref: identifier },
              headers: { "idempotency-key": key },
              body: { body: comment },
            });
            return { result: "done", commentId };
          })
        : {
            result: "skipped",
            reason: "The comment waits for the status of this item.",
          });
    return {
      identifier,
      ...(status ? { status } : {}),
      ...(posted ? { comment: posted } : {}),
    };
  }

  const answers: Awaited<ReturnType<typeof update>>[] = [];
  const waiting = items.entries();
  await Promise.all(
    Array.from({ length: tasksAtOnce }, async () => {
      for (const [index, item] of waiting) answers[index] = await update(item);
    }),
  );
  return { items: answers };
}
