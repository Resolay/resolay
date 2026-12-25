import { type KeyObject, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { jwtVerify } from "jose";
import { onTestFinished } from "vitest";

export type FakeGitHubRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
  credential: string;
  grant: unknown;
};

export type FakeGitHubAnswer = {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  write?: (response: ServerResponse) => void;
};

type Answering = (
  request: FakeGitHubRequest,
) => FakeGitHubAnswer | Promise<FakeGitHubAnswer>;

export type FakeGitHub = {
  url: string;
  keys: KeyObject[];
  requests: FakeGitHubRequest[];
  answer: Answering;
  tokenAnswer: Answering;
  tokenRequests: () => { path: string; body: unknown }[];
  revokeTokens: () => void;
};

const appTokenLifetimeAtMostSeconds = 600;
const installationTokenLifetimeMs = 60 * 60_000;
const tokenPath = /^\/app\/installations\/\d+\/access_tokens$/;
const conversionPath = /^\/app-manifests\/[^/]+\/conversions$/;

export async function startFakeGitHub({
  clientId,
  publicKey,
  now,
  finish = onTestFinished,
}: {
  clientId: string;
  publicKey: KeyObject;
  now: () => number;
  finish?: (close: () => void) => void;
}): Promise<FakeGitHub> {
  const tokens = new Map<string, { grant: unknown; endsAt: number }>();

  async function signedWith(credential: string, key: KeyObject) {
    try {
      const { payload } = await jwtVerify(credential, key, {
        algorithms: ["RS256"],
        issuer: clientId,
        currentDate: new Date(now()),
      });
      const seconds = now() / 1000;
      return (
        (payload.iat ?? Infinity) <= seconds &&
        (payload.exp ?? Infinity) - seconds <= appTokenLifetimeAtMostSeconds
      );
    } catch {
      return false;
    }
  }

  async function signedByTheApp(credential: string): Promise<boolean> {
    const checked = github.keys.map((key) => signedWith(credential, key));
    return (await Promise.all(checked)).includes(true);
  }

  const github: FakeGitHub = {
    url: "",
    keys: [publicKey],
    requests: [],
    answer: () => ({ status: 200, body: {} }),
    tokenAnswer: ({ body }) => {
      const token = `ghs_${randomBytes(24).toString("base64url")}`;
      const endsAt = now() + installationTokenLifetimeMs;
      tokens.set(token, { grant: body, endsAt });
      return {
        status: 201,
        body: { token, expires_at: new Date(endsAt).toISOString() },
      };
    },
    tokenRequests: () =>
      github.requests
        .filter(({ path }) => tokenPath.test(path))
        .map(({ path, body }) => ({ path, body })),
    revokeTokens: () => tokens.clear(),
  };

  async function answerTo(
    request: FakeGitHubRequest,
  ): Promise<FakeGitHubAnswer> {
    if (!request.headers["user-agent"]) return { status: 403 };
    const refused = { status: 401, body: { message: "Bad credentials" } };
    if (conversionPath.test(request.path)) return github.answer(request);
    if (request.path.startsWith("/app")) {
      if (!(await signedByTheApp(request.credential))) return refused;
      request.grant = "app";
      return tokenPath.test(request.path)
        ? github.tokenAnswer(request)
        : github.answer(request);
    }
    const token = tokens.get(request.credential);
    if (!token || token.endsAt <= now()) return refused;
    request.grant = token.grant;
    return github.answer(request);
  }

  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", async () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const request: FakeGitHubRequest = {
        method: incoming.method ?? "",
        path: incoming.url ?? "",
        headers: incoming.headers,
        body: text === "" ? null : JSON.parse(text),
        credential: (incoming.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        ),
        grant: null,
      };
      github.requests.push(request);
      const { status, headers, body, write } = await answerTo(request);
      response.writeHead(status, {
        "content-type": "application/json",
        ...headers,
      });
      if (write) return write(response);
      response.end(
        body === undefined || typeof body === "string"
          ? body
          : JSON.stringify(body),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  finish(() => {
    server.closeAllConnections();
    server.close();
  });
  github.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return github;
}
