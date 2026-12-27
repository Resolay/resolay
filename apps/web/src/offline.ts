import type { ProblemType } from "@resolay/schema";

export const apiCacheName = "resolay-api-2";

export const offlineTaskLimit = 50;

export const offlineTeamLimit = 5;

export const offlineListPages = 10;

export function readJson(response: Response) {
  const copy = response.clone();
  return copy.json().catch(() => null);
}

export const unauthenticated: ProblemType<"unauthenticated"> =
  "urn:resolay:problem:unauthenticated";

export const sessionRefused = (request: Request, type: unknown) =>
  type === unauthenticated &&
  request.credentials !== "omit" &&
  !request.headers.has("authorization");

export const liveOnlyHeader = "resolay-live-only";

export type OfflineRule =
  | { kind: "owner" }
  | { kind: "public" }
  | { kind: "personal" }
  | { kind: "task"; ref: string }
  | { kind: "team"; ref: string }
  | { kind: "teamList"; ref: string };

export type OfflineRequest = { method: string; url: string; headers: Headers };

type SavedRoute = {
  path: RegExp;
  ruleOf: (
    segments: RegExpExecArray,
    query: URLSearchParams,
  ) => OfflineRule | null;
};

const personal: OfflineRule = { kind: "personal" };

const ofTeam = (kind: "team" | "teamList", ref: string | null) =>
  ref === null ? null : { kind, ref };

const plainListQuery = /^(?:cursor|limit|project|rowContext|sort)$/;

const isPlainList = (query: URLSearchParams) =>
  query.get("rowContext") === "true" &&
  [...query.keys()].every((name) => plainListQuery.test(name));

const savedRoutes: readonly SavedRoute[] = [
  { path: /^\/api\/v1\/me$/, ruleOf: () => ({ kind: "owner" }) },
  { path: /^\/api\/v1\/instance$/, ruleOf: () => ({ kind: "public" }) },
  {
    path: /^\/api\/v1\/(?:projects|favorites|notifications|actors|labels)$/,
    ruleOf: () => personal,
  },
  {
    path: /^\/api\/v1\/projects\/[^/]+\/(?:members|statuses)$/,
    ruleOf: () => personal,
  },
  {
    path: /^\/api\/v1\/projects\/([^/]+)$/,
    ruleOf: ([, ref = ""]) => ofTeam("team", decodeURIComponent(ref)),
  },
  {
    path: /^\/api\/v1\/tasks$/,
    ruleOf: (_, query) =>
      !query.has("view") &&
      query.get("handoffLine") !== "true" &&
      [query.get("assignee"), query.get("delegate")].includes("me")
        ? personal
        : isPlainList(query)
          ? ofTeam("teamList", query.get("project"))
          : null,
  },
  {
    path: /^\/api\/v1\/view-preferences$/,
    ruleOf: (_, query) =>
      query.get("viewType") === "myTasks"
        ? personal
        : ofTeam("team", query.get("project")),
  },
  {
    path: /^\/api\/v1\/tasks\/([^/]+)(?:\/timeline|\/subscribers)?$/,
    ruleOf: ([, ref = ""], query) =>
      query.get("include") === "comments"
        ? null
        : { kind: "task", ref: decodeURIComponent(ref) },
  },
];

export function offlineRuleFor(request: OfflineRequest): OfflineRule | null {
  if (
    request.method !== "GET" ||
    request.headers.has(liveOnlyHeader) ||
    request.headers.has("authorization")
  ) {
    return null;
  }
  const { pathname, searchParams } = new URL(request.url);
  for (const { path, ruleOf } of savedRoutes) {
    const segments = path.exec(pathname);
    if (segments !== null) return ruleOf(segments, searchParams);
  }
  return null;
}

const sessionRoutes =
  /^\/api\/v1\/(?:auth\/.+|setup|invite-tokens\/[^/]+\/accept)$/;

const signInLinkRoute = /^\/api\/v1\/sign-in-links\/[^/]+$/;

export function changesSession({ method, url }: OfflineRequest): boolean {
  const { pathname } = new URL(url);
  return (
    sessionRoutes.test(pathname) ||
    (method === "POST" && signInLinkRoute.test(pathname))
  );
}

export const savedAnswerHeader = "resolay-saved-answer";

export type SavedAnswerReason = "network" | "server";

export function isServerError(status: number): boolean {
  return status >= 500 && status <= 599;
}

function withHeaders(
  response: Response,
  change: (headers: Headers) => void,
): Response {
  const headers = new Headers(response.headers);
  change(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function savedAnswerBecause(
  saved: Response,
  reason: SavedAnswerReason,
): Response {
  return withHeaders(saved, (headers) =>
    headers.set(savedAnswerHeader, reason),
  );
}

export function withoutSavedAnswerHeader(response: Response): Response {
  return response.headers.has(savedAnswerHeader)
    ? withHeaders(response, (headers) => headers.delete(savedAnswerHeader))
    : response;
}

export function savedAnswerReasonOf(
  response: Response,
): SavedAnswerReason | null {
  const reason = response.headers.get(savedAnswerHeader);
  return reason === "network" || reason === "server" ? reason : null;
}

const withoutDetails = (link: object) => ({ ...link, details: null });

function withoutGitHubValues(key: string, value: unknown) {
  if (key === "pullRequestState") return null;
  if (key === "pullRequestDraft") return undefined;
  return key === "pullRequests" && Array.isArray(value)
    ? value.map(withoutDetails)
    : value;
}

export async function withoutPullRequestDetails(response: Response) {
  const answer = await response.clone().text();
  return answer.includes('"pullRequest')
    ? new Response(
        JSON.stringify(JSON.parse(answer, withoutGitHubValues)),
        response,
      )
    : response;
}

export async function savedAnswerInTheSameSession({
  lookUp,
  sessionChanged,
  reason,
}: {
  lookUp: () => Promise<Response | undefined>;
  sessionChanged: () => boolean;
  reason: SavedAnswerReason;
}): Promise<Response | null> {
  const saved = await lookUp().catch(() => undefined);
  if (saved === undefined || sessionChanged()) return null;
  return savedAnswerBecause(saved, reason);
}

export async function answerNetworkFirst(
  fromTheNetwork: () => Promise<Response>,
  saved: (reason: SavedAnswerReason) => Promise<Response | null>,
): Promise<{ response: Response; savable: boolean }> {
  let response: Response;
  try {
    response = withoutSavedAnswerHeader(await fromTheNetwork());
  } catch (networkError) {
    const fallback = await saved("network");
    if (fallback === null) throw networkError;
    return { response: fallback, savable: false };
  }
  if (isServerError(response.status)) {
    return { response: (await saved("server")) ?? response, savable: false };
  }
  return { response, savable: true };
}

export async function forgetSavedAnswers<LiveCache>({
  forgetThePersonsAnswers,
  forgetEveryAnswer,
  openTheLiveCache,
}: {
  forgetThePersonsAnswers: () => Promise<void>;
  forgetEveryAnswer: () => Promise<unknown>;
  openTheLiveCache: () => Promise<LiveCache>;
}): Promise<LiveCache> {
  await forgetThePersonsAnswers().catch(() => forgetEveryAnswer());
  return openTheLiveCache();
}

export function openTask(
  order: readonly string[],
  ref: string,
  limit = offlineTaskLimit,
): { order: string[]; evicted: string[] } {
  const opened = [ref, ...order.filter((earlier) => earlier !== ref)];
  return {
    order: opened.slice(0, limit),
    evicted: opened.slice(limit),
  };
}

export type ListPart = {
  cursor: string | null;
  page: Promise<{ data: object[]; nextCursor: string | null } | null>;
};

export async function wholeListOf(
  parts: readonly ListPart[],
): Promise<Response | "too long" | null> {
  const rows: object[] = [];
  let next: string | null = null;
  for (const { cursor, page } of parts) {
    const read = await page;
    if (!Array.isArray(read?.data) || cursor !== next) return null;
    rows.push(...read.data);
    next = read.nextCursor;
  }
  if (next === null) return Response.json({ data: rows, nextCursor: null });
  return parts.length < offlineListPages ? null : "too long";
}
