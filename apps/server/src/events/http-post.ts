import { checkedRequest } from "./checked-request.ts";
import type { EgressAllowList } from "./egress.ts";

export type PostResult =
  | {
      kind: "response";
      status: number;
      retryAfterSeconds: number | null;
      body: string;
    }
  | { kind: "failed"; error: string };

export const readResponseBytes = 4096;

export function retryAfterSeconds(
  header: string | undefined,
  now: Date,
): number | null {
  if (header === undefined) return null;
  if (/^\d+$/.test(header.trim())) return Number(header.trim());
  const date = Date.parse(header);
  return Number.isNaN(date)
    ? null
    : Math.max(0, Math.ceil((date - now.getTime()) / 1000));
}

export async function httpPost(
  url: URL,
  headers: Record<string, string>,
  body: string | Uint8Array,
  allow: EgressAllowList,
  timeoutMs: number,
  {
    readBody = false,
    canWrite,
  }: { readBody?: boolean; canWrite?: () => boolean } = {},
): Promise<PostResult> {
  const result = await checkedRequest(
    url,
    { method: "POST", headers, body },
    allow,
    {
      timeoutMs,
      maxResponseBytes: readBody ? readResponseBytes : 0,
      responseBody: "preview",
      canWrite,
    },
  ).catch((error: Error) => ({
    kind: "failed" as const,
    error: error.message,
  }));
  if (result.kind === "failed") return result;
  return {
    kind: "response",
    status: result.status,
    retryAfterSeconds: retryAfterSeconds(
      result.headers["retry-after"],
      new Date(),
    ),
    body: result.body.toString("utf8"),
  };
}
