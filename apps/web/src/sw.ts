import {
  apiCacheName,
  type OfflineRule,
  offlineRuleFor,
  openTask,
} from "./offline.ts";

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE__: { name: string; urls: string[] };

const precache = __PRECACHE__;
const precachedPaths = new Set(precache.urls);
const appShell = "/index.html";
const signedInUserKey = "/api/v1/me";
const openedTasksKey = "/offline/opened-tasks";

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
    (async () => {
      await (await caches.open(precache.name)).addAll(precache.urls);
      await self.skipWaiting();
    })(),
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
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => fromPrecache(appShell)));
    return;
  }
  if (precachedPaths.has(url.pathname)) {
    event.respondWith(fromPrecache(request));
    return;
  }
  const rule = offlineRuleFor(request);
  if (rule !== null) event.respondWith(networkFirst(event, rule));
});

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
  let response: Response;
  try {
    response = await fetch(request);
  } catch (error) {
    const saved = await caches.match(request, { cacheName: apiCacheName });
    if (saved === undefined) throw error;
    return saved;
  }
  event.waitUntil(save(request, response.clone(), rule));
  return response;
}

function save(
  request: Request,
  response: Response,
  rule: OfflineRule,
): Promise<void> {
  return writeInOrder(async (cache) => {
    if (rule.kind === "owner") {
      await saveSignedInUser(cache, request, response);
      return;
    }
    if (!response.ok) return;
    if (rule.kind === "task") await recordOpenedTask(cache, rule.ref);
    await cache.put(request, response);
  });
}

async function saveSignedInUser(
  cache: Cache,
  request: Request,
  response: Response,
): Promise<void> {
  if (response.status === 401) {
    await forgetThePerson(cache);
    return;
  }
  if (!response.ok) return;
  const user: { id: string; kind: string } = await response.clone().json();
  const saved = await cache.match(signedInUserKey);
  const savedUser: { id: string } | null =
    saved === undefined ? null : await saved.json();
  if (
    user.kind !== "human" ||
    (savedUser !== null && savedUser.id !== user.id)
  ) {
    await forgetThePerson(cache);
  }
  if (user.kind === "human") await cache.put(request, response);
}

async function forgetThePerson(cache: Cache): Promise<void> {
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((key) => offlineRuleFor(key)?.kind !== "public")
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
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((key) => {
        const keyRule = offlineRuleFor(key);
        return keyRule?.kind === "task" && gone.has(keyRule.ref);
      })
      .map((key) => cache.delete(key)),
  );
}
