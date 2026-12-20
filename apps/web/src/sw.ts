import type { Instance, PushPayload } from "@resolay/schema";
import {
  apiCacheName,
  changesSession,
  type OfflineRule,
  offlineRuleFor,
  openTask,
} from "./offline.ts";
import {
  pushChannelOf,
  registerSubscription,
  subscribeAndRegister,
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
let pendingWrites: Promise<unknown> = Promise.resolve();

function writeInOrder(write: (cache: Cache) => Promise<void>): Promise<void> {
  const written = pendingWrites.then(async () =>
    write(await caches.open(apiCacheName)),
  );
  pendingWrites = written.catch(() => {});
  return written;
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
      event.respondWith(fetch(request).catch(() => fromPrecache(appShell)));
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
  const response = await fetch(event.request);
  session += 1;
  event.waitUntil(writeInOrder((cache) => forgetThePerson(event, cache)));
  return response;
}

async function fromPrecache(request: Request | string): Promise<Response> {
  return (
    (await caches.match(request, { cacheName: precache.name })) ??
    fetch(request)
  );
}

async function networkFirst(
  event: FetchEvent,
  rule: OfflineRule,
): Promise<Response> {
  const { request } = event;
  const startedIn = session;
  let response: Response;
  try {
    response = await fetch(request);
  } catch (error) {
    const saved = await caches.match(request, { cacheName: apiCacheName });
    if (saved === undefined) throw error;
    return saved;
  }
  event.waitUntil(save(event, response.clone(), rule, startedIn));
  return response;
}

function save(
  event: FetchEvent,
  response: Response,
  rule: OfflineRule,
  startedIn: number,
): Promise<void> {
  const { request } = event;
  return writeInOrder(async (cache) => {
    if (startedIn !== session) return;
    if (rule.kind === "owner") {
      await saveSignedInUser(event, cache, response);
      return;
    }
    if (!response.ok) return;
    if (rule.kind === "task") await recordOpenedTask(cache, rule.ref);
    await cache.put(request, response);
  });
}

async function saveSignedInUser(
  event: FetchEvent,
  cache: Cache,
  response: Response,
): Promise<void> {
  const { request } = event;
  if (response.status === 401) {
    session += 1;
    await forgetThePerson(event, cache);
    return;
  }
  if (!response.ok) return;
  const user: { id: string; kind: string } = await response.clone().json();
  const saved = await cache.match(request);
  const anotherPerson =
    user.kind !== "human" ||
    (saved !== undefined && (await saved.json()).id !== user.id);
  if (anotherPerson) {
    session += 1;
    await forgetThePerson(event, cache);
  }
  if (user.kind === "human") await cache.put(request, response);
}

function forgetThePerson(event: FetchEvent, cache: Cache): Promise<void> {
  event.waitUntil(unsubscribeFromPush());
  return forgetWhere(cache, (rule) => rule?.kind !== "public");
}

async function unsubscribeFromPush(): Promise<void> {
  const subscription = await self.registration.pushManager?.getSubscription();
  await subscription?.unsubscribe();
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
