import type { Instance, Project, PushPayload } from "@resolay/schema";
import {
  answerNetworkFirst,
  apiCacheName,
  changesSession,
  forgetSavedAnswers,
  isServerError,
  type OfflineRule,
  offlineRuleFor,
  offlineTaskLimit,
  openTask,
  readJson,
  savedAnswerInTheSameSession,
  savedAnswerReasonOf,
  sessionRefused,
  type TeamHandover,
  takeControl,
  unauthenticated,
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
const openedLimits = {
  task: offlineTaskLimit,
  team: 5,
  outcome: offlineTaskLimit,
};
const ownerKey = "/api/v1/me";
const teamsPath = "/api/v1/projects";
const teamsUrl = `${teamsPath}?limit=200`;
const openedTeams = "/offline/opened-teams";
const latestAnswers = new Map<string, Response>();
const latestChecks = new Map<string, number>();
const latestOrders = new Map<string, number>();
const maxLatestOrders = 500;
const refsToForget = new Set<string>();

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
  if (new URL(request.url).pathname === ownerKey) {
    const body = await readJson(response);
    const valid =
      typeof body?.id === "string" && ["human", "agent"].includes(body.kind);
    if (!valid || order < (latestChecks.get(request.url) ?? 0)) return;
    latestChecks.set(request.url, order);
  }
  if (order < (latestOrders.get(request.url) ?? 0)) return;
  latestOrders.delete(request.url);
  latestOrders.set(request.url, order);
  if (latestOrders.size > maxLatestOrders) {
    const oldest = latestOrders.keys().next().value;
    if (oldest !== undefined) latestOrders.delete(oldest);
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
  let cache = cleanupPending
    ? await forgetThePerson()
    : await caches.open(apiCacheName);
  if (refsToForget.size) {
    cache = await forgetRefs(cache, refsToForget);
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
      await afterPendingWrites(async () => {
        const cache = await caches.open(apiCacheName);
        const owner = await readSaved(cache, ownerKey);
        if (owner) await saveOwner(cache, owner);
      });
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
  const { data } = event;
  if (data === takeControl) event.waitUntil(claimOnceActivated());
  else if (data === unauthenticated) endSession(event);
  else if (data.forget)
    event.waitUntil(afterPendingWrites(() => leaveTeam(data.forget)));
  else if (data.team) event.waitUntil(saveTeam(data, session));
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

async function claimOnceActivated(): Promise<void> {
  const worker = self.registration.active;
  if (worker?.state === "activating")
    await new Promise((resolve) =>
      worker.addEventListener("statechange", resolve, { once: true }),
    );
  if (worker?.state === "activated") await self.clients.claim();
}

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
  latestOrders.clear();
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
  const teams = new URL(request.url).pathname === teamsPath;
  let latestTeamCheck: number | undefined;
  const order = ++requestNumber;
  const { response, savable } = await answerNetworkFirst(
    () => fetchAndCheckSession(event),
    (reason) =>
      savedAnswerInTheSameSession({
        lookUp: () =>
          afterPendingWrites(async () => {
            if (teams) latestTeamCheck = latestChecks.get(request.url);
            const cache = await openSavedAnswers();
            const owner = (await readSaved(cache, ownerKey))?.id;
            const expected = request.headers.get("resolay-expected-user");
            const isTheirs =
              request.credentials !== "omit" &&
              (expected ?? (rule.kind === "owner" && owner)) === owner;
            if (personUnknown || (rule.kind !== "public" && !isTheirs)) return;
            if (rule.kind === "team" && reason === "server") return;
            return cache.match(request);
          }),
        sessionChanged: () => startedIn !== session,
        reason,
      }),
  );
  if (teams) {
    const body = await readJson(response);
    const latest = latestChecks.get(request.url);
    if (
      (savedAnswerReasonOf(response) !== null &&
        (startedIn !== session || latest !== latestTeamCheck)) ||
      (startedIn === session && order < (latest ?? 0))
    )
      return networkFirst(event, rule);
    if (savable && response.ok && startedIn === session) {
      if (
        !Array.isArray(body?.data) ||
        !body.data.every((t: { id: string }) => typeof t?.id === "string")
      )
        return response;
      latestChecks.set(request.url, order);
    }
  } else {
    const body = await response
      .clone()
      .arrayBuffer()
      .catch(() => null);
    if (rule.kind !== "public" && deletionsAtStart !== deletions)
      return networkFirst(event, rule);
    if (body === null && response.ok) return response;
  }
  if (savable && startedIn === session) {
    const refused = [403, 404].includes(response.status);
    if (rule.kind === "team") {
      if (refused)
        event.waitUntil(afterPendingWrites(() => forgetTeam(`${rule.ref}-`)));
    } else if ((rule.kind === "task" || rule.kind === "outcome") && refused) {
      latestChecks.set(rule.ref, requestNumber);
      event.waitUntil(
        afterPendingWrites(async () => {
          const cache = await openSavedAnswers(rule.ref);
          if (rule.kind === "outcome")
            await forgetWhere(
              cache,
              (_, url) => new URL(url).pathname === "/api/v1/outcomes",
            );
        }),
      );
    } else if (response.ok && rule.kind !== "owner") {
      const answer = response.clone();
      event.waitUntil(
        asLatestAnswer(request, answer, order, () =>
          save(request, answer, rule, startedIn, deletionsAtStart, order),
        ),
      );
    } else if (response.ok) {
      saveSignedInUser(event, response.clone(), startedIn, order);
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
  order: number,
): Promise<void> {
  await afterPendingWrites(async () => {
    let cache = await openSavedAnswers();
    if (startedIn !== session || personUnknown) return;
    const owner = (await readSaved(cache, ownerKey))?.id;
    const expected = request.headers.get("resolay-expected-user");
    if (rule.kind !== "public" && expected !== owner) return;
    const teams = new URL(request.url).pathname === teamsPath;
    if (!teams && deletionsAtStart !== deletions) return;
    if (latestAnswers.get(request.url) !== response) return;
    const opened = rule.kind === "task" || rule.kind === "outcome";
    if (opened && order <= (latestChecks.get(rule.ref) ?? 0)) return;
    const lost = teams ? await lostTeams(cache, request, response) : [];
    for (const { key } of lost ?? []) await forgetTeam(`${key}-`);
    if (lost === null) {
      deletions += 1;
      latestChecks.set(teamsPath, Date.now());
      cache = await forgetWhere(
        cache,
        (saved) => saved?.kind !== "owner" && saved?.kind !== "public",
      ).then(
        () => cache,
        () => forgetThePerson(cache),
      );
    }
    if (opened) await recordOpened(cache, rule);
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
    if (anotherPerson) session += 1;
    const liveCache =
      anotherPerson || owner === undefined
        ? await forgetThePerson(cache)
        : cache;
    const newest = anotherPerson || latestAnswers.get(request.url) === response;
    if (user.kind === "human" && newest) await saveOwner(liveCache, user);
  };
  const saved = afterPendingWrites(() =>
    asLatestAnswer(request, response, order, async () =>
      compare(await response.clone().json()),
    ),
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

function saveOwner(cache: Cache, user: { id: string; kind: string }) {
  return cache.put(
    ownerKey,
    Response.json({
      ...user,
      ...("projects" in user ? { projects: [] } : {}),
      ...("teams" in user ? { teams: [] } : {}),
    }),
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

async function saveTeam(
  { team, person, began, shown, needed }: TeamHandover,
  startedIn: number,
): Promise<void> {
  await afterPendingWrites(async () => {
    const cache = await openSavedAnswers();
    const owner = (await readSaved(cache, ownerKey))?.id;
    if (startedIn !== session || personUnknown || owner !== person) return;
    const checks = [teamsPath, `${team}-`].map((key) => latestChecks.get(key));
    if (checks.some((checked = 0) => began <= checked)) return;
    const teams: TeamPage | undefined = await readSaved(cache, teamsUrl);
    const listed = teams?.nextCursor || teams?.data.some((t) => t.key === team);
    if (teams && !listed) return;
    for (const [url, data] of shown) {
      if (data === null) await cache.delete(url);
      else await put(cache, url, data);
    }
    for (const [url, data] of needed)
      if (data && !(await cache.match(url))) await put(cache, url, data);
    await recordOpened(cache, { kind: "team", ref: team });
  });
}

async function put(cache: Cache, url: string, data: unknown): Promise<void> {
  const answer = Response.json({ data, nextCursor: null });
  await cache.put(url, await withoutPullRequestDetails(answer));
}

async function readSaved(cache: Cache, key: string) {
  return (await cache.match(key))?.json();
}

function forgetTeam(ref: string): Promise<Cache> {
  deletions += 1;
  latestChecks.set(ref, Date.now());
  return openSavedAnswers(ref);
}

async function leaveTeam(ref: string): Promise<void> {
  const cache = await forgetTeam(ref);
  if (!ref.endsWith("-")) return;
  const forgotten = forgetWhere(
    cache,
    (rule) => rule?.kind === "acrossTeams" || rule?.kind === "outcome",
  );
  await forgotten.catch(() => forgetThePerson());
  const teams: TeamPage | undefined = await readSaved(cache, teamsUrl);
  const data = teams?.data.filter(({ key }) => `${key}-` !== ref);
  if (data) await cache.put(teamsUrl, Response.json({ ...teams, data }));
}

async function lostTeams(
  cache: Cache,
  request: Request,
  response: Response,
): Promise<Project[] | null> {
  const saved = await cache.match(request);
  if (saved === undefined) return [];
  const [before, now] = await Promise.all([
    teamPageOf(saved),
    teamPageOf(response.clone()),
  ]);
  if (before.nextCursor && !now.nextCursor) return null;
  const teams = new Map(now.data.map((team) => [team.id, team]));
  if (before.data.some(({ id }) => !teams.has(id))) return null;
  return before.data.filter(({ id, key, myRole }) => {
    const team = teams.get(id);
    return team?.key !== key || (myRole && !team.myRole);
  });
}

type TeamPage = { data: Project[]; nextCursor: string | null };

function teamPageOf(answer: Response): Promise<TeamPage> {
  return answer.json();
}

async function forgetWhere(
  cache: Cache,
  forgets: (rule: OfflineRule | null, url: string) => boolean,
): Promise<void> {
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((key) => forgets(offlineRuleFor(key), key.url))
      .map((key) => cache.delete(key)),
  );
}

function forgetRefs(cache: Cache, refs: Set<string>): Promise<Cache> {
  const forgets = (rule: OfflineRule | null, url: string) =>
    (rule !== null && "ref" in rule && refs.has(rule.ref)) ||
    refs.has(`${/[/=]([A-Z][A-Z0-9]+)\b/.exec(url)?.[1]}-`);
  const forgotten = forgetWhere(cache, forgets).then(async () => {
    const keep = (key: string) => !refs.has(key) && !refs.has(`${key}-`);
    for (const list of [openedTeams, "/offline/opened-outcomes"]) {
      const opened: string[] = (await readSaved(cache, list)) ?? [];
      const others = opened.filter(keep);
      if (others.length < opened.length)
        await cache.put(list, Response.json(others));
    }
    return cache;
  });
  return forgotten.catch(() => forgetThePerson());
}

async function recordOpened(
  cache: Cache,
  { kind, ref }: { kind: keyof typeof openedLimits; ref: string },
): Promise<void> {
  const key = `/offline/opened-${kind}s`;
  const before = (await readSaved(cache, key)) ?? [];
  const { order, evicted } = openTask(before, ref, openedLimits[kind]);
  await cache.put(key, Response.json(order)).catch(async (error) => {
    if (kind === "team" && !before.includes(ref))
      await forgetRefs(cache, new Set([ref]));
    throw error;
  });
  if (evicted.length > 0) await forgetRefs(cache, new Set(evicted));
}
