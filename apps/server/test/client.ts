import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { type McpEndpoint, sessionCookieName } from "@resolay/schema";
import type pg from "pg";
import { onTestFinished } from "vitest";
import { offersOAuthSignIn } from "../src/config.ts";
import { database } from "../src/db/client.ts";
import type { EmailDelivery } from "../src/email/digest.ts";
import type { DispatcherDependencies } from "../src/events/dispatcher.ts";
import {
  type EgressAllowList,
  parseEgressAllow,
} from "../src/events/egress.ts";
import { githubLink } from "../src/github/client.ts";
import { type AppDependencies, createApp } from "../src/http/app.ts";
import { parseTrustedProxies } from "../src/http/client-address.ts";
import { repositoryLister } from "../src/http/routes/github.ts";
import { parseSecretKey, type SecretKey } from "../src/secret-box.ts";

export const publicUrl = new URL("https://resolay.test");
export const secretKey = parseSecretKey(
  Buffer.alloc(32, 7).toString("base64"),
) as SecretKey;
export const loopbackAllowed = parseEgressAllow("127.0.0.1");

export type TestApp = ReturnType<typeof createApp>;

export function appFor(
  { pool }: { pool: pg.Pool },
  overrides: Partial<
    Pick<
      AppDependencies,
      | "egressAllow"
      | "pushEgressAllow"
      | "webApp"
      | "emailConfigured"
      | "oauthClientRegistration"
      | "trustedProxies"
      | "publicUrl"
      | "secretKey"
      | "planning"
      | "now"
    >
  > & { githubApiUrl?: string } = {},
): TestApp {
  const { githubApiUrl = "http://127.0.0.1:1", ...dependencies } = overrides;
  const now = dependencies.now ?? (() => new Date());
  const access = {
    db: database(pool),
    secretKey: dependencies.secretKey ?? secretKey,
    github: githubLink(dependencies.egressAllow ?? loopbackAllowed, {
      apiUrl: githubApiUrl,
      now: () => now().getTime(),
    }),
  };
  return createApp({
    pool,
    ...access,
    listRepositories: repositoryLister({ ...access, now }),
    publicUrl,
    trustedProxies: parseTrustedProxies(undefined),
    egressAllow: loopbackAllowed,
    pushEgressAllow: loopbackAllowed,
    webApp: null,
    emailConfigured: false,
    oauthSignIn: offersOAuthSignIn(overrides.publicUrl ?? publicUrl),
    oauthClientRegistration: false,
    planning: "open",
    now,
    ...dependencies,
  });
}

export function dispatcherFor(
  { pool }: { pool: pg.Pool },
  egressAllow: EgressAllowList = loopbackAllowed,
  email: EmailDelivery | null = null,
): DispatcherDependencies {
  return {
    db: database(pool),
    publicUrl,
    secretKey,
    egressAllow,
    pushEgressAllow: egressAllow,
    email,
    random: () => 0.5,
  };
}

export async function listen(app: TestApp): Promise<string> {
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await once(server, "listening");
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function fromPeer(peer: string | undefined) {
  return peer === undefined
    ? undefined
    : { incoming: { socket: { remoteAddress: peer } } };
}

export type Credentials =
  | { kind: "anonymous" }
  | { kind: "session"; sessionId: string }
  | { kind: "token"; secret: string };

export type Sent = {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
  sessionId: string | null;
};

export async function send(
  app: TestApp,
  method: string,
  path: string,
  options: {
    as?: Credentials;
    body?: unknown;
    rawBody?: string | undefined;
    origin?: string | null;
    headers?: Record<string, string>;
    peer?: string;
    mcpEndpoint?: McpEndpoint;
  } = {},
): Promise<Sent> {
  const as = options.as ?? { kind: "anonymous" };
  const headers = new Headers(options.headers);
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  const origin =
    options.origin === undefined ? publicUrl.origin : options.origin;
  if (origin !== null) headers.set("origin", origin);
  if (as.kind === "session") {
    headers.set("cookie", `${sessionCookieName}=${as.sessionId}`);
  }
  if (as.kind === "token") headers.set("authorization", `Bearer ${as.secret}`);
  const response = await app.request(
    path,
    {
      method,
      headers,
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
    },
    { ...fromPeer(options.peer), mcpEndpoint: options.mcpEndpoint },
  );
  const text = await response.text();
  const cookie = new RegExp(`${sessionCookieName}=([^;]*)`).exec(
    response.headers.get("set-cookie") ?? "",
  );
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
    text,
    sessionId: cookie?.[1] || null,
  };
}

export async function sendForm(
  app: TestApp,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  peer?: string,
): Promise<Sent> {
  const response = await app.request(
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    },
    fromPeer(peer),
  );
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
    text,
    sessionId: null,
  };
}

export function session(sent: Sent): Credentials {
  if (!sent.sessionId) throw new Error(`No session cookie in ${sent.status}`);
  return { kind: "session", sessionId: sent.sessionId };
}
