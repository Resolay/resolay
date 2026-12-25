import type { IncomingHttpHeaders } from "node:http";
import { checkedRequest } from "../events/checked-request.ts";
import type { EgressAllowList } from "../events/egress.ts";
import { retryAfterSeconds } from "../events/http-post.ts";
import {
  appToken,
  type GitHubApp,
  type InstallationToken,
  installationToken,
  type TokenScope,
  tokenRequest,
} from "./token.ts";

const githubApiUrl = "https://api.github.com";
const limits = { timeoutMs: 10_000, maxResponseBytes: 4 * 1024 * 1024 };
const minuteMs = 60_000;
const secondaryLimit = /secondary rate limit/i;

export type GitHubAuth = { kind: "app" } | TokenScope;

export type GitHubRequest = { path: string; etag?: string | null };

export type GitHubAnswer =
  | { kind: "answered"; status: number; etag: string | null; body: unknown }
  | { kind: "unchanged" }
  | { kind: "redirected" }
  | { kind: "limited"; until: Date }
  | { kind: "token-refused"; status: number }
  | { kind: "failed"; error: string };

export type GitHubClient = {
  (auth: GitHubAuth, request: GitHubRequest): Promise<GitHubAnswer>;
  kept: () => number;
};

export type GitHubLink = {
  convert: (code: string) => Promise<GitHubAnswer>;
  setWebhook: (
    app: GitHubApp,
    webhook: { url: string; secret: string },
  ) => Promise<GitHubAnswer>;
  as: (app: GitHubApp) => GitHubClient;
  paused: (installationId: number) => boolean;
};

export type GitHubFailure = "blocked" | "no answer" | "refused" | "limited";

type Issued = InstallationToken | GitHubAnswer;
type Held = { issuing: Promise<Issued>; renewAt: number };

function numberOf(header: string | string[] | undefined): number | null {
  const text = typeof header === "string" ? header.trim() : "";
  return text !== "" && Number.isFinite(Number(text)) ? Number(text) : null;
}

function timeOf(ms: number | null): number {
  return ms !== null && Number.isFinite(new Date(ms).getTime()) ? ms : 0;
}

function limitOf(
  status: number,
  headers: IncomingHttpHeaders,
  body: unknown,
  now: number,
) {
  const retryAfter = retryAfterSeconds(headers["retry-after"], new Date(now));
  const retryAt = timeOf(retryAfter === null ? null : now + retryAfter * 1000);
  const limit = numberOf(headers["x-ratelimit-limit"]);
  const remaining = numberOf(headers["x-ratelimit-remaining"]);
  const reset = numberOf(headers["x-ratelimit-reset"]);
  const halfUsed =
    remaining !== null && limit !== null && remaining <= limit / 2;
  const refused =
    status === 429 ||
    (status === 403 &&
      (retryAt > 0 ||
        remaining === 0 ||
        secondaryLimit.test(String(Object(body).message))));
  const resetAt = timeOf(reset === null ? null : reset * 1000);
  const soon = now + minuteMs;
  const half = halfUsed ? (resetAt > now ? resetAt : soon) : null;
  const latest = Math.max(retryAt, remaining === 0 ? resetAt : 0);
  if (latest > now) return { refused, until: latest, half };
  return { refused, until: refused || remaining === 0 ? soon : null, half };
}

export function jsonOf(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

function transport(api: URL, allow: EgressAllowList, now: () => number) {
  const waits = new Map<string, number>();

  function limited(budget: string): GitHubAnswer | null {
    const until = waits.get(budget) ?? 0;
    return until > now() ? { kind: "limited", until: new Date(until) } : null;
  }

  async function send(
    budget: string,
    credential: string | null,
    path: string,
    {
      etag,
      post,
      method = post === undefined ? "GET" : "POST",
    }: { etag?: string | null | undefined; post?: unknown; method?: string },
  ): Promise<GitHubAnswer> {
    const waiting = limited(budget);
    if (waiting) return waiting;
    const result = await checkedRequest(
      new URL(path, api),
      {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10",
          "user-agent": "resolay",
          ...(credential === null
            ? {}
            : { authorization: `Bearer ${credential}` }),
          ...(etag ? { "if-none-match": etag } : {}),
          ...(post === undefined ? {} : { "content-type": "application/json" }),
        },
        body: post === undefined ? "" : JSON.stringify(post),
      },
      allow,
      { ...limits, responseBody: "complete" },
    );
    if (result.kind === "failed") return result;
    const { status, headers } = result;
    const body = jsonOf(result.body);
    const { refused, until, half } = limitOf(status, headers, body, now());
    if (half !== null) waits.set(`${budget}/reads`, half);
    if (until !== null) {
      const wait = Math.max(until, waits.get(budget) ?? 0);
      waits.set(budget, wait);
      if (refused) return { kind: "limited", until: new Date(wait) };
    }
    if (status === 304) return { kind: "unchanged" };
    if (status >= 300 && status < 400) return { kind: "redirected" };
    if (!result.readToEnd) {
      return { kind: "failed", error: "response-too-large" };
    }
    return { kind: "answered", status, etag: headers.etag ?? null, body };
  }

  return { api, now, waits, limited, send };
}

export function failureOf(answer: GitHubAnswer): GitHubFailure | null {
  if (answer.kind === "answered") {
    if (answer.status < 300) return null;
    return answer.status < 500 ? "refused" : "no answer";
  }
  if (answer.kind === "limited") return "limited";
  if (answer.kind === "token-refused") return "refused";
  const blocked = answer.kind === "failed" && answer.error === "egress-blocked";
  return blocked ? "blocked" : "no answer";
}

export function githubLink(
  allow: EgressAllowList,
  { apiUrl = githubApiUrl, now = Date.now } = {},
): GitHubLink {
  const shared = transport(new URL(apiUrl), allow, now);
  let held: { app: GitHubApp; client: GitHubClient } | null = null;
  return {
    convert: (code) => {
      const path = `/app-manifests/${encodeURIComponent(code)}/conversions`;
      return shared.send("manifest", null, path, { post: {} });
    },
    setWebhook: (app, { url, secret }) =>
      shared.send("app", appToken(app, now()), "/app/hook/config", {
        method: "PATCH",
        post: { url, secret, content_type: "json", insecure_ssl: "0" },
      }),
    as: (app) => {
      const { clientId, privateKey } = held?.app ?? {};
      if (clientId !== app.clientId || !privateKey?.equals(app.privateKey)) {
        held = { app, client: clientOver(app, shared) };
      }
      return (held as { client: GitHubClient }).client;
    },
    paused: (installationId) =>
      ["", "/reads"].some((part) =>
        shared.limited(`installation/${installationId}${part}`),
      ),
  };
}

export function githubClient(
  app: GitHubApp,
  allow: EgressAllowList,
  { apiUrl = githubApiUrl, now = Date.now } = {},
): GitHubClient {
  return clientOver(app, transport(new URL(apiUrl), allow, now));
}

function clientOver(
  app: GitHubApp,
  { api, now, waits, limited, send }: ReturnType<typeof transport>,
): GitHubClient {
  const tokens = new Map<string, Held>();

  async function issue(scope: TokenScope): Promise<Issued> {
    const path = `/app/installations/${scope.installationId}/access_tokens`;
    const post = tokenRequest(scope);
    const answer = await send("app", appToken(app, now()), path, { post });
    const invalid = { kind: "failed", error: "token-answer-invalid" } as const;
    if (answer.kind === "limited" || answer.kind === "failed") return answer;
    if (answer.kind !== "answered") return invalid;
    if (answer.status >= 300) {
      return { kind: "token-refused", status: answer.status };
    }
    return installationToken(answer.body) ?? invalid;
  }

  function renew(key: string, scope: TokenScope): Held {
    for (const [other, { renewAt }] of tokens)
      if (renewAt <= now()) tokens.delete(other);
    for (const [budget, until] of waits)
      if (until <= now()) waits.delete(budget);
    const held: Held = {
      renewAt: Number.POSITIVE_INFINITY,
      issuing: issue(scope).then((issued) => {
        if ("token" in issued) held.renewAt = issued.renewAt;
        else if (tokens.get(key) === held) tokens.delete(key);
        return issued;
      }),
    };
    tokens.set(key, held);
    return held;
  }

  async function request(
    auth: GitHubAuth,
    { path, etag }: GitHubRequest,
  ): Promise<GitHubAnswer> {
    if (URL.parse(path, api)?.href !== api.origin + path) {
      return { kind: "failed", error: "address-refused" };
    }
    if (auth.kind === "app") {
      return send("app", appToken(app, now()), path, { etag });
    }
    const budget = `installation/${auth.installationId}`;
    const reads = auth.kind === "list" ? budget : `${budget}/reads`;
    const waiting = limited(budget) ?? limited(reads);
    if (waiting) return waiting;
    const key = `${budget}/${auth.kind === "list" ? "" : auth.repositoryId}`;
    const current = tokens.get(key);
    const held =
      current && current.renewAt > now() ? current : renew(key, auth);
    const issued = await held.issuing;
    if (!("token" in issued)) return issued;
    const answer = await send(budget, issued.token, path, { etag });
    const refused = answer.kind === "answered" && answer.status === 401;
    if (refused && tokens.get(key) === held) tokens.delete(key);
    return answer;
  }

  return Object.assign(request, { kept: () => tokens.size + waits.size });
}
