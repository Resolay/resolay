import type { Instance, PushPayload } from "@resolay/schema";
import {
  answerNetworkFirst,
  apiCacheName,
  changesSession,
  forgetSavedAnswers,
  isServerError,
  type ListPart,
  type OfflineRule,
  offlineListPages,
  offlineRuleFor,
  offlineTaskLimit,
  offlineTeamLimit,
  openTask,
  readJson,
  savedAnswerInTheSameSession,
  sessionRefused,
  unauthenticated,
  wholeListOf,
  withoutPullRequestDetails,
  withoutSavedAnswerHeader,
} from "./offline.ts";
import {
  inPushOrder,
  noSubscriptionOfTheSession,
  pushChannelOf,
  pushLocksAvailable,
  registerSubscription,
  subscribeAndRegister,
  unsubscribe,
} from "./push.ts";

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE__: { name: string; urls: string[] };
declare global {
  interface ServiceWorkerGlobalScopeEventMap {
    pushsubscriptionchange: PushSubscriptionChangeEvent;
  }
}

const precache = __PRECACHE__;
const precachedPaths = new Set(precache.urls);
const appShell = "/index.html";
const opened = {
  task: { key: "/offline/opened-tasks", limit: offlineTaskLimit },
  team: { key: "/offline/opened-teams", limit: offlineTeamLimit },
};
const ownerKey = "/api/v1/me";
const teamsPath = "/api/v1/projects";
const latestAnswers = new Map<string, Response>();
const latestChecks = new Map<string, number>();
const refsToForget = new Set<string>();

type Start = {
  request: Request;
  startedIn: number;
  deletionsAtStart: number;
  order: number;
};
type Reading = Start & { parts: ListPart[] };
const readings = new Map<string, Reading>();

let requestNumber = 0;
let session = 0;
let deletions = 0;
let cleanupPending = true;
let personUnknown = false;
let pendingWrites: Promise<unknown> = caches
  .open(apiCacheName)
  .then((cache) => cache.match(ownerKey))
  .then(
    (owner) => {
      cleanupPending = owner === undefined;
    },
    () => {},
  );

async function asLatestAnswer(
  request: Request,
  response: Response,
  order: number,
  save: () => Promise<void>,
): Promise<void> {
  const { pathname } = new URL(request.url);
  if (pathname === ownerKey || pathname === teamsPath) {
    const body = await readJson(response);
    const valid =
      pathname === ownerKey
        ? typeof body?.id === "string" && ["human", "agent"].includes(body.kind)
        : Array.isArray(body?.data) &&
          body.data.every((t: { id: string }) => typeof t?.id === "string");
    if (!valid || order < (latestChecks.get(request.url) ?? 0)) return;
    latestChecks.set(request.url, order);
  }
  latestAnswers.set(request.url, response);
  return save().finally(() => {
    if (latestAnswers.get(request.url) === response) {
      latestAnswers.delete(request.url);
    }
  });
}

function afterPendingWrites<T>(use: () => Promise<T>): Promise<T> {
  const used = pendingWrites.then(use);
  pendingWrites = used.catch(() => {});
  return used;
}

async function openSavedAnswers(remove?: string): Promise<Cache> {
  if (remove) refsToForget.add(remove);
  const cache = cleanupPending
    ? await forgetThePerson()
    : await caches.open(apiCacheName);
  if (refsToForget.size) {
    await forgetRefs(cache, refsToForget);
    refsToForget.clear();
  }
  return cache;
}

async function fromTheNetwork(request: Request | string): Promise<Response> {
  return withoutSavedAnswerHeader(await fetch(request));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(precache.name).then((cache) => cache.addAll(precache.urls)),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const kept = new Set([precache.name, apiCacheName]);
      const stale = (await caches.keys()).filter((name) => !kept.has(name));
      await Promise.all(stale.map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (changesSession(request)) {
    event.respondWith(fetchAndCheckSession(event));
    return;
  }
  if (request.method !== "GET") return;
  if (request.mode === "navigate") {
    if (!url.pathname.startsWith("/api/")) {
      event.respondWith(
        fromTheNetwork(request).then(
          (response) =>
            isServerError(response.status) ? fromPrecache(appShell) : response,
          () => fromPrecache(appShell),
        ),
      );
    }
    return;
  }
  if (precachedPaths.has(url.pathname)) {
    event.respondWith(fromPrecache(request));
    return;
  }
  const rule = offlineRuleFor(request);
  if (rule !== null) event.respondWith(networkFirst(event, rule));
});

self.addEventListener("message", (event) => {
  if (event.data === unauthenticated) endSession(event);
});

self.addEventListener("push", (event) => {
  if (event.data === null) {
    throw new Error("A push from Resolay always carries a payload");
  }
  const { title, body, tag, url }: PushPayload = event.data.json();
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      icon: "/icon-192.png",
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url }: { url: string } = event.notification.data;
  event.waitUntil(openAt(url));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    inPushOrder(() =>
      subscribeAndRegister({
        pushManager: self.registration.pushManager,
        channel: pushChannelOf(navigator),
        vapidPublicKey: async () => {
          const instance: Instance = await (
            await fetch("/api/v1/instance", { cache: "no-store" })
          ).json();
          return instance.vapidPublicKey;
        },
        register: (subscription) => registerSubscription(fetch, subscription),
      }),
    ).catch(() => {}),
  );
});

async function openAt(url: string): Promise<void> {
  const target = new URL(url, self.location.origin);
  if (target.origin !== self.location.origin) return;
  const [open] = await self.clients.matchAll({ type: "window" });
  if (open === undefined) {
    await self.clients.openWindow(target.href);
    return;
  }
  await (await open.focus()).navigate(target.href);
}

async function fetchAndCheckSession(event: FetchEvent): Promise<Response> {
  const startedIn = session;
  const response = await fromTheNetwork(event.request);
  if (response.status === 401) {
    const refused =
      new URL(event.request.url).pathname === ownerKey ||
      sessionRefused(event.request, (await readJson(response))?.type);
    if (startedIn === session && refused) endSession(event);
  } else if (response.status < 400 && changesSession(event.request)) {
    endSession(event);
  }
  return response;
}

function endSession(event: ExtendableEvent): void {
  session += 1;
  personUnknown = false;
  latestChecks.clear();
  event.waitUntil(
    endPushIf(() => noSubscriptionOfTheSession(fetch).catch(() => true)),
  );
  event.waitUntil(afterPendingWrites(() => forgetThePerson()));
}

async function endPushIf(pushEnds: () => Promise<boolean>): Promise<void> {
  const endPush = async () => {
    if (await pushEnds()) await unsubscribe(self.registration.pushManager);
  };
  await (pushLocksAvailable() ? inPushOrder(endPush) : endPush()).catch(
    () => {},
  );
}

async function fromPrecache(request: Request | string): Promise<Response> {
  const precached = await caches.match(request, { cacheName: precache.name });
  return precached === undefined
    ? fromTheNetwork(request)
    : withoutSavedAnswerHeader(precached);
}

async function networkFirst(
  event: FetchEvent,
  rule: OfflineRule,
): Promise<Response> {
  const { request } = event;
  const startedIn = session;
  const order = ++requestNumber;
  const start = { request, startedIn, deletionsAtStart: deletions, order };
  const list = new URL(request.url);
  const cursor = list.searchParams.get("cursor");
  list.searchParams.delete("cursor");
  const readingKey = `${event.clientId} ${list}`;
  const reading =
    cursor === null ? { ...start, parts: [] } : readings.get(readingKey);
  const { response, savable } = await answerNetworkFirst(
    () => fetchAndCheckSession(event),
    (reason) =>
      savedAnswerInTheSameSession({
        lookUp: () =>
          afterPendingWrites(async () => {
            const cache = await openSavedAnswers();
            return personUnknown ? undefined : cache.match(request);
          }),
        sessionChanged: () => startedIn !== session,
        reason,
      }),
  );
  if (savable && startedIn === session) {
    if ("ref" in rule && [403, 404].includes(response.status)) {
      latestChecks.set(rule.ref, requestNumber);
      event.waitUntil(afterPendingWrites(() => openSavedAnswers(rule.ref)));
    } else if (response.ok && rule.kind === "teamList") {
      if (!reading) return response;
      const part = { cursor, page: readJson(response) };
      event.waitUntil(readOn(readingKey, reading, part, rule));
    } else if (response.ok && rule.kind !== "owner") {
      const answer = response.clone();
      event.waitUntil(
        asLatestAnswer(request, answer, order, () => save(start, answer, rule)),
      );
    } else if (response.ok) {
      saveSignedInUser(event, response.clone(), startedIn, order);
    }
  }
  return response;
}

async function readOn(
  key: string,
  earlier: Reading,
  part: ListPart,
  rule: OfflineRule,
): Promise<void> {
  if (earlier.parts.length === offlineListPages) return;
  const reading = { ...earlier, parts: [...earlier.parts, part] };
  const { request, order } = reading;
  if (order >= (readings.get(key)?.order ?? 0)) readings.set(key, reading);
  const whole = await wholeListOf(reading.parts);
  if (whole === null) return;
  if (readings.get(key) === reading) readings.delete(key);
  if (order < (latestChecks.get(request.url) ?? 0)) return;
  latestChecks.set(request.url, order);
  const tooLong = whole === "too long";
  const answer = tooLong ? new Response() : whole;
  await asLatestAnswer(request, answer, order, () =>
    save(reading, answer, rule, tooLong),
  );
}

async function save(
  { request, startedIn, deletionsAtStart, order }: Start,
  response: Response,
  rule: OfflineRule,
  tooLong = false,
): Promise<void> {
  await response.clone().blob();
  await afterPendingWrites(async () => {
    const cache = await openSavedAnswers();
    if (startedIn !== session || personUnknown) return;
    const teams = new URL(request.url).pathname === teamsPath;
    if (deletionsAtStart !== deletions && !teams) return;
    if (latestAnswers.get(request.url) !== response) return;
    if ("ref" in rule && order <= (latestChecks.get(rule.ref) ?? 0)) return;
    if (await losesATeam(cache, request, response)) {
      deletions += 1;
      await forgetWhere(
        cache,
        (saved) => saved?.kind !== "owner" && saved?.kind !== "public",
      );
    }
    if (rule.kind === "task" || rule.kind === "team")
      await recordOpened(cache, rule);
    if (rule.kind === "teamList") {
      const teams = await openedBefore(cache, opened.team.key);
      if (tooLong || !teams.includes(rule.ref))
        return void (await cache.delete(request));
    }
    await cache.put(request, await withoutPullRequestDetails(response));
  });
}

function saveSignedInUser(
  event: FetchEvent,
  response: Response,
  startedIn: number,
  order: number,
): void {
  const { request } = event;
  let anotherPerson = false;
  const compare = async (user: { id: string; kind: string }) => {
    if (startedIn !== session || latestAnswers.get(request.url) !== response)
      return;
    personUnknown = true;
    const cache = await openSavedAnswers();
    if (startedIn !== session) return;
    const owner = await cache.match(request);
    const changed =
      user.kind !== "human" ||
      (owner !== undefined && (await owner.json()).id !== user.id);
    if (startedIn !== session) return;
    anotherPerson = changed;
    personUnknown = false;
    let liveCache = cache;
    if (anotherPerson) {
      session += 1;
      liveCache = await forgetThePerson(cache);
    }
    const newest = anotherPerson || latestAnswers.get(request.url) === response;
    if (user.kind === "human" && newest) await liveCache.put(request, response);
  };
  const saved = asLatestAnswer(request, response, order, () =>
    response
      .clone()
      .json()
      .then((user) => afterPendingWrites(() => compare(user))),
  );
  event.waitUntil(saved);
  event.waitUntil(
    endPushIf(() =>
      saved.then(
        () => anotherPerson,
        () => anotherPerson,
      ),
    ),
  );
}

async function forgetThePerson(existing?: Cache): Promise<Cache> {
  cleanupPending = true;
  const cache = await forgetSavedAnswers({
    forgetThePersonsAnswers: async () => {
      const cache = existing ?? (await caches.open(apiCacheName));
      await cache.delete(ownerKey);
      await forgetWhere(cache, (rule) => rule?.kind !== "public");
    },
    forgetEveryAnswer: () => caches.delete(apiCacheName),
    openTheLiveCache: () => caches.open(apiCacheName),
  });
  cleanupPending = false;
  return cache;
}

async function losesATeam(
  cache: Cache,
  request: Request,
  response: Response,
): Promise<boolean> {
  if (new URL(request.url).pathname !== teamsPath) return false;
  const saved = await cache.match(request);
  if (saved === undefined) return false;
  const [before, now] = await Promise.all([
    teamPageOf(saved),
    teamPageOf(response.clone()),
  ]);
  if (before.nextCursor && !now.nextCursor) return true;
  const roles = new Map(now.data.map(({ id, myRole }) => [id, myRole]));
  return before.data.some(
    ({ id, myRole }) =>
      !roles.has(id) || (myRole !== null && roles.get(id) === null),
  );
}

type TeamPage = {
  data: { id: string; myRole: string | null }[];
  nextCursor: string | null;
};

function teamPageOf(answer: Response): Promise<TeamPage> {
  return answer.json();
}

async function forgetWhere(
  cache: Cache,
  forgets: (rule: OfflineRule | null) => boolean,
): Promise<void> {
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((key) => forgets(offlineRuleFor(key)))
      .map((key) => cache.delete(key)),
  );
}

function forgetRefs(cache: Cache, refs: ReadonlySet<string>): Promise<void> {
  return forgetWhere(
    cache,
    (rule) => rule !== null && "ref" in rule && refs.has(rule.ref),
  );
}

async function openedBefore(cache: Cache, key: string): Promise<string[]> {
  const saved = await cache.match(key);
  return saved === undefined ? [] : saved.json();
}

async function recordOpened(
  cache: Cache,
  { kind, ref }: { kind: keyof typeof opened; ref: string },
): Promise<void> {
  const { key, limit } = opened[kind];
  const before = await openedBefore(cache, key);
  const { order, evicted } = openTask(before, ref, limit);
  await cache.put(key, Response.json(order));
  if (evicted.length > 0) await forgetRefs(cache, new Set(evicted));
}
