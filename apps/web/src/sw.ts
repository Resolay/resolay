import type { Instance, PushPayload } from "@resolay/schema";
import {
  answerNetworkFirst,
  apiCacheName,
  changesSession,
  forgetSavedAnswers,
  isServerError,
  type OfflineRule,
  offlineRuleFor,
  offlineTeamListLimit,
  openTask,
  savedAnswerInTheSameSession,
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
const openedTasksKey = "/offline/opened-tasks";
const ownerKey = "/api/v1/me";
const teamsPath = "/api/v1/projects";
const latestAnswers = new Map<string, Response>();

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

function asLatestAnswer<T>(
  request: Request,
  response: Response,
  save: () => Promise<T>,
): Promise<T> {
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

function openSavedAnswers(): Promise<Cache> {
  return cleanupPending ? forgetThePerson() : caches.open(apiCacheName);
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
    event.respondWith(fetchThenForgetThePerson(event));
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

async function fetchThenForgetThePerson(event: FetchEvent): Promise<Response> {
  const response = await fromTheNetwork(event.request);
  endSession(event);
  return response;
}

function endSession(event: FetchEvent): void {
  session += 1;
  event.waitUntil(
    endPushIf(() => noSubscriptionOfTheSession(fetch).catch(() => true)),
  );
  event.waitUntil(afterPendingWrites(forgetThePerson));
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
  const deletionsAtStart = deletions;
  const { response, savable } = await answerNetworkFirst(
    () => fetch(request),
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
    if (rule.kind !== "owner") {
      const answer = response.clone();
      event.waitUntil(
        asLatestAnswer(request, answer, () =>
          save(request, answer, rule, startedIn, deletionsAtStart),
        ),
      );
    } else if (response.status === 401) {
      endSession(event);
    } else if (response.ok) {
      saveSignedInUser(event, response.clone(), startedIn);
    }
  }
  return response;
}

async function save(
  request: Request,
  response: Response,
  rule: OfflineRule,
  startedIn: number,
  deletionsAtStart: number,
): Promise<void> {
  await response.clone().blob();
  await afterPendingWrites(async () => {
    const cache = await openSavedAnswers();
    if (startedIn !== session || personUnknown || !response.ok) return;
    if (deletionsAtStart !== deletions) return;
    if (latestAnswers.get(request.url) !== response) return;
    if (await losesATeam(cache, request, response)) {
      deletions += 1;
      await forgetWhere(
        cache,
        (saved) => saved?.kind !== "owner" && saved?.kind !== "public",
      );
    }
    if (rule.kind === "task") await recordOpenedTask(cache, rule.ref);
    if (rule.kind === "teamList") await makeRoomForTeamList(cache, request);
    await cache.put(request, await withoutPullRequestDetails(response));
  });
}

function saveSignedInUser(
  event: FetchEvent,
  response: Response,
  startedIn: number,
): void {
  const { request } = event;
  let anotherPerson = false;
  const compare = async (user: { id: string; kind: string }) => {
    if (startedIn !== session) return;
    personUnknown = true;
    const cache = await openSavedAnswers();
    if (startedIn !== session) return;
    const owner = await cache.match(request);
    anotherPerson =
      user.kind !== "human" ||
      (owner !== undefined && (await owner.json()).id !== user.id);
    personUnknown = false;
    let liveCache = cache;
    if (anotherPerson) {
      session += 1;
      liveCache = await forgetThePerson();
    }
    const newest = anotherPerson || latestAnswers.get(request.url) === response;
    if (user.kind === "human" && newest) await liveCache.put(request, response);
  };
  const saved = asLatestAnswer(request, response, () =>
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

async function forgetThePerson(): Promise<Cache> {
  cleanupPending = true;
  const cache = await forgetSavedAnswers({
    forgetThePersonsAnswers: async () => {
      const cache = await caches.open(apiCacheName);
      await cache.delete(ownerKey);
      await forgetWhere(cache, (rule) => rule?.kind !== "public");
    },
    forgetEveryAnswer: () => caches.delete(apiCacheName),
    openTheLiveCache: () => caches.open(apiCacheName),
  });
  cleanupPending = false;
  personUnknown = false;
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
  const kept = new Set(now.data.map(({ id }) => id));
  return before.data.some(({ id }) => !kept.has(id));
}

type TeamPage = { data: { id: string }[]; nextCursor: string | null };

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

async function makeRoomForTeamList(
  cache: Cache,
  request: Request,
): Promise<void> {
  await cache.delete(request);
  const oldestFirst = (await cache.keys()).filter(
    (key) => offlineRuleFor(key)?.kind === "teamList",
  );
  const evicted = oldestFirst.slice(0, 1 - offlineTeamListLimit);
  await Promise.all(evicted.map((key) => cache.delete(key)));
}

async function recordOpenedTask(cache: Cache, ref: string): Promise<void> {
  const saved = await cache.match(openedTasksKey);
  const { order, evicted } = openTask(
    saved === undefined ? [] : await saved.json(),
    ref,
  );
  await cache.put(openedTasksKey, Response.json(order));
  if (evicted.length === 0) return;
  const gone = new Set(evicted);
  await forgetWhere(
    cache,
    (rule) => rule?.kind === "task" && gone.has(rule.ref),
  );
}
