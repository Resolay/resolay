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
  withoutSavedAnswerHeader,
} from "./offline.ts";
import {
  inPushOrder,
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

let session = 0;
let cleanups = 0;
let pendingWrites: Promise<unknown> = Promise.resolve();
let cleanupPending = false;

function afterPendingWrites<T>(use: () => Promise<T>): Promise<T> {
  const used = pendingWrites.then(use);
  pendingWrites = used.catch(() => {});
  return used;
}

function openCleanCache(): Promise<Cache> {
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
  cleanups += 1;
  event.waitUntil(endPushIf(Promise.resolve(true)));
  event.waitUntil(afterPendingWrites(forgetThePerson));
}

async function endPushIf(sessionEnded: Promise<boolean>): Promise<void> {
  const endPush = async () => {
    if (await sessionEnded) await unsubscribe(self.registration.pushManager);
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
  const startedAfter = cleanups;
  const { response, savable } = await answerNetworkFirst(
    () => fetch(request),
    (reason) =>
      savedAnswerInTheSameSession({
        lookUp: () =>
          afterPendingWrites(async () =>
            (await openCleanCache()).match(request),
          ),
        sessionChanged: () => startedIn !== session,
        reason,
      }),
  );
  if (savable && startedIn === session) {
    if (rule.kind !== "owner") {
      event.waitUntil(save(request, response.clone(), rule, startedAfter));
    } else if (response.status === 401) {
      endSession(event);
    } else if (response.ok) {
      saveSignedInUser(event, response.clone(), startedIn, startedAfter);
    }
  }
  return response;
}

function save(
  request: Request,
  response: Response,
  rule: OfflineRule,
  startedAfter: number,
): Promise<void> {
  return afterPendingWrites(async () => {
    const cache = await openCleanCache();
    if (startedAfter !== cleanups || !response.ok) return;
    if (rule.kind === "task") await recordOpenedTask(cache, rule.ref);
    await cache.put(request, response);
  });
}

function saveSignedInUser(
  event: FetchEvent,
  response: Response,
  startedIn: number,
  startedAfter: number,
): void {
  const { request } = event;
  let anotherPerson = false;
  const saved = afterPendingWrites(async () => {
    if (startedIn !== session) return;
    const user: { id: string; kind: string } = await response.clone().json();
    const compared = await openCleanCache()
      .then(async (cache) => {
        const owner = await cache.match(request);
        const ownerId = owner === undefined ? user.id : (await owner.json()).id;
        return { cache, samePerson: ownerId === user.id };
      })
      .catch(() => null);
    if (startedIn !== session) return;
    anotherPerson = user.kind !== "human" || compared?.samePerson === false;
    const savable = user.kind === "human" && startedAfter === cleanups;
    let cache = compared?.cache;
    if (cache === undefined || anotherPerson) {
      cleanups += 1;
      if (anotherPerson) session += 1;
      cache = await forgetThePerson();
    }
    if (savable) await cache.put(request, response);
  });
  event.waitUntil(saved);
  event.waitUntil(
    endPushIf(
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
    forgetThePersonsAnswers: async () =>
      forgetWhere(
        await caches.open(apiCacheName),
        (rule) => rule?.kind !== "public",
      ),
    forgetEveryAnswer: () => caches.delete(apiCacheName),
    openTheLiveCache: () => caches.open(apiCacheName),
  });
  cleanupPending = false;
  return cache;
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
