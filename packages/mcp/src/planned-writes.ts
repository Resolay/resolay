import type { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createInitiativeRoute, replayNotice } from "@resolay/schema";
import type { z } from "zod";

export type Register<Name extends string> = <Input extends z.ZodObject>(
  name: Name,
  definition: { description: string; inputSchema: Input },
  callback: ToolCallback<Input>,
) => void;
export type Read<Name extends string> = <Input extends z.ZodObject>(
  name: Name,
  definition: { description: string; inputSchema: Input },
  run: (
    args: z.output<Input>,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>,
) => void;
export type Answer = (
  call: () => Promise<Record<string, unknown>>,
) => Promise<CallToolResult>;

const { shape } = createInitiativeRoute.request.headers;

export const writeInput = (etag: string) => ({
  idempotencyKey: shape["idempotency-key"].describe(
    "A new key for each new decision. Keep it to repeat the same call.",
  ),
  ifMatch: shape["if-match"].describe(etag),
});

export function plannedWrite(
  answer: Answer,
  sent: { idempotencyKey: string; ifMatch: string },
  signal: AbortSignal,
) {
  const replayed = {};
  return {
    options: {
      headers: {
        "idempotency-key": sent.idempotencyKey,
        "if-match": sent.ifMatch,
      },
      signal,
      onReplayed: () => Object.assign(replayed, { notice: replayNotice }),
    },
    save: (saved: () => Promise<object>) =>
      answer(async () => ({ ...(await saved()), ...replayed })),
  };
}
