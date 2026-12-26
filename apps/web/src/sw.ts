import type { Instance, PushPayload } from "@resolay/schema";
import {
  answerNetworkFirst,
  apiCacheName,
  changesSession,
  forgetSavedAnswers,
  isServerError,
  type OfflineRule,
  offlineRuleFor,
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
const latestChecks = new Map<string, number>();
const cleanupFile = "resolay-pending-cleanup";

let session = 0;
let deletions = 0;
let requestNumber = 0;
let access: "delete" | "compare" | "ready" = "delete";
let pendingWrites: Promise<unknown> = Promise.all([
  caches.open(apiCacheName).then((cache) => cache.match(ownerKey)),
  cleanupMarker(),
]).then(
  async ([owner, pending]) => {
    if (pending) await forgetThePerson().catch(() => {});
    else if (owner) access = "ready";
  },
  () => {},
);

async function cleanupMarker(create = false) {
  const directory = await navigator.storage.getDirectory();
  return directory.getFileHandle(cleanupFile, { create }).catch((error) => {
    if (error.name !== "NotFoundError") throw error;
  });
}

async function allowSavedAnswers() {
  try {
    const directory = await navigator.storage.getDirectory();
    await directory.removeEntry(cleanupFile);
  } catch {}
  access = "ready";
}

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

function afterPendingWrites<T>(
  use: () => Promise<T>,
  teamList = false,
): Promise<T> {
  const used = pendingWrites.then(use).catch(async (error) => {
    if (teamList && access === "ready") {
      deletions += 1;
      await forgetThePerson().catch(() => {});
    }
    if (access !== "ready") await cleanupMarker(true);
    throw error;
  });
  pendingWrites = used.catch(() => {});
  return used;
}

function openSavedAnswers(): Promise<Cache> {
  return access === "delete" ? forgetThePerson() : caches.open(apiCacheName);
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
  if (url.pathname.startsWith("/api/")) {
    const rule = request.mode === "navigate" ? null : offlineRuleFor(request);
    event.respondWith(
      rule ? networkFirst(event, rule) : fetchAndCheckSession(event),
    );
    return;
  }
  if (request.method !== "GET") return;
  if (request.mode === "navigate") {
    event.respondWith(
      fromTheNetwork(request).then(
        (response) =>
          isServerError(response.status) ? fromPrecache(appShell) : response,
        () => fromPrecache(appShell),
      ),
    );
    return;
  }
  if (precachedPaths.has(url.pathname)) {
    event.respondWith(fromPrecache(request));
  }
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
  if (
    changesSession(event.request) ||
    (response.status === 401 && startedIn === session)
  ) {
    endSession(event);
  }
  return response;
}

function endSession(event: FetchEvent): void {
  session += 1;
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
  const deletionsAtStart = deletions;
  const order = ++requestNumber;
  const teamList = new URL(request.url).pathname === teamsPath;
  const { response, savable } = await answerNetworkFirst(
    () => fetch(request),
    (reason) =>
      savedAnswerInTheSameSession({
        lookUp: () =>
          afterPendingWrites(async () => {
            const cache = await openSavedAnswers();
            return access === "ready" ? cache.match(request) : undefined;
          }),
        sessionChanged: () => startedIn !== session,
        reason,
      }),
  );
  if (!savable || startedIn !== session) return response;
  if (response.status === 401) {
    endSession(event);
  } else if (response.ok) {
    if (teamList || rule.kind === "owner") {
      if ((latestChecks.get(request.url) ?? 0) > order) return response;
      latestChecks.set(request.url, order);
    }
    if (rule.kind !== "owner") {
      const answer = response.clone();
      event.waitUntil(
        asLatestAnswer(request, answer, () =>
          save(request, answer, rule, startedIn, deletionsAtStart),
        ),
      );
    } else {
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
  const teamList = new URL(request.url).pathname === teamsPath;
  await response.clone().blob();
  await afterPendingWrites(async () => {
    const cache = await openSavedAnswers();
    if (startedIn !== session || access !== "ready") return;
    if (deletionsAtStart !== deletions) return;
    if (latestAnswers.get(request.url) !== response) return;
    if (teamList && (await losesATeam(cache, request, response))) {
      deletions += 1;
      await forgetWhere(
        cache,
        (saved) => saved?.kind !== "owner" && saved?.kind !== "public",
      );
    }
    if (rule.kind === "task") await recordOpenedTask(cache, rule.ref);
    await cache.put(request, await withoutPullRequestDetails(response));
  }, teamList);
}

function saveSignedInUser(
  event: FetchEvent,
  response: Response,
  startedIn: number,
): void {
  const { request } = event;
  let anotherPerson = false;
  const compare = async (user: { id: string; kind: string }) => {
    if (startedIn !== session || latestAnswers.get(request.url) !== response) {
      return;
    }
    const retry = access === "compare";
    if (access !== "delete") access = "compare";
    const cache = await openSavedAnswers();
    if (startedIn !== session) return;
    access = "compare";
    const owner = await cache.match(request);
    const changed =
      user.kind !== "human" ||
      (owner !== undefined && (await owner.json()).id !== user.id);
    if (startedIn !== session) return;
    anotherPerson = changed;
    let liveCache = cache;
    if (anotherPerson) {
      session += 1;
      liveCache = await forgetThePerson(cache);
    } else if (retry) await allowSavedAnswers();
    else access = "ready";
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

async function forgetThePerson(existing?: Cache): Promise<Cache> {
  access = "delete";
  const cache = await forgetSavedAnswers({
    forgetThePersonsAnswers: async () => {
      const cache = existing ?? (await caches.open(apiCacheName));
      await cache.delete(ownerKey);
      await forgetWhere(cache, (rule) => rule?.kind !== "public");
    },
    forgetEveryAnswer: () => caches.delete(apiCacheName),
    openTheLiveCache: () => caches.open(apiCacheName),
  });
  await allowSavedAnswers();
  return cache;
}

async function losesATeam(
  cache: Cache,
  request: Request,
  response: Response,
): Promise<boolean> {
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
