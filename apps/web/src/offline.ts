export const apiCacheName = "resolay-api";

export const offlineTaskLimit = 50;

export type OfflineRule =
  | { kind: "owner" }
  | { kind: "public" }
  | { kind: "personal" }
  | { kind: "task"; ref: string };

export type OfflineRequest = { method: string; url: string; headers: Headers };

type SavedRoute = {
  path: RegExp;
  ruleOf: (
    segments: RegExpExecArray,
    query: URLSearchParams,
  ) => OfflineRule | null;
};

const personal: OfflineRule = { kind: "personal" };

const savedRoutes: readonly SavedRoute[] = [
  { path: /^\/api\/v1\/me$/, ruleOf: () => ({ kind: "owner" }) },
  { path: /^\/api\/v1\/instance$/, ruleOf: () => ({ kind: "public" }) },
  {
    path: /^\/api\/v1\/(?:projects|notifications|actors|labels)$/,
    ruleOf: () => personal,
  },
  {
    path: /^\/api\/v1\/projects\/[^/]+\/(?:members|statuses)$/,
    ruleOf: () => personal,
  },
  {
    path: /^\/api\/v1\/tasks$/,
    ruleOf: (_, query) => (query.get("holder") === "me" ? personal : null),
  },
  {
    path: /^\/api\/v1\/view-preferences$/,
    ruleOf: (_, query) =>
      query.get("viewType") === "myTasks" ? personal : null,
  },
  {
    path: /^\/api\/v1\/tasks\/([^/]+)(?:\/timeline|\/subscribers)?$/,
    ruleOf: ([, ref = ""]) => ({ kind: "task", ref: decodeURIComponent(ref) }),
  },
];

export function offlineRuleFor(request: OfflineRequest): OfflineRule | null {
  if (request.method !== "GET" || request.headers.has("authorization")) {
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

export function changesSession(request: OfflineRequest): boolean {
  return sessionRoutes.test(new URL(request.url).pathname);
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

export function openTask(
  order: readonly string[],
  ref: string,
): { order: string[]; evicted: string[] } {
  const opened = [ref, ...order.filter((earlier) => earlier !== ref)];
  return {
    order: opened.slice(0, offlineTaskLimit),
    evicted: opened.slice(offlineTaskLimit),
  };
}
