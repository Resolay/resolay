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

const owner: OfflineRule = { kind: "owner" };
const personal: OfflineRule = { kind: "personal" };

const savedRoutes: readonly SavedRoute[] = [
  { path: /^\/api\/v1\/me$/, ruleOf: () => owner },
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
    ruleOf: (_, query) =>
      query.get("holder") === "me" && query.get("open") === "true"
        ? personal
        : null,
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

export function openTask(
  order: readonly string[],
  ref: string,
  limit = offlineTaskLimit,
): { order: string[]; evicted: string[] } {
  const opened = [ref, ...order.filter((earlier) => earlier !== ref)];
  return { order: opened.slice(0, limit), evicted: opened.slice(limit) };
}
