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
  | { kind: "response"; status: number; retryAfterSeconds: number | null }
  | { kind: "failed"; error: string };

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

export function postJson(
  url: URL,
  headers: Record<string, string>,
  body: string,
  allow: EgressAllowList,
  timeoutMs: number,
): Promise<PostResult> {
  const host = hostOf(url);
  if (isIP(host) !== 0 && !destinationAllowed(allow, host, host)) {
    return Promise.resolve({ kind: "failed", error: "egress-blocked" });
  }
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const request = transport.request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        lookup: checkedLookup(allow),
      },
      (response) => {
        clearTimeout(deadline);
        response.resume();
        const header = response.headers["retry-after"];
        resolve({
          kind: "response",
          status: response.statusCode ?? 0,
          retryAfterSeconds: retryAfterSeconds(
            Array.isArray(header) ? header[0] : header,
            new Date(),
          ),
        });
      },
    );
    const deadline = setTimeout(
      () => request.destroy(new Error("timeout")),
      timeoutMs,
    );
    request.on("error", (error) => {
      clearTimeout(deadline);
      resolve({
        kind: "failed",
        error:
          error instanceof EgressBlockedError
            ? "egress-blocked"
            : error.message || String(error),
      });
    });
    request.end(body);
  });
}
