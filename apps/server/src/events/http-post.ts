import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  checkedLookup,
  destinationAllowed,
  type EgressAllowList,
  EgressBlockedError,
  hostOf,
} from "./egress.ts";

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

export function httpPost(
  url: URL,
  headers: Record<string, string>,
  body: string | Uint8Array,
  allow: EgressAllowList,
  timeoutMs: number,
  { readBody }: { readBody: boolean } = { readBody: false },
): Promise<PostResult> {
  const host = hostOf(url);
  if (isIP(host) !== 0 && !destinationAllowed(allow, host, host)) {
    return Promise.resolve({ kind: "failed", error: "egress-blocked" });
  }
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const settle = (result: PostResult) => {
      clearTimeout(deadline);
      resolve(result);
    };
    const request = transport.request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        lookup: checkedLookup(allow),
      },
      (response) => {
        const header = response.headers["retry-after"];
        const answered = (read: string) =>
          settle({
            kind: "response",
            status: response.statusCode ?? 0,
            retryAfterSeconds: retryAfterSeconds(
              Array.isArray(header) ? header[0] : header,
              new Date(),
            ),
            body: read,
          });
        if (!readBody) {
          response.resume();
          answered("");
          return;
        }
        const read: Buffer[] = [];
        let bytesRead = 0;
        response.on("data", (chunk: Buffer) => {
          if (bytesRead >= readResponseBytes) return;
          const kept = chunk.subarray(0, readResponseBytes - bytesRead);
          read.push(kept);
          bytesRead += kept.length;
        });
        response.on("end", () =>
          answered(Buffer.concat(read).toString("utf8")),
        );
        response.on("close", () =>
          settle({ kind: "failed", error: "response ended early" }),
        );
      },
    );
    const deadline = setTimeout(() => {
      request.destroy();
      settle({ kind: "failed", error: "timeout" });
    }, timeoutMs);
    request.on("error", (error) =>
      settle({
        kind: "failed",
        error:
          error instanceof EgressBlockedError
            ? "egress-blocked"
            : error.message || String(error),
      }),
    );
    request.end(body);
  });
}
