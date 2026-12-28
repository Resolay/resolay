import { EventEmitter, once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import {
  createServer as createHttpsServer,
  type ServerOptions,
} from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll } from "vitest";

export type Reply = {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  beforeReplying?: () => Promise<void>;
};

export type Received = {
  path: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
  bytes: Buffer;
};

export type Receiver = {
  url: string;
  received: Received[];
  readonly requestsStarted: number;
  respondWith: (replies: readonly Reply[]) => void;
  waitFor: (count: number, timeoutMs?: number) => Promise<Received[]>;
};

const accepted: Reply = { status: 204 };

const servers: { close: () => void }[] = [];
afterAll(() => {
  for (const server of servers.splice(0)) server.close();
});

export async function startReceiver(
  tls?: ServerOptions,
  answer: (request: Received) => Reply = () => accepted,
): Promise<Receiver> {
  const received: Received[] = [];
  const arrivals = new EventEmitter();
  let requestsStarted = 0;
  let replies: Reply[] = [];
  const server = tls ? createHttpsServer(tls) : createServer();
  server.on("request", (request, response) => {
    requestsStarted += 1;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const bytes = Buffer.concat(chunks);
      const taken: Received = {
        path: request.url ?? "",
        headers: request.headers,
        rawHeaders: request.rawHeaders,
        body: bytes.toString("utf8"),
        bytes,
      };
      received.push(taken);
      arrivals.emit("received");
      const reply = replies.shift() ?? answer(taken);
      await reply.beforeReplying?.();
      response.writeHead(reply.status, reply.headers ?? {});
      response.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return {
    url: `${tls ? "https" : "http"}://127.0.0.1:${port}/hook`,
    received,
    get requestsStarted() {
      return requestsStarted;
    },
    respondWith(next) {
      replies = [...next];
    },
    async waitFor(count, timeoutMs = 5000) {
      const signal = AbortSignal.timeout(timeoutMs);
      while (received.length < count)
        await once(arrivals, "received", { signal });
      return received;
    },
  };
}
