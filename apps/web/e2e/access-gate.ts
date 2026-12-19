import { randomBytes } from "node:crypto";
import { createServer, request as forward } from "node:http";
import type { AddressInfo } from "node:net";

export type AccessGate = {
  origin: URL;
  token: { clientId: string; clientSecret: string };
  refusedRequests: number;
  redirects: Map<string, string>;
  forwardTo(upstream: URL): void;
  close(): Promise<void>;
};

const admittedCookie = "CF_Authorization";

export async function startAccessGate(): Promise<AccessGate> {
  const admitted = randomBytes(16).toString("base64url");
  let upstream: URL | null = null;
  const server = createServer((request, response) => {
    const byToken =
      request.headers["cf-access-client-id"] === gate.token.clientId &&
      request.headers["cf-access-client-secret"] === gate.token.clientSecret;
    const byCookie = (request.headers.cookie ?? "")
      .split(";")
      .some((part) => part.trim() === `${admittedCookie}=${admitted}`);
    if (!byToken && !byCookie) {
      gate.refusedRequests += 1;
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Forbidden by the access gate");
      return;
    }
    const redirectTo = gate.redirects.get(
      new URL(request.url ?? "/", gate.origin).pathname,
    );
    if (redirectTo !== undefined) {
      response.writeHead(307, { location: redirectTo }).end();
      return;
    }
    if (upstream === null) {
      response.writeHead(502).end();
      return;
    }
    const passed = forward(
      {
        host: upstream.hostname,
        port: upstream.port,
        method: request.method,
        path: request.url,
        headers: request.headers,
      },
      (answer) => {
        const cookies = [
          ...(answer.headers["set-cookie"] ?? []),
          ...(byToken
            ? [`${admittedCookie}=${admitted}; Path=/; HttpOnly; SameSite=Lax`]
            : []),
        ];
        response.writeHead(answer.statusCode ?? 502, {
          ...answer.headers,
          ...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
        });
        answer.pipe(response);
      },
    );
    passed.on("error", () => {
      response.writeHead(502).end();
    });
    request.pipe(passed);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const gate: AccessGate = {
    origin: new URL(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ),
    token: {
      clientId: `${randomBytes(8).toString("hex")}.access`,
      clientSecret: randomBytes(24).toString("hex"),
    },
    refusedRequests: 0,
    redirects: new Map(),
    forwardTo(to) {
      upstream = to;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
  return gate;
}
