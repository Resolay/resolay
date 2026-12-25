import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import {
  checkedLookup,
  destinationAllowed,
  type EgressAllowList,
  EgressBlockedError,
  hostOf,
  schemeAllowed,
} from "./egress.ts";

export type OutboundRequest = {
  method: string;
  headers: Record<string, string>;
  body: string | Uint8Array;
};

export type OutboundLimits = { timeoutMs: number; maxResponseBytes: number };

export type OutboundResult =
  | {
      kind: "response";
      status: number;
      headers: IncomingHttpHeaders;
      body: Buffer;
      readToEnd: boolean;
    }
  | { kind: "failed"; error: string };

const sendBudgetExhausted = "delivery-send-budget-exhausted";

export function checkedRequest(
  url: URL,
  { method, headers, body }: OutboundRequest,
  allow: EgressAllowList,
  {
    timeoutMs,
    maxResponseBytes,
    responseBody,
    canWrite,
  }: OutboundLimits & {
    responseBody: "preview" | "complete";
    canWrite?: (() => boolean) | undefined;
  },
): Promise<OutboundResult> {
  const host = hostOf(url);
  if (
    !schemeAllowed(allow, url) ||
    (isIP(host) !== 0 && !destinationAllowed(allow, host, host))
  ) {
    return Promise.resolve({ kind: "failed", error: "egress-blocked" });
  }
  if (canWrite && !canWrite()) {
    return Promise.resolve({ kind: "failed", error: sendBudgetExhausted });
  }

  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const settle = (result: OutboundResult) => {
      clearTimeout(deadline);
      resolve(result);
    };
    const request = transport.request(
      url,
      {
        method,
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
        agent: new transport.Agent({ keepAlive: false, proxyEnv: {} }),
        lookup: checkedLookup(allow, timeoutMs),
      },
      (response) => {
        const read: Buffer[] = [];
        let bytesRead = 0;
        const answered = (readToEnd: boolean) =>
          settle({
            kind: "response",
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(read),
            readToEnd,
          });
        const stopReading = () => {
          answered(false);
          request.destroy();
        };
        if (maxResponseBytes === 0) {
          stopReading();
          return;
        }
        response.on("data", (chunk: Buffer) => {
          const kept = chunk.subarray(0, maxResponseBytes - bytesRead);
          read.push(kept);
          bytesRead += kept.length;
          if (
            kept.length < chunk.length ||
            (responseBody === "preview" && bytesRead === maxResponseBytes)
          ) {
            stopReading();
          }
        });
        response.on("end", () => answered(true));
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
    if (!canWrite) {
      request.end(body);
      return;
    }
    request.once("socket", (socket) => {
      socket.once(transport === https ? "secureConnect" : "connect", () => {
        if (request.destroyed) return;
        if (canWrite()) {
          request.end(body);
        } else {
          request.destroy();
          settle({ kind: "failed", error: sendBudgetExhausted });
        }
      });
    });
  });
}

export class OutboundRequestError extends Error {}

export type CheckedFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: ConstructorParameters<typeof Response>[0];
  },
) => Promise<Response>;

export function checkedFetch(
  allow: EgressAllowList,
  limits: OutboundLimits,
): CheckedFetch {
  return async (url, { method, headers, body }) => {
    const result = await checkedRequest(
      new URL(url),
      {
        method,
        headers,
        body: new Uint8Array(await new Response(body).arrayBuffer()),
      },
      allow,
      { ...limits, responseBody: "complete" },
    );
    if (result.kind === "failed") throw new OutboundRequestError(result.error);
    if (!result.readToEnd) throw new OutboundRequestError("response-too-large");
    const answered = new Headers();
    for (const [name, value] of Object.entries(result.headers)) {
      for (const item of [value ?? []].flat()) answered.append(name, item);
    }
    return new Response(result.body.length === 0 ? null : result.body, {
      status: result.status,
      headers: answered,
    });
  };
}
