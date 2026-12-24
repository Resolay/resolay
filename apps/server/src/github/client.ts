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

export type GitHubAuth = { kind: "app" } | TokenScope;

export type GitHubRequest = {
  method?: string;
  path: string;
  body?: unknown;
  etag?: string | null;
};

export type GitHubAnswer =
  | { kind: "answered"; status: number; etag: string | null; body: unknown }
  | { kind: "unchanged" }
  | { kind: "redirected" }
  | { kind: "limited"; until: Date }
  | { kind: "failed"; error: string };

export type GitHubClient = (
  auth: GitHubAuth,
  request: GitHubRequest,
) => Promise<GitHubAnswer>;

function limitOf(status: number, headers: IncomingHttpHeaders, now: number) {
  const retryAfter = retryAfterSeconds(headers["retry-after"], new Date(now));
  const remaining = Number(headers["x-ratelimit-remaining"]);
  const halfUsed = remaining <= Number(headers["x-ratelimit-limit"]) / 2;
  const reset = Number(headers["x-ratelimit-reset"]) * 1000 || 0;
  const refused =
    status === 429 ||
    (status === 403 && (retryAfter !== null || remaining === 0));
  if (retryAfter !== null) return { refused, until: now + retryAfter * 1000 };
  if (halfUsed) return { refused, until: Math.max(reset, now + minuteMs) };
  return { refused, until: refused ? now + minuteMs : null };
}

function jsonOf(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
}

export function githubClient(
  app: GitHubApp,
  allow: EgressAllowList,
  { apiUrl = githubApiUrl, now = Date.now } = {},
): GitHubClient {
  const api = new URL(apiUrl);
  const waits = new Map<string, number>();
  const tokens = new Map<string, Promise<InstallationToken | GitHubAnswer>>();

  function limited(budget: string): GitHubAnswer | null {
    const until = waits.get(budget) ?? 0;
    return until > now() ? { kind: "limited", until: new Date(until) } : null;
  }

  async function send(
    budget: string,
    credential: string,
    { method = "GET", path, body, etag }: GitHubRequest,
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
          authorization: `Bearer ${credential}`,
          ...(etag ? { "if-none-match": etag } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? "" : JSON.stringify(body),
      },
      allow,
      { ...limits, responseBody: "complete" },
    );
    if (result.kind === "failed") return result;
    const { status, headers } = result;
    const { refused, until } = limitOf(status, headers, now());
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
    return {
      kind: "answered",
      status,
      etag: headers.etag ?? null,
      body: jsonOf(result.body),
    };
  }

  async function issue(
    scope: TokenScope,
  ): Promise<InstallationToken | GitHubAnswer> {
    const answer = await send("app", appToken(app, now()), {
      method: "POST",
      path: `/app/installations/${scope.installationId}/access_tokens`,
      body: tokenRequest(scope),
    });
    if (answer.kind !== "answered" || answer.status >= 300) return answer;
    const token = installationToken(answer.body);
    return token ?? { kind: "failed", error: "token-answer-invalid" };
  }

  return async (auth, request) => {
    if (new URL(request.path, api).origin !== api.origin) {
      return { kind: "failed", error: "address-refused" };
    }
    if (auth.kind === "app") return send("app", appToken(app, now()), request);
    const budget = `installation/${auth.installationId}`;
    const waiting = limited(budget);
    if (waiting) return waiting;
    const key = `${budget}/${auth.kind === "list" ? "" : auth.repositoryId}`;
    const earlier = tokens.get(key);
    const held = await earlier;
    const usable = held && "token" in held && held.renewAt > now();
    let issuing = tokens.get(key);
    if (!issuing || (issuing === earlier && !usable)) {
      issuing = issue(auth);
      tokens.set(key, issuing);
    }
    const issued = await issuing;
    if (!("token" in issued)) return issued;
    const answer = await send(budget, issued.token, request);
    const refused = answer.kind === "answered" && answer.status === 401;
    if (refused) tokens.delete(key);
    return answer;
  };
}
