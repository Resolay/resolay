import { type Instance, PushSubscriptionId } from "@resolay/schema";
import { QueryClient } from "@tanstack/react-query";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  test,
  vi,
} from "vitest";
import { type TeamHandover, takeControl } from "./offline.ts";

const origin = "https://resolay.example.test";
const firstKey = "AQEB";
const rotatedKey = "AgIC";
const thisDevice = {
  id: PushSubscriptionId.parse("00000000-0000-4000-8000-000000000001"),
  current: true,
};
const refused = new Error("The push service is unreachable");
const cacheUnavailable = new Error("The cache cannot be opened");
const cacheUndeletable = new Error("The cache cannot be deleted");
const offline = new TypeError("The network is unreachable");

type Subscription = {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer };
  toJSON: () => PushSubscriptionJSON;
  unsubscribe: () => Promise<boolean>;
};

function browserPush() {
  let made = 0;
  let current: Subscription | null = null;
  const unsubscribe = vi.fn(async (subscription: Subscription) => {
    if (current === subscription) current = null;
    return true;
  });
  const subscribe = async ({
    applicationServerKey,
  }: {
    applicationServerKey: Uint8Array;
  }): Promise<Subscription> => {
    made += 1;
    const endpoint = `https://push.example.test/${made}`;
    const subscription: Subscription = {
      endpoint,
      options: {
        applicationServerKey: Uint8Array.from(applicationServerKey).buffer,
      },
      toJSON: () => ({ endpoint, keys: { p256dh: "p256dh", auth: "auth" } }),
      unsubscribe: () => unsubscribe(subscription),
    };
    current = subscription;
    return subscription;
  };
  return {
    pushManager: { getSubscription: vi.fn(async () => current), subscribe },
    unsubscribe,
    endpoint: () => current?.endpoint ?? null,
  };
}

const waysIn = [
  { how: "a password", method: "POST", path: "/api/v1/auth/login" },
  { how: "a sign-in link", method: "POST", path: "/api/v1/auth/sign-in-link" },
  {
    how: "the deprecated operation of a sign-in link",
    method: "POST",
    path: "/api/v1/sign-in-links/token",
  },
  { how: "an invite", method: "POST", path: "/api/v1/auth/invite/accept" },
  {
    how: "OpenID Connect",
    method: "GET",
    path: "/api/v1/auth/sso/acme/callback",
  },
  { how: "SAML", method: "POST", path: "/api/v1/auth/saml/acme/acs" },
];

const held: (() => void)[] = [];

const expecting = (person: string) => ({
  headers: { "Resolay-Expected-User": person },
});

function holdNext<Args extends unknown[], T>(
  call: Mock<(...args: Args) => Promise<T>>,
  now = call.getMockImplementation(),
) {
  let release = () => {};
  let reach = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  held.push(release);
  call.mockImplementationOnce(async (...args) => {
    reach();
    await released;
    if (now === undefined) throw new Error("Nothing to hold");
    return now(...args);
  });
  return { reached, release };
}

function savedAnswers() {
  const answers = new Map<string, Response>();
  const keyOf = (request: Request | string) =>
    new URL(typeof request === "string" ? request : request.url, origin).href;
  return {
    match: vi.fn(async (request: Request | string) =>
      answers.get(keyOf(request))?.clone(),
    ),
    put: vi.fn(async (request: Request | string, response: Response) => {
      const body = await response.blob();
      answers.set(keyOf(request), new Response(body, response));
    }),
    keys: vi.fn(async () => [...answers.keys()].map((url) => new Request(url))),
    delete: async (request: Request | string) => answers.delete(keyOf(request)),
    clear: () => answers.clear(),
    savedOfThePerson: () =>
      [...answers.keys()]
        .map((url) => new URL(url).pathname)
        .filter((path) => path !== "/api/v1/instance"),
  };
}

const lockManagers = {
  working: () => ({ locks: navigator.locks }),
  missing: () => ({}),
  throwing: () => ({
    locks: {
      request: () => {
        throw new Error("Locks are unavailable");
      },
    },
  }),
  rejecting: () => ({
    locks: { request: () => Promise.reject(new Error("Locks are refused")) },
  }),
};

async function pushOrderHas(waiting: number) {
  await vi.waitFor(async () => {
    const { pending = [] } = await navigator.locks.query();
    expect(pending).toHaveLength(waiting);
  });
}

function cacheStorage() {
  const cache = savedAnswers();
  const caches = {
    open: vi.fn(async () => cache),
    delete: vi.fn(async () => cache.clear()),
  };
  return { cache, caches };
}

function bodyThatEndsLater(text: string) {
  let end = () => {};
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      end = () => {
        end = () => {};
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      };
    },
  });
  held.push(() => end());
  return { body, end: () => end() };
}

async function browser(
  locks: keyof typeof lockManagers = "working",
  { cache, caches } = cacheStorage(),
) {
  const push = browserPush();
  const worker = Object.assign(new EventTarget(), { state: "activating" });
  const claim = vi.fn(async () => {});
  const registration = { pushManager: push.pushManager, active: worker };
  const getRegistration = vi.fn(async () => registration);
  const server: {
    signedIn: string | null;
    vapidPublicKey: string;
    registered: Map<string | null, string>;
    otherDevices: number;
    subscriptions: "listed" | "unreachable" | "failing";
    shownOffline: string | null;
  } = {
    signedIn: "ada",
    vapidPublicKey: firstKey,
    registered: new Map(),
    otherDevices: 0,
    subscriptions: "listed",
    shownOffline: null,
  };
  const answer = vi.fn(async (request: Request): Promise<Response> => {
    const { pathname, search, searchParams } = new URL(request.url);
    if (pathname + search === server.shownOffline) {
      server.shownOffline = null;
      throw offline;
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (
      waysIn.some((way) => way.path === pathname) &&
      (request.method === "POST" || searchParams.has("person"))
    ) {
      const { person, refusedAs } = searchParams.has("person")
        ? { person: searchParams.get("person") }
        : await request.json();
      if (refusedAs !== undefined) {
        return problem(refusedAs);
      }
      server.signedIn = person;
      return Response.json({});
    }
    if (
      pathname === "/api/v1/me/push-subscriptions" &&
      request.method === "GET"
    ) {
      if (server.subscriptions === "unreachable") throw offline;
      if (server.subscriptions === "failing" || server.signedIn === null) {
        return new Response(null, {
          status: server.signedIn === null ? 401 : 503,
        });
      }
      const others = Array(server.otherDevices).fill({ current: false });
      const own = server.registered.has(server.signedIn)
        ? [{ current: true }]
        : [];
      return Response.json(
        searchParams.has("cursor") || others.length === 0
          ? { data: own, nextCursor: null }
          : { data: others, nextCursor: "next" },
      );
    }
    if (
      pathname.startsWith("/api/v1/sign-in-links/") ||
      pathname === "/api/v1/sign-in-link-preview"
    ) {
      return Response.json({});
    }
    if (pathname === "/api/v1/auth/logout") {
      server.signedIn = null;
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/v1/me") {
      if (server.signedIn === null) return problem("unauthenticated");
      return Response.json({ id: server.signedIn, kind: "human" });
    }
    if (pathname === "/api/v1/projects") return Response.json({ data: [] });
    if (pathname === "/api/v1/instance") {
      const instance: Instance = {
        setupComplete: true,
        workspaceName: "Acme",
        ssoProviders: [],
        passwordSignIn: true,
        emailConfigured: false,
        vapidPublicKey: server.vapidPublicKey,
      };
      return Response.json(instance);
    }
    const { endpoint } = await request.json();
    server.registered.set(server.signedIn, endpoint);
    return Response.json({}, { status: 201 });
  });
  const listeners = new Map<string, (event: unknown) => void>();
  const work: Promise<unknown>[] = [];
  const waitUntil = (kept: Promise<unknown>) => {
    kept.catch(() => {});
    work.push(kept);
  };
  const postMessage = vi.fn((data: unknown) =>
    listeners.get("message")?.({ data, waitUntil }),
  );
  const direct: string[] = [];
  const handled = new WeakSet<Request>();
  const send = async (
    input: Request | string,
    init?: RequestInit,
  ): Promise<Response> => {
    if (input instanceof Request && handled.has(input)) return answer(input);
    const request = new Request(
      typeof input === "string" ? new URL(input, origin) : input,
      init,
    );
    handled.add(request);
    let response: Promise<Response> | undefined;
    listeners.get("fetch")?.({
      request,
      respondWith: (answered: Promise<Response>) => {
        response = answered;
      },
      waitUntil,
    });
    if (!response) direct.push(new URL(request.url).pathname);
    return response ?? answer(request);
  };

  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    location: { origin },
    registration,
    clients: { claim },
  });
  vi.stubGlobal("__PRECACHE__", { name: "precache", urls: [] });
  vi.stubGlobal("caches", caches);
  vi.stubGlobal("navigator", {
    onLine: true,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    ...lockManagers[locks](),
    serviceWorker: {
      controller: { postMessage },
      ready: Promise.resolve(registration),
      getRegistration,
    },
  });
  const script = "./sw.ts";
  await import(script);
  vi.stubGlobal("location", { href: `${origin}/`, origin });
  vi.stubGlobal("window", { PushManager: {}, Notification: {} });
  vi.stubGlobal("fetch", send);
  vi.stubEnv("PROD", true);
  const { pushManagerOn, removeDevice, renewPushAtStart, turnOnPush } =
    await import("./browser-push.ts");
  const shownOffline = async (path: string, init?: RequestInit) => {
    server.shownOffline = path;
    const headers = { "Resolay-Expected-User": server.signedIn ?? "ada" };
    const asPerson = path === "/api/v1/me" ? {} : { headers };
    try {
      return await (await send(path, init ?? asPerson)).json();
    } catch (error) {
      expect(error).toBe(offline);
      return null;
    }
  };

  return {
    push,
    worker,
    claim,
    cache,
    caches,
    server,
    answer,
    direct,
    postMessage,
    getRegistration,
    pushManagerOn,
    signIn: (person: string) =>
      send("/api/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ person }),
      }),
    signInBy: ({ method, path }: (typeof waysIn)[number], person: string) =>
      method === "GET"
        ? send(`${path}?person=${person}`)
        : send(path, { method, body: JSON.stringify({ person }) }),
    signInRefusedAs: (refusedAs: string) =>
      send("/api/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ person: "ada", refusedAs }),
      }),
    signOut: () => send("/api/v1/auth/logout", { method: "POST" }),
    previewTheSignInLink: (method: string, path: string) =>
      send(path, { method }),
    openTheApp: () => send("/api/v1/me"),
    open: (
      input: Request | string,
      init: RequestInit = expecting(server.signedIn ?? "ada"),
    ) => send(input, init),
    shownOffline,
    openProjects: () =>
      send("/api/v1/projects?limit=200", expecting(server.signedIn ?? "ada")),
    personShownOffline: async (): Promise<string | null> =>
      (await shownOffline("/api/v1/me"))?.id ?? null,
    personNamedOffline: async () => (await shownOffline("/api/v1/me"))?.name,
    projectsShownOffline: () => shownOffline("/api/v1/projects?limit=200"),
    turnOnPush: () => turnOnPush(new QueryClient(), Promise.resolve("granted")),
    renewPushAtStart: () => renewPushAtStart(new QueryClient()),
    removeThisDevice: () => removeDevice(thisDevice),
    theBrowserReplacesTheSubscription: () =>
      listeners.get("pushsubscriptionchange")?.({ waitUntil }),
    failures: async () => {
      const failed: unknown[] = [];
      for (const kept of work) {
        await kept.catch((error: unknown) => failed.push(error));
      }
      return failed;
    },
  };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  for (const release of held.splice(0)) release();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Device = Awaited<ReturnType<typeof browser>>;

function restartTheWorker({ cache, caches }: Device): Promise<Device> {
  vi.resetModules();
  return browser("working", { cache, caches });
}

async function adaSignedIn(
  locks: keyof typeof lockManagers = "working",
): Promise<Device> {
  const device = await browser(locks);
  await device.signIn("ada");
  await device.openTheApp();
  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
  return device;
}

async function adaWithPush(): Promise<Device> {
  const device = await adaSignedIn();
  await device.turnOnPush();
  expect(device.push.endpoint()).toBe("https://push.example.test/1");
  return device;
}

async function expectPushToReach(device: Device, person: string) {
  expect(await device.failures()).toEqual([]);
  expect(device.push.endpoint()).not.toBeNull();
  expect(device.server.registered.get(person)).toBe(device.push.endpoint());
}

describe("push when one person's session replaces another's", () => {
  test.each(waysIn)(
    "the outgoing person's subscription ends before the next person, who signs in with $how, can turn push on",
    async (way) => {
      const device = await adaWithPush();
      const lookup = holdNext(device.push.pushManager.getSubscription);

      await device.signInBy(way, "grace");
      await lookup.reached;
      const turnedOn = device.turnOnPush();
      await pushOrderHas(1);
      lookup.release();
      await turnedOn;

      expect(device.push.endpoint()).toBe("https://push.example.test/2");
      await expectPushToReach(device, "grace");
    },
  );

  test.each([
    ["POST", "/api/v1/sign-in-link-preview"],
    ["GET", "/api/v1/sign-in-links/token"],
  ])(
    "the preview of a sign-in link by %s %s keeps the person's push and saved answers",
    async (method, path) => {
      const device = await adaWithPush();
      const saved = device.cache.savedOfThePerson();

      await device.previewTheSignInLink(method, path);

      await expectPushToReach(device, "ada");
      expect(device.cache.savedOfThePerson()).toEqual(saved);
    },
  );

  test("a cleanup lookup that answers late keeps the subscription of the next person, when the outgoing person had push off", async () => {
    const device = await adaSignedIn();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    const turnedOn = device.turnOnPush();
    await pushOrderHas(1);
    lookup.release();
    await turnedOn;

    await expectPushToReach(device, "grace");
  });

  test("a cleanup lookup that answers late keeps the subscription that the worker registers after the browser replaced it", async () => {
    const device = await adaWithPush();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    device.theBrowserReplacesTheSubscription();
    await pushOrderHas(1);
    lookup.release();

    await expectPushToReach(device, "grace");
  });

  test("the renewal at app start does not register the outgoing person's subscription for the next person", async () => {
    const device = await adaWithPush();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    device.server.vapidPublicKey = rotatedKey;
    const renewed = device.renewPushAtStart();
    await pushOrderHas(1);
    lookup.release();
    await renewed;

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
    expect(device.server.registered.has("grace")).toBe(false);
  });

  test.each([
    {
      step: "the server's answer",
      hold: (device: Device) => holdNext(device.answer),
    },
    {
      step: "the worker registration",
      hold: (device: Device) => holdNext(device.getRegistration),
    },
    {
      step: "the subscription lookup",
      hold: (device: Device) =>
        holdNext(device.push.pushManager.getSubscription),
    },
  ])(
    "removing this device while $step is late keeps the subscription of the next person",
    async ({ hold }) => {
      const device = await adaWithPush();
      const step = hold(device);

      const removed = device.removeThisDevice();
      await step.reached;
      await device.signIn("grace");
      const turnedOn = device.turnOnPush();
      await pushOrderHas(2);
      step.release();
      await removed;
      await turnedOn;

      await expectPushToReach(device, "grace");
    },
  );

  test("a saved answer still being written when the session changes does not move the cleanup behind the next person's registration", async () => {
    const device = await adaWithPush();
    const write = holdNext(device.cache.put);

    await device.openTheApp();
    await write.reached;
    await device.signIn("grace");
    const turnedOn = device.turnOnPush();
    await pushOrderHas(2);
    write.release();
    await turnedOn;

    await expectPushToReach(device, "grace");
  });

  test("a next person who inherits the browser's subscription after a refused lookup keeps it", async () => {
    const device = await adaWithPush();
    device.push.pushManager.getSubscription.mockRejectedValueOnce(refused);

    await device.signIn("grace");
    await device.turnOnPush();

    expect(device.push.endpoint()).toBe("https://push.example.test/1");
    await expectPushToReach(device, "grace");
  });
});

describe("push after an answer that may have changed the session", () => {
  test.each(waysIn)(
    "the person keeps push after signing in again with $how",
    async (way) => {
      const device = await adaWithPush();

      await device.signInBy(way, "ada");

      await expectPushToReach(device, "ada");
      expect(device.push.unsubscribe).not.toHaveBeenCalled();
    },
  );

  test.each(waysIn)(
    "the outgoing person's push ends when the next person signs in with $how",
    async (way) => {
      const device = await adaWithPush();

      await device.signInBy(way, "grace");

      expect(await device.failures()).toEqual([]);
      expect(device.push.endpoint()).toBeNull();
    },
  );

  test.each(["invalid-credentials", "totp-required"])(
    "the person keeps push after a sign-in that is refused as %s",
    async (refusedAs) => {
      const device = await adaWithPush();

      expect((await device.signInRefusedAs(refusedAs)).status).toBe(401);

      await expectPushToReach(device, "ada");
      expect(device.push.unsubscribe).not.toHaveBeenCalled();
    },
  );

  test("the person's push ends when they sign out", async () => {
    const device = await adaWithPush();

    await device.signOut();

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
  });

  test.each(["unreachable", "failing"] as const)(
    "the person's push ends after signing in again when the server is %s for the question about the subscription",
    async (subscriptions) => {
      const device = await adaWithPush();
      device.server.subscriptions = subscriptions;

      await device.signIn("ada");

      expect(await device.failures()).toEqual([]);
      expect(device.push.endpoint()).toBeNull();
    },
  );

  test("the person keeps push when their other devices fill the first page of subscriptions", async () => {
    const device = await adaWithPush();
    device.server.otherDevices = 2;

    await device.signIn("ada");

    await expectPushToReach(device, "ada");
    expect(device.push.unsubscribe).not.toHaveBeenCalled();
  });

  test("the outgoing person's push ends when the next person has push only on other devices", async () => {
    const device = await adaWithPush();
    device.server.otherDevices = 2;

    await device.signIn("grace");

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
  });

  test("the person keeps the subscription that is registered while they sign in again", async () => {
    const device = await adaSignedIn();
    const lookup = holdNext(device.push.pushManager.getSubscription);
    const turnedOn = device.turnOnPush();
    await lookup.reached;

    await device.signIn("ada");
    await pushOrderHas(1);
    lookup.release();
    await turnedOn;

    await expectPushToReach(device, "ada");
  });
});

describe("push when the session changed out of the worker's sight", () => {
  test("the outgoing person's subscription ends before the next person's registration", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";
    const comparison = holdNext(device.cache.match);

    await device.openTheApp();
    await comparison.reached;
    const turnedOn = device.turnOnPush();
    await pushOrderHas(1);
    comparison.release();
    await turnedOn;

    expect(device.push.endpoint()).toBe("https://push.example.test/2");
    await expectPushToReach(device, "grace");
  });

  test("a second answer that overlaps the first keeps the next person's subscription", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";
    const comparison = holdNext(device.cache.match);

    await device.openTheApp();
    await comparison.reached;
    const turnedOn = device.turnOnPush();
    await pushOrderHas(1);
    await device.openTheApp();
    await pushOrderHas(2);
    comparison.release();
    await turnedOn;

    await expectPushToReach(device, "grace");
  });

  test("the outgoing person's subscription ends when the next person's answer cannot be saved", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";
    device.cache.put.mockRejectedValueOnce(cacheUnavailable);

    await device.openTheApp();

    expect(await device.failures()).toEqual([cacheUnavailable]);
    expect(device.push.endpoint()).toBeNull();
  });

  test("an answer from before the session changed keeps the next person's subscription", async () => {
    const device = await adaSignedIn();
    const lateAnswer = holdNext(device.answer);

    const opened = device.openTheApp();
    await lateAnswer.reached;
    await device.signIn("grace");
    await device.turnOnPush();
    lateAnswer.release();
    await opened;

    await expectPushToReach(device, "grace");
  });

  test("the same person opening the app again keeps push on", async () => {
    const device = await adaWithPush();

    await device.openTheApp();

    await expectPushToReach(device, "ada");
  });

  test("a single sign-on redirect clears the previous person's offline pages and push", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";
    const redirect = Object.defineProperty(Response.error(), "type", {
      value: "opaqueredirect",
    });
    device.answer.mockResolvedValueOnce(redirect);

    expect(await device.open("/api/v1/auth/sso/acme/callback")).toBe(redirect);

    expect(await device.failures()).toEqual([]);
    expect(await device.personShownOffline()).toBeNull();
    expect(device.push.endpoint()).toBeNull();
  });

  test("a 401 from the person request ends the session even when its body breaks off", async () => {
    const device = await adaWithPush();
    device.server.signedIn = null;
    const broken = new ReadableStream({
      start(controller) {
        controller.error(offline);
      },
    });
    device.answer.mockResolvedValueOnce(new Response(broken, { status: 401 }));

    expect((await device.openTheApp()).status).toBe(401);

    expect(await device.failures()).toEqual([]);
    expect(await device.personShownOffline()).toBeNull();
    expect(device.push.endpoint()).toBeNull();
  });

  test("a 401 ends the subscription and deletes the saved answers", async () => {
    const device = await adaWithPush();
    device.server.signedIn = null;

    expect((await device.openTheApp()).status).toBe(401);

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
    expect(device.cache.savedOfThePerson()).toEqual([]);
  });

  test("a 401 ends the subscription when the cache cannot be opened", async () => {
    const device = await adaWithPush();
    device.server.signedIn = null;
    device.caches.open.mockRejectedValueOnce(cacheUnavailable);

    expect((await device.openTheApp()).status).toBe(401);

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
  });
});

describe("saved answers when the push cleanup stalls or fails", () => {
  test.each([
    {
      step: "lookup",
      hold: (device: Device) =>
        holdNext(device.push.pushManager.getSubscription),
    },
    {
      step: "unsubscription",
      hold: (device: Device) => holdNext(device.push.unsubscribe),
    },
  ])(
    "the worker deletes and saves answers while the $step is not answered",
    async ({ hold }) => {
      const device = await adaWithPush();
      const step = hold(device);

      await device.signIn("grace");
      await step.reached;
      await vi.waitFor(() =>
        expect(device.cache.savedOfThePerson()).toEqual([]),
      );
      await device.openTheApp();
      await vi.waitFor(() =>
        expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]),
      );
      step.release();

      expect(await device.failures()).toEqual([]);
      expect(device.push.endpoint()).toBeNull();
    },
  );

  test("the worker deletes the whole cache when it cannot list the answers, while the unsubscription is not answered", async () => {
    const device = await adaWithPush();
    const step = holdNext(device.push.unsubscribe);
    device.cache.keys.mockRejectedValueOnce(cacheUnavailable);

    await device.signIn("grace");
    await step.reached;
    await vi.waitFor(() => expect(device.cache.savedOfThePerson()).toEqual([]));
    step.release();

    expect(await device.failures()).toEqual([]);
  });

  test.each([
    {
      step: "lookup",
      refuse: ({ push }: Device) =>
        push.pushManager.getSubscription.mockRejectedValueOnce(refused),
    },
    {
      step: "unsubscription",
      refuse: ({ push }: Device) =>
        push.unsubscribe.mockRejectedValueOnce(refused),
    },
  ])(
    "a refused $step neither fails the event nor keeps the saved answers",
    async ({ refuse }) => {
      const device = await adaWithPush();
      refuse(device);

      await device.signIn("grace");

      expect(await device.failures()).toEqual([]);
      expect(device.cache.savedOfThePerson()).toEqual([]);
    },
  );

  test("a refused lookup does not fail the renewal at app start or the browser's subscription change", async () => {
    const device = await adaWithPush();

    device.push.pushManager.getSubscription.mockRejectedValueOnce(refused);
    await device.renewPushAtStart();
    device.push.pushManager.getSubscription.mockRejectedValueOnce(refused);
    device.theBrowserReplacesTheSubscription();

    await expectPushToReach(device, "ada");
  });
});

const sessionEnds = [
  {
    how: "a 401 ends the session",
    endSession: async (device: Device) => {
      device.server.signedIn = null;
      expect((await device.openTheApp()).status).toBe(401);
    },
  },
  {
    how: "the next person signs in",
    endSession: async (device: Device) => {
      expect((await device.signIn("grace")).status).toBe(200);
    },
  },
  {
    how: "the person signs out",
    endSession: async (device: Device) => {
      expect((await device.signOut()).status).toBe(204);
    },
  },
];

describe.each(sessionEnds)("saved answers when $how", ({ endSession }) => {
  test("the outgoing person is not shown offline after their answer was still being written", async () => {
    const device = await adaSignedIn();
    const write = holdNext(device.cache.put);
    await device.openTheApp();
    await write.reached;

    await endSession(device);
    write.release();

    expect(await device.personShownOffline()).toBeNull();
    expect(await device.failures()).toEqual([]);
  });

  test("the outgoing person is not shown offline after the cache could not be opened once", async () => {
    const device = await adaSignedIn();
    expect(await device.personShownOffline()).toBe("ada");
    device.caches.open.mockRejectedValueOnce(cacheUnavailable);

    await endSession(device);
    const failures = await device.failures();

    expect(await device.personShownOffline()).toBeNull();
    expect(failures).toEqual([]);
  });

  test("the outgoing person is not shown offline after the cache could be neither opened nor deleted, and the next person's answers are saved again", async () => {
    const device = await adaSignedIn();
    device.caches.open.mockRejectedValue(cacheUnavailable);
    device.caches.delete.mockRejectedValue(cacheUndeletable);

    await endSession(device);

    expect(await device.personShownOffline()).toBeNull();

    device.caches.open.mockReset();
    device.caches.delete.mockReset();
    expect(await device.personShownOffline()).toBeNull();

    device.server.signedIn = "grace";
    await device.openTheApp();
    await device.failures();
    expect(await device.personShownOffline()).toBe("grace");
    expect(await device.personShownOffline()).toBe("grace");
    expect(await device.failures()).toEqual([cacheUndeletable]);
  });

  test("a restarted worker does not show the outgoing person's answers offline after a cleanup that failed, and deletes them", async () => {
    const device = await adaSignedIn();
    await device.openProjects();
    await device.failures();
    device.cache.keys.mockRejectedValueOnce(cacheUnavailable);
    device.caches.delete.mockRejectedValueOnce(cacheUndeletable);

    await endSession(device);
    expect(await device.failures()).toEqual([cacheUndeletable]);
    expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/projects"]);
    const restarted = await restartTheWorker(device);

    expect(await restarted.projectsShownOffline()).toBeNull();
    expect(device.cache.savedOfThePerson()).toEqual([]);
  });

  test("a restarted worker does not show the outgoing person's answers offline after a cleanup that failed, when their own answer could not be saved", async () => {
    const device = await browser();
    await device.signIn("ada");
    device.cache.put.mockRejectedValueOnce(cacheUnavailable);
    await device.openTheApp();
    expect(await device.failures()).toEqual([cacheUnavailable]);
    await device.cache.put("/api/v1/projects?limit=200", Response.json({}));
    expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/projects"]);
    device.caches.open.mockRejectedValue(cacheUnavailable);
    device.caches.delete.mockRejectedValue(cacheUndeletable);

    await endSession(device);
    await device.failures();
    device.caches.open.mockReset();
    device.caches.delete.mockReset();
    const restarted = await restartTheWorker(device);

    expect(await restarted.projectsShownOffline()).toBeNull();
    expect(device.cache.savedOfThePerson()).toEqual([]);
  });

  test("a worker that restarts while the cache still cannot be opened deletes the saved answers once it can", async () => {
    const device = await adaSignedIn();
    await device.openProjects();
    await device.failures();
    device.caches.open.mockRejectedValue(cacheUnavailable);
    device.caches.delete.mockRejectedValue(cacheUndeletable);

    await endSession(device);
    await device.failures();
    const restarted = await restartTheWorker(device);
    expect(await restarted.projectsShownOffline()).toBeNull();
    device.caches.open.mockReset();
    device.caches.delete.mockReset();

    expect(await restarted.projectsShownOffline()).toBeNull();
    expect(device.cache.savedOfThePerson()).toEqual([]);
  });
});

function problem(slug: string) {
  return Response.json(
    { type: `urn:resolay:problem:${slug}` },
    { status: 401 },
  );
}

test.each([
  ["POST", "/api/v1/me/totp/enrollment", "invalid-credentials"],
  ["PUT", "/api/v1/me/totp", "invalid-credentials"],
  ["GET", "/api/v1/auth/sso/provider/callback", "sso-failed"],
  ["POST", "/api/v1/auth/login", "invalid-credentials"],
  ["POST", "/api/v1/auth/login", "totp-required"],
])(
  "%s %s refused with %s keeps offline pages and push",
  async (method, path, slug) => {
    const device = await adaWithPush();
    device.server.subscriptions = "unreachable";
    device.answer.mockResolvedValueOnce(problem(slug));

    const { apiFetch } = await import("./api.ts");
    const { confirmThePerson } = await import("./session-tabs.ts");
    confirmThePerson("ada");
    const response = await apiFetch(path, { method });
    expect(response.status).toBe(401);

    expect(await device.failures()).toEqual([]);
    expect(await device.personShownOffline()).toBe("ada");
    expect(device.push.unsubscribe).not.toHaveBeenCalled();
  },
);

test.each([
  { credentials: "omit" },
  { headers: { Authorization: "Bearer example" } },
] satisfies RequestInit[])(
  "a 401 outside the browser session keeps its pages and push with %j",
  async (init) => {
    const device = await adaWithPush();
    device.server.subscriptions = "unreachable";
    device.answer.mockResolvedValueOnce(problem("unauthenticated"));

    const { apiFetch } = await import("./api.ts");
    const { confirmThePerson } = await import("./session-tabs.ts");
    confirmThePerson("ada");
    device.answer.mockClear();
    const response = await apiFetch("/api/v1/projects", {
      ...init,
      method: "POST",
    });
    expect(response.status).toBe(401);
    expect(device.postMessage).not.toHaveBeenCalled();
    expect(device.answer).toHaveBeenCalledTimes(1);

    expect(await device.failures()).toEqual([]);
    expect(await device.personShownOffline()).toBe("ada");
    expect(device.push.unsubscribe).not.toHaveBeenCalled();
  },
);

test("an expired sign-in link keeps offline pages and push", async () => {
  const device = await adaWithPush();
  device.server.subscriptions = "unreachable";
  device.answer.mockResolvedValueOnce(new Response(null, { status: 404 }));

  await device.open("/api/v1/auth/sign-in-link", { method: "POST" });

  expect(await device.failures()).toEqual([]);
  expect(await device.personShownOffline()).toBe("ada");
  expect(device.push.unsubscribe).not.toHaveBeenCalled();
});

test("the worker leaves live reads and writes to the page", async () => {
  const device = await adaSignedIn();
  for (const [path, method] of [
    ["/api/v1/activity", "GET"],
    ["/api/v1/tasks", "POST"],
  ] as const) {
    device.answer.mockResolvedValueOnce(Response.json({}));
    await device.open(path, { method });
    expect(device.direct).toContain(path);
  }
});

test("the page reports the end of the session once when two writes are refused and the person request is lost", async () => {
  const device = await adaWithPush();
  const { apiFetch } = await import("./api.ts");
  const { confirmThePerson } = await import("./session-tabs.ts");
  confirmThePerson("ada");
  device.server.signedIn = null;
  device.server.shownOffline = "/api/v1/me";
  device.answer
    .mockResolvedValueOnce(problem("unauthenticated"))
    .mockResolvedValueOnce(problem("unauthenticated"));

  const write = () => apiFetch("/api/v1/tasks", { method: "POST" });
  const responses = await Promise.all([write(), write()]);

  expect(responses.map(({ status }) => status)).toEqual([401, 401]);
  expect(device.postMessage).toHaveBeenCalledTimes(1);
  expect(await device.failures()).toEqual([]);
  expect(await device.personShownOffline()).toBeNull();
  expect(device.push.endpoint()).toBeNull();
});

test("an unauthenticated answer on a saved route ends offline access even when the next person request is lost", async () => {
  const device = await adaSignedIn();
  await device.openProjects();
  await device.failures();
  device.server.signedIn = null;
  device.answer.mockResolvedValueOnce(problem("unauthenticated"));

  expect((await device.openProjects()).status).toBe(401);

  expect(await device.personShownOffline()).toBeNull();
  expect(await device.projectsShownOffline()).toBeNull();
  expect(await device.failures()).toEqual([]);
});

test("the team list requested last determines which teams remain offline", async () => {
  const device = await adaSignedIn();
  const before = { data: [{ id: "garden" }] };
  device.answer.mockResolvedValueOnce(Response.json(before));
  await device.openProjects();
  device.answer.mockResolvedValueOnce(Response.json({}));
  await device.open("/api/v1/tasks/GAR-1");
  await device.failures();
  const late = holdNext(device.answer, async () => Response.json(before));
  const first = device.openProjects();
  await late.reached;
  const newer = bodyThatEndsLater(JSON.stringify({ data: [] }));
  device.answer.mockResolvedValueOnce(new Response(newer.body));
  const second = device.openProjects();
  newer.end();
  expect(await (await second).json()).toEqual({ data: [] });

  device.answer.mockResolvedValueOnce(Response.json({ data: [] }));
  late.release();
  expect(await (await first).json()).toEqual({ data: [] });

  expect(await device.failures()).toEqual([]);
  expect(await device.projectsShownOffline()).toEqual({ data: [] });
  expect(device.cache.savedOfThePerson()).not.toContain("/api/v1/tasks/GAR-1");
});

test.each(["/api/v1/me", "/api/v1/projects?limit=200"])(
  "an interrupted newer response at %s leaves the earlier complete answer in effect",
  async (path) => {
    const device = await adaSignedIn();
    device.answer.mockResolvedValueOnce(
      Response.json({ data: [{ id: "garden" }] }),
    );
    await device.openProjects();
    await device.failures();
    const owner = path.endsWith("/me");
    const complete = owner ? { id: "next", kind: "human" } : { data: [] };
    const late = holdNext(device.answer, async () => Response.json(complete));
    const earlier = device.open(path);
    await late.reached;
    const broken = new ReadableStream({
      start(controller) {
        controller.error(offline);
      },
    });
    device.answer.mockResolvedValueOnce(new Response(broken));
    await device.open(path);

    late.release();
    await earlier;
    await device.failures();

    expect(await device.shownOffline(path)).toEqual(complete);
  },
);

test.each([403, 404])(
  "a %i removes only that task, including answers still arriving",
  async (status) => {
    const device = await adaSignedIn();
    const task = "/api/v1/tasks/ONE-1";
    const other = "/api/v1/tasks/ONE-10";
    const paths = [task, `${task}/timeline?limit=20`, `${task}/subscribers`];
    for (const path of [...paths, other]) {
      device.answer.mockResolvedValueOnce(Response.json({ path }));
      await device.open(path);
    }
    await device.failures();
    const late = holdNext(device.answer, async () =>
      Response.json({ path: task }),
    );
    const earlier = device.open(task);
    await late.reached;
    device.answer.mockResolvedValueOnce(new Response(null, { status }));
    expect((await device.open(task)).status).toBe(status);
    late.release();
    await earlier;

    expect(await device.failures()).toEqual([]);
    for (const path of paths)
      expect(await device.shownOffline(path)).toBeNull();
    expect(await device.shownOffline(other)).toEqual({ path: other });
    expect(await device.personShownOffline()).toBe("ada");
  },
);

test("the worker retries removing a task when the cache opens again", async () => {
  const device = await adaSignedIn();
  const task = "/api/v1/tasks/ONE-1";
  device.answer.mockResolvedValueOnce(Response.json({}));
  await device.open(task);
  await device.failures();
  device.caches.open.mockRejectedValueOnce(cacheUnavailable);
  device.answer.mockResolvedValueOnce(new Response(null, { status: 404 }));

  await device.open(task);
  await device.failures();

  expect(await device.shownOffline(task)).toBeNull();
  expect(await device.personShownOffline()).toBe("ada");
});

test("a failed comparison after a cleanup retry keeps other answers out", async () => {
  const device = await adaSignedIn();
  device.caches.open.mockRejectedValue(cacheUnavailable);
  device.caches.delete.mockRejectedValue(cacheUndeletable);
  await device.signIn("grace");
  await device.failures();
  device.caches.open.mockReset();
  device.caches.delete.mockReset();
  device.cache.match.mockRejectedValueOnce(cacheUnavailable);

  await device.openTheApp();
  await device.failures();
  await device.openProjects();
  await device.failures();

  expect(device.cache.savedOfThePerson()).toEqual([]);
});

test("a late person answer cannot confirm the person after a newer comparison failed", async () => {
  const device = await adaSignedIn();
  const late = holdNext(device.answer, async () =>
    Response.json({ id: "ada", kind: "human" }),
  );
  const first = device.openTheApp();
  await late.reached;
  device.server.signedIn = "grace";
  device.cache.match.mockRejectedValueOnce(cacheUnavailable);
  await device.openTheApp();
  await device.failures();

  late.release();
  await first;
  await device.failures();

  expect(await device.personShownOffline()).toBeNull();
});

test("a person signing in during a comparison keeps their first answers", async () => {
  const device = await adaSignedIn();
  device.server.signedIn = "grace";
  const comparing = holdNext(device.cache.match);
  await device.openTheApp();
  await comparing.reached;

  await device.signIn("katherine");
  await device.openTheApp();
  await device.openProjects();
  comparing.release();

  expect(await device.failures()).toEqual([]);
  expect(await device.personShownOffline()).toBe("katherine");
  expect(await device.projectsShownOffline()).toEqual({ data: [] });
});

test("the next person is saved while the cache is still available", async () => {
  const device = await adaSignedIn();
  device.server.signedIn = "grace";
  device.caches.open
    .mockResolvedValueOnce(device.cache)
    .mockResolvedValueOnce(device.cache)
    .mockRejectedValueOnce(cacheUnavailable);

  await device.openTheApp();
  await device.failures();
  device.caches.open.mockReset();

  expect(await device.personShownOffline()).toBe("grace");
});

test("a restarted worker shows the person and their saved answers offline without file storage", async () => {
  const device = await adaSignedIn();
  await device.openProjects();
  await device.failures();

  const restarted = await restartTheWorker(device);

  expect(await restarted.personShownOffline()).toBe("ada");
  expect(await restarted.projectsShownOffline()).toEqual({ data: [] });
});

test.each([
  {
    answer: "the person's own answer",
    open: (device: Device) => device.openTheApp(),
    body: { id: "ada", kind: "human" },
  },
  {
    answer: "another answer",
    open: (device: Device) => device.openProjects(),
    body: { data: [] },
  },
])(
  "$answer whose body has not ended does not hold up a saved answer",
  async ({ open, body }) => {
    const device = await adaSignedIn();
    const unfinished = bodyThatEndsLater(JSON.stringify(body));
    device.answer.mockResolvedValueOnce(new Response(unfinished.body));

    const pending = open(device);

    expect(await device.personShownOffline()).toBe("ada");
    unfinished.end();
    await pending;
    expect(await device.failures()).toEqual([]);
  },
);

test("a page that asks for control while the worker activates gets it once that has ended", async () => {
  const { worker, claim, postMessage, failures } = await browser();

  postMessage(takeControl);
  expect(claim).not.toHaveBeenCalled();
  worker.state = "activated";
  worker.dispatchEvent(new Event("statechange"));
  expect(await failures()).toEqual([]);
  expect(claim).toHaveBeenCalledTimes(1);

  postMessage(takeControl);
  expect(claim).toHaveBeenCalledTimes(2);
});

test("a personal answer is saved only once the worker knows whose it is", async () => {
  const device = await browser();
  const openTask = (person: string) => {
    device.answer.mockResolvedValueOnce(Response.json({}));
    return device.open("/api/v1/tasks/ENG-1", expecting(person));
  };

  await openTask("ada");
  handOver(device, "GAR", "Weed the beds");
  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual([]);

  await device.openTheApp();
  await openTask("grace");
  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);

  await openTask("ada");
  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toContain("/api/v1/tasks/ENG-1");
});

test("an answer to a request that names nobody is not saved when a person becomes known meanwhile", async () => {
  const device = await browser();
  const late = bodyThatEndsLater("{}");
  device.answer.mockResolvedValueOnce(new Response(late.body));
  const pending = device.open("/api/v1/tasks/ENG-1", {});

  device.server.signedIn = "grace";
  await device.openTheApp();
  late.end();
  await pending;

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
});

test("an answer right after the person's own one is saved, however long that one takes to be read", async () => {
  const device = await browser();
  const reading = Promise.withResolvers<void>();
  const readLate = (answer: Response): Response => {
    const clone = answer.clone.bind(answer);
    const json = answer.json.bind(answer);
    answer.clone = () => readLate(clone());
    answer.json = () => reading.promise.then(json);
    return answer;
  };
  device.answer.mockResolvedValueOnce(
    readLate(Response.json({ id: "ada", kind: "human" })),
  );
  await device.openTheApp();
  device.answer.mockResolvedValueOnce(Response.json({}));
  await device.open("/api/v1/tasks/ENG-1");
  reading.resolve();

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toContain("/api/v1/tasks/ENG-1");
});

test("the first known person gets no answer that was there before, and keeps push", async () => {
  const device = await browser();
  await device.turnOnPush();
  device.answer.mockResolvedValueOnce(Response.json({}));
  await device.open("/api/v1/tasks/ENG-1", expecting("ada"));
  expect(await device.failures()).toEqual([]);
  await device.cache.put("/api/v1/tasks/ENG-2", Response.json({}));

  device.server.signedIn = "grace";
  await device.openTheApp();

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
  for (const task of ["ENG-1", "ENG-2"])
    expect(
      await device.shownOffline(`/api/v1/tasks/${task}`, expecting("grace")),
    ).toBeNull();
  expect(device.push.unsubscribe).not.toHaveBeenCalled();
});

test("an answer whose body ends after the next person signed in is not saved", async () => {
  const device = await adaSignedIn();
  const late = bodyThatEndsLater("{}");
  device.answer.mockResolvedValueOnce(new Response(late.body));
  const pending = device.openProjects();

  await device.signIn("grace");
  await vi.waitFor(() => expect(device.cache.savedOfThePerson()).toEqual([]));
  late.end();
  await pending;

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson()).toEqual([]);
});

test("the person's own answer whose body ends after a later one does not replace it", async () => {
  const device = await adaSignedIn();
  const ada = { id: "ada", kind: "human" };
  const earlier = bodyThatEndsLater(JSON.stringify({ ...ada, name: "Ada" }));
  device.answer.mockResolvedValueOnce(new Response(earlier.body));
  const pending = device.openTheApp();
  device.answer.mockResolvedValueOnce(
    Response.json({ ...ada, name: "Ada Lovelace" }),
  );
  await device.openTheApp();
  await vi.waitFor(async () =>
    expect(await device.personNamedOffline()).toBe("Ada Lovelace"),
  );

  earlier.end();
  await pending;

  expect(await device.failures()).toEqual([]);
  expect(await device.personNamedOffline()).toBe("Ada Lovelace");
});

test("an answer whose body ends after a later answer to the same request does not replace it", async () => {
  const device = await adaSignedIn();
  const earlier = bodyThatEndsLater(
    JSON.stringify({ data: [{ id: "earlier" }] }),
  );
  device.answer.mockResolvedValueOnce(new Response(earlier.body));
  const pending = device.openProjects();
  device.answer.mockResolvedValueOnce(
    Response.json({ data: [{ id: "later" }] }),
  );
  await device.openProjects();
  await vi.waitFor(() =>
    expect(device.cache.savedOfThePerson()).toContain("/api/v1/projects"),
  );

  device.answer.mockResolvedValueOnce(
    Response.json({ data: [{ id: "later" }] }),
  );
  earlier.end();
  expect(await (await pending).json()).toEqual({ data: [{ id: "later" }] });

  expect(await device.failures()).toEqual([]);
  expect(await device.projectsShownOffline()).toEqual({
    data: [{ id: "later" }],
  });
});

test.each([
  {
    teams: "a team is missing from the team list",
    now: [{ id: "orchard" }],
    kept: ["/api/v1/me", "/api/v1/projects"],
  },
  {
    teams: "the team list gains a team",
    now: [{ id: "orchard" }, { id: "garden" }, { id: "meadow" }],
    kept: [
      "/api/v1/me",
      "/api/v1/projects",
      "/api/v1/projects/GAR/members",
      "/api/v1/tasks/GAR-1",
      "/offline/opened-tasks",
    ],
  },
])("when $teams, the saved answers are $kept", async ({ now, kept }) => {
  const device = await adaSignedIn();
  const before = [{ id: "orchard" }, { id: "garden" }];
  device.answer.mockResolvedValueOnce(Response.json({ data: before }));
  await device.openProjects();
  for (const path of ["/api/v1/projects/GAR/members", "/api/v1/tasks/GAR-1"]) {
    device.answer.mockResolvedValueOnce(Response.json({}));
    await device.open(path);
  }
  await device.failures();

  device.answer.mockResolvedValueOnce(Response.json({ data: now }));
  await device.openProjects();

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson().sort()).toEqual(kept);
  expect(await device.projectsShownOffline()).toEqual({ data: now });
});

test("an answer that was on its way when a team left the list is not saved", async () => {
  const device = await adaSignedIn();
  device.answer.mockResolvedValueOnce(
    Response.json({ data: [{ id: "orchard" }, { id: "garden" }] }),
  );
  await device.openProjects();
  await device.failures();
  const task = holdNext(device.answer, async () => Response.json({}));
  const opened = device.open("/api/v1/tasks/GAR-1");
  await task.reached;
  const now = { data: [{ id: "orchard" }] };
  device.answer.mockResolvedValueOnce(Response.json(now));
  await device.openProjects();
  await device.failures();

  device.answer.mockResolvedValueOnce(new Response(null, { status: 404 }));
  task.release();
  expect((await opened).status).toBe(404);

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson().sort()).toEqual([
    "/api/v1/me",
    "/api/v1/projects",
  ]);
  expect(await device.projectsShownOffline()).toEqual(now);
});

test("a body that ends after its team vanished is read again", async () => {
  const device = await adaSignedIn();
  device.answer.mockResolvedValueOnce(
    Response.json({ data: [{ id: "orchard" }, { id: "garden" }] }),
  );
  await device.openProjects();
  await device.failures();
  const task = bodyThatEndsLater(JSON.stringify({ title: "Garden" }));
  device.answer.mockResolvedValueOnce(new Response(task.body));
  const answer = device.open("/api/v1/tasks/GAR-1");
  device.answer.mockResolvedValueOnce(
    Response.json({ data: [{ id: "orchard" }] }),
  );
  expect(await (await device.openProjects()).json()).toEqual({
    data: [{ id: "orchard" }],
  });
  await device.failures();
  device.answer.mockResolvedValueOnce(
    new Response(null, { status: 404, headers: { "x-answer": "current" } }),
  );
  task.end();
  const current = await answer;
  expect(current.status).toBe(404);
  expect(current.headers.get("x-answer")).toBe("current");
  expect(await device.failures()).toEqual([]);
  expect(await device.cache.savedOfThePerson()).not.toContain(
    "/api/v1/tasks/GAR-1",
  );
});

test("the team list reaches the page while a cache write is still stuck", async () => {
  const device = await adaSignedIn();
  const write = holdNext(device.cache.put);
  await device.openTheApp();
  await write.reached;
  const teams = { data: [{ id: "garden" }] };
  device.answer.mockResolvedValueOnce(Response.json(teams));

  expect(await (await device.openProjects()).json()).toEqual(teams);

  write.release();
  expect(await device.failures()).toEqual([]);
  expect(await device.projectsShownOffline()).toEqual(teams);
});

test("a team list that no longer has a next page deletes the other saved answers", async () => {
  const device = await adaSignedIn();
  const data = [{ id: "orchard" }];
  device.answer.mockResolvedValueOnce(
    Response.json({ data, nextCursor: "next" }),
  );
  await device.openProjects();
  device.answer.mockResolvedValueOnce(Response.json({}));
  await device.open("/api/v1/tasks/GAR-1");
  await device.failures();
  expect(device.cache.savedOfThePerson()).toContain("/api/v1/tasks/GAR-1");

  device.answer.mockResolvedValueOnce(
    Response.json({ data, nextCursor: null }),
  );
  await device.openProjects();

  expect(await device.failures()).toEqual([]);
  expect(device.cache.savedOfThePerson().sort()).toEqual([
    "/api/v1/me",
    "/api/v1/projects",
  ]);
});

const listOf = (team: string, sort = "priority") =>
  `/api/v1/tasks?project=${team}&sort=${sort}&limit=200&rowContext=true`;
const displayOf = (team: string) =>
  `/api/v1/view-preferences?viewType=allTasks&project=${team}`;
const statusesOf = (team: string) => `/api/v1/projects/${team}/statuses`;
const myTasks = "/api/v1/tasks?assignee=me&limit=200";
const teamList = "/api/v1/projects?limit=200";
const stored = (data: unknown) => ({ data, nextCursor: null });

function handOver(
  device: Device,
  team: string,
  title: string,
  {
    began = Date.now() + 1,
    person = "ada",
    sort,
  }: { began?: number; person?: string; sort?: string } = {},
) {
  const message: TeamHandover = {
    team,
    person,
    began,
    shown: [
      [listOf(team, sort), [{ title }]],
      [displayOf(team), []],
    ],
    needed: [[statusesOf(team), [{ name: "Handed over" }]]],
  };
  device.postMessage(message);
}

async function titleOffline(device: Device, team: string) {
  const list = await device.shownOffline(listOf(team));
  return list === null ? null : list.data[0].title;
}

async function answered(device: Device, path: string, body: object) {
  device.answer.mockResolvedValueOnce(Response.json(body));
  await device.open(path);
}

describe("the list of a team", () => {
  test("that a page hands over opens offline after the worker restarted, with the display options and what was missing", async () => {
    const device = await adaSignedIn();
    handOver(device, "GAR", "Dig");
    expect(await device.failures()).toEqual([]);

    const restarted = await restartTheWorker(device);

    expect(await titleOffline(restarted, "GAR")).toBe("Dig");
    expect(await restarted.shownOffline(displayOf("GAR"))).toEqual(stored([]));
    expect(await restarted.shownOffline(statusesOf("GAR"))).toEqual(
      stored([{ name: "Handed over" }]),
    );
  });

  test("leaves the other answers that are stored already as they are", async () => {
    const device = await adaSignedIn();
    const statuses = { data: [{ name: "From the server" }] };
    await answered(device, statusesOf("GAR"), statuses);
    await device.failures();

    handOver(device, "GAR", "Dig");

    expect(await device.failures()).toEqual([]);
    expect(await device.shownOffline(statusesOf("GAR"))).toEqual(statuses);
  });

  test("is stored without the values that GitHub reported", async () => {
    const device = await adaSignedIn();
    const pullRequests = [{ url: "https://example.test", details: "secret" }];
    const row = { title: "Dig", pullRequestState: "open", pullRequests };
    device.postMessage({
      team: "GAR",
      person: "ada",
      began: Date.now(),
      shown: [[listOf("GAR"), [row]]],
      needed: [],
    } satisfies TeamHandover);

    expect(await device.failures()).toEqual([]);
    expect(await device.shownOffline(listOf("GAR"))).toEqual(
      stored([
        {
          title: "Dig",
          pullRequestState: null,
          pullRequests: [{ url: "https://example.test", details: null }],
        },
      ]),
    );
  });

  test("is not stored from the answers to requests, and requests do not count as visits", async () => {
    const device = await adaSignedIn();
    const teams = ["ONE", "TWO", "THREE", "FOUR", "FIVE"];
    for (const team of teams) handOver(device, team, team);

    await answered(device, displayOf("SIX"), stored([]));
    await answered(device, listOf("SIX"), stored([{ title: "SIX" }]));

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "SIX")).toBeNull();
    for (const team of teams)
      expect(await titleOffline(device, team)).toBe(team);
  });

  test("goes away when the person visits a sixth team, unless they visited it again", async () => {
    const device = await adaSignedIn();
    await answered(device, myTasks, { data: [] });
    for (const team of ["ONE", "TWO", "THREE", "FOUR", "FIVE", "ONE", "SIX"])
      handOver(device, team, team);

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "TWO")).toBeNull();
    expect(await device.shownOffline(displayOf("TWO"))).toBeNull();
    expect(await device.shownOffline(statusesOf("TWO"))).not.toBeNull();
    for (const team of ["ONE", "THREE", "FOUR", "FIVE", "SIX"])
      expect(await titleOffline(device, team)).toBe(team);
    expect(await device.shownOffline(myTasks)).toEqual({ data: [] });
  });

  test("of more than 2,000 tasks is forgotten in every order, and the opened tasks of the team and My tasks stay", async () => {
    const device = await adaSignedIn();
    await answered(device, "/api/v1/tasks/GAR-1", { title: "Dig" });
    await answered(device, myTasks, { data: [] });
    await device.failures();
    handOver(device, "GAR", "Dig");
    handOver(device, "ORC", "Prune");

    const recent = listOf("GAR", "-updatedAt");
    handOver(device, "GAR", "Weed", { sort: "-updatedAt" });
    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBe("Dig");
    expect(await device.shownOffline(recent)).toEqual(
      stored([{ title: "Weed" }]),
    );

    device.postMessage({ forget: "GAR" });

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBeNull();
    expect(await device.shownOffline(recent)).toBeNull();
    expect(await titleOffline(device, "ORC")).toBe("Prune");
    expect(await device.shownOffline("/api/v1/tasks/GAR-1")).toEqual({
      title: "Dig",
    });
    expect(await device.shownOffline(myTasks)).toEqual({ data: [] });
  });

  test("is not stored for another person than the one whose answers are stored", async () => {
    const device = await adaSignedIn();
    handOver(device, "GAR", "Of Grace", { person: "grace" });

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBeNull();
  });

  test.each(sessionEnds)(
    "is gone, also when its write was under way, when $how",
    async ({ endSession }) => {
      const device = await adaSignedIn();
      handOver(device, "GAR", "Dig");
      await device.failures();
      const write = holdNext(device.cache.put);
      handOver(device, "GAR", "Weed");
      await write.reached;
      handOver(device, "ORC", "Prune");

      await endSession(device);
      write.release();

      expect(await device.failures()).toEqual([]);
      expect(device.cache.savedOfThePerson()).toEqual([]);
    },
  );

  test("handed over in a session that ended before its turn is not written", async () => {
    const device = await adaSignedIn();
    const write = holdNext(device.cache.put);
    handOver(device, "GAR", "Dig");
    await write.reached;
    handOver(device, "ORC", "Prune");

    await device.signIn("ada");
    write.release();

    expect(await device.failures()).toEqual([]);
    const written = device.cache.put.mock.calls.map(([key]) => key);
    expect(written).toContain(listOf("GAR"));
    expect(written).not.toContain(listOf("ORC"));
  });

  test.each([
    { asked: "for another person", init: expecting("grace") },
    { asked: "for no person", init: {} },
    {
      asked: "without credentials",
      init: { ...expecting("ada"), credentials: "omit" as const },
    },
  ])(
    "is not given to a request $asked, and neither is a personal answer",
    async ({ init }) => {
      const device = await adaSignedIn();
      await answered(device, myTasks, { data: [] });
      handOver(device, "GAR", "Dig");
      await device.failures();

      for (const path of [listOf("GAR"), displayOf("GAR"), myTasks]) {
        expect(await device.shownOffline(path, init)).toBeNull();
        expect(await device.shownOffline(path)).not.toBeNull();
      }
    },
  );

  test("the start of the app names no person and gets the stored one, but not without credentials or for another person", async () => {
    const device = await adaSignedIn();
    const me = "/api/v1/me";

    expect(await device.personShownOffline()).toBe("ada");
    expect(await device.shownOffline(me, { credentials: "omit" })).toBeNull();
    expect(await device.shownOffline(me, expecting("grace"))).toBeNull();
  });

  test("does not answer in place of an error of the server, while a personal answer does", async () => {
    const device = await adaSignedIn();
    await answered(device, myTasks, { data: [] });
    handOver(device, "GAR", "Dig");
    await device.failures();
    const failing = async (path: string) => {
      device.answer.mockResolvedValueOnce(new Response(null, { status: 503 }));
      return (await device.open(path, expecting("ada"))).status;
    };

    expect(await failing(listOf("GAR"))).toBe(503);
    expect(await failing(displayOf("GAR"))).toBe(503);
    expect(await failing(myTasks)).toBe(200);
  });

  test("goes away at once when the person leaves the team, with everything that can hold its tasks and nothing else", async () => {
    const device = await adaSignedIn();
    const [garden, orchard] = [
      { id: "garden", key: "GAR", myRole: "member" },
      { id: "orchard", key: "ORC", myRole: "member" },
    ];
    await answered(device, teamList, { data: [garden, orchard] });
    const rows = { data: [{ identifier: "GAR-1" }, { identifier: "ORC-1" }] };
    const acrossTeams = [
      myTasks,
      "/api/v1/tasks?delegate=me&limit=200",
      "/api/v1/notifications?includeSnoozed=true&limit=200",
      "/api/v1/favorites",
    ];
    for (const path of acrossTeams) await answered(device, path, rows);
    await answered(device, "/api/v1/tasks/GAR-1", {});
    await answered(device, "/api/v1/tasks/GARDEN-1", {});
    await answered(device, "/api/v1/labels?project=GAR&limit=200", {});
    await device.failures();
    const read = Date.now();
    handOver(device, "GAR", "Dig");
    handOver(device, "ORC", "Prune");
    await device.failures();
    for (const path of acrossTeams)
      expect(await device.shownOffline(path)).toEqual(rows);

    device.postMessage({ forget: "GAR-" });
    handOver(device, "GAR", "Read before leaving", { began: read });

    expect(await device.failures()).toEqual([]);
    const paths = (await device.cache.keys()).map(({ url }) =>
      url.replace(origin, ""),
    );
    expect(paths.toSorted()).toEqual(
      [
        "/api/v1/me",
        "/api/v1/tasks/GARDEN-1",
        "/offline/opened-tasks",
        "/offline/opened-teams",
        displayOf("ORC"),
        listOf("ORC"),
        statusesOf("ORC"),
        teamList,
      ].toSorted(),
    );
    expect(await device.projectsShownOffline()).toEqual({ data: [orchard] });

    await answered(device, teamList, { data: [orchard] });
    await answered(device, myTasks, { data: [{ identifier: "ORC-1" }] });
    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "ORC")).toBe("Prune");
    expect(await device.shownOffline(myTasks)).toEqual({
      data: [{ identifier: "ORC-1" }],
    });
  });

  test.each([
    { reason: "the person leaves", forget: "THREE-" },
    { reason: "the list grows too long", forget: "THREE" },
  ])("leaves its place among the five when $reason", async ({ forget }) => {
    const device = await adaSignedIn();
    for (const team of ["ONE", "TWO", "THREE", "FOUR", "FIVE"])
      handOver(device, team, team);

    device.postMessage({ forget });
    handOver(device, "SIX", "SIX");

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "THREE")).toBeNull();
    for (const team of ["ONE", "TWO", "FOUR", "FIVE", "SIX"])
      expect(await titleOffline(device, team)).toBe(team);
  });

  test("goes away with the opened tasks under the earlier key when the team has another key", async () => {
    const device = await adaSignedIn();
    const garden = { id: "garden", key: "GAR", myRole: "member" };
    const orchard = { id: "orchard", key: "ORC", myRole: "member" };
    await answered(device, teamList, { data: [garden, orchard] });
    await answered(device, "/api/v1/tasks/GAR-1", {});
    await device.failures();
    handOver(device, "GAR", "Dig");
    handOver(device, "ORC", "Prune");
    await device.failures();

    const renamed = { data: [{ ...garden, key: "YARD" }, orchard] };
    await answered(device, teamList, renamed);

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBeNull();
    expect(await device.shownOffline("/api/v1/tasks/GAR-1")).toBeNull();
    expect(await titleOffline(device, "ORC")).toBe("Prune");
  });

  test.each([
    { teams: "all teams", nextCursor: null, title: null },
    { teams: "the first page of teams", nextCursor: "next", title: "Dig" },
  ])(
    "of a team that is missing from the stored list of $teams gives $title after the worker restarted",
    async ({ nextCursor, title }) => {
      const device = await adaSignedIn();
      const data = [{ id: "orchard", key: "ORC" }];
      await answered(device, teamList, { data, nextCursor });
      await device.failures();
      const restarted = await restartTheWorker(device);

      handOver(restarted, "GAR", "Dig");
      handOver(restarted, "ORC", "Prune");

      expect(await restarted.failures()).toEqual([]);
      expect(await titleOffline(restarted, "GAR")).toBe(title);
      expect(await titleOffline(restarted, "ORC")).toBe("Prune");
    },
  );

  test("goes away alone when the list of teams says that the person left a team that they can still read", async () => {
    const device = await adaSignedIn();
    const garden = { id: "garden", key: "GAR", myRole: "member" };
    const orchard = { id: "orchard", key: "ORC", myRole: "member" };
    await answered(device, teamList, { data: [garden, orchard] });
    await answered(device, myTasks, { data: [] });
    await device.failures();
    handOver(device, "GAR", "Dig");
    handOver(device, "ORC", "Prune");
    await device.failures();

    const left = { data: [{ ...garden, myRole: null }, orchard] };
    await answered(device, teamList, left);

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBeNull();
    expect(await titleOffline(device, "ORC")).toBe("Prune");
    expect(await device.shownOffline(myTasks)).toEqual({ data: [] });
    expect(await device.projectsShownOffline()).toEqual(left);
  });

  test("read before a team was gone from the list of teams is not stored after it", async () => {
    const device = await adaSignedIn();
    await answered(device, teamList, { data: [{ id: "garden", key: "GAR" }] });
    await device.failures();
    const began = Date.now();
    handOver(device, "GAR", "Dig", { began });
    await device.failures();

    await answered(device, teamList, { data: [] });
    await device.failures();
    handOver(device, "GAR", "Dig", { began });

    expect(await device.failures()).toEqual([]);
    expect(await titleOffline(device, "GAR")).toBeNull();
  });

  test.each([
    { refused: "its display options", path: displayOf("GAR"), status: 404 },
    { refused: "its list", path: listOf("GAR"), status: 403 },
    {
      refused: "a later page",
      path: `${listOf("GAR")}&cursor=z`,
      status: 404,
    },
  ])(
    "goes away alone when the server refuses $refused with $status, also when a page still holds it",
    async ({ path, status }) => {
      const device = await adaSignedIn();
      await answered(device, myTasks, { data: [] });
      const began = Date.now();
      handOver(device, "GAR", "Dig", { began });
      handOver(device, "ORC", "Prune");
      await device.failures();

      device.answer.mockResolvedValueOnce(new Response(null, { status }));
      await device.open(path);
      handOver(device, "GAR", "Dig", { began });

      expect(await device.failures()).toEqual([]);
      expect(await titleOffline(device, "GAR")).toBeNull();
      expect(await device.shownOffline(displayOf("GAR"))).toBeNull();
      expect(await titleOffline(device, "ORC")).toBe("Prune");
      expect(await device.shownOffline(myTasks)).toEqual({ data: [] });
    },
  );

  test.each([
    { refused: "it", path: listOf("GAR") },
    { refused: "My tasks", path: myTasks },
  ])(
    "takes every answer of the person with it, as signing out does, when the browser refuses to delete $refused",
    async ({ path }) => {
      const device = await adaSignedIn();
      await answered(device, myTasks, { data: [{ identifier: "GAR-1" }] });
      handOver(device, "GAR", "Dig");
      await device.failures();
      const remove = device.cache.delete.bind(device.cache);
      vi.spyOn(device.cache, "delete").mockImplementation(async (key) => {
        if (typeof key !== "string" && "url" in key && key.url.endsWith(path))
          throw cacheUndeletable;
        return remove(key);
      });

      device.postMessage({ forget: "GAR-" });

      expect(await device.failures()).toEqual([]);
      expect(device.caches.delete).toHaveBeenCalled();
      const restarted = await restartTheWorker(device);
      expect(await titleOffline(restarted, "GAR")).toBeNull();
      expect(await restarted.shownOffline(myTasks)).toBeNull();
      expect(await restarted.personShownOffline()).toBeNull();
    },
  );

  test("leaves the saved answers as they are when the storage refuses it", async () => {
    const device = await adaSignedIn();
    await answered(device, myTasks, { data: [] });
    handOver(device, "GAR", "Dig");
    await device.failures();
    const full = new DOMException("The storage is full", "QuotaExceededError");
    device.cache.put.mockRejectedValueOnce(full);

    handOver(device, "GAR", "Weed");

    expect(await device.failures()).toEqual([full]);
    expect(await titleOffline(device, "GAR")).toBe("Dig");
    expect(await device.shownOffline(myTasks)).toEqual({ data: [] });
  });

  test.each([listOf("SIX"), "/offline/opened-teams"])(
    "of a sixth team leaves only the other five when storage refuses %s",
    async (refused) => {
      const device = await adaSignedIn();
      const five = ["ONE", "TWO", "THREE", "FOUR", "FIVE"];
      for (const team of five) handOver(device, team, team);
      await device.failures();
      const full = new DOMException(
        "The storage is full",
        "QuotaExceededError",
      );
      const { put } = device.cache;
      const write = put.getMockImplementation();
      put.mockImplementation(async (key, answer) => {
        if (key === refused) throw full;
        return write?.(key, answer);
      });

      handOver(device, "SIX", "SIX");

      expect(await device.failures()).toEqual([full]);
      expect(await titleOffline(device, "SIX")).toBeNull();
      expect(await device.shownOffline(displayOf("SIX"))).toBeNull();
      for (const team of five)
        expect(await titleOffline(device, team)).toBe(team);
    },
  );

  test("ends offline access when it is refused beside a worker that does not know it", async () => {
    const device = await adaSignedIn();
    const { apiFetch } = await import("./api.ts");
    const { confirmThePerson } = await import("./session-tabs.ts");
    confirmThePerson("ada");
    vi.stubGlobal("fetch", (request: Request) =>
      request.url.endsWith(listOf("GAR"))
        ? device.answer(request)
        : device.open(request),
    );
    device.server.signedIn = null;
    device.server.shownOffline = "/api/v1/me";
    device.answer.mockResolvedValueOnce(problem("unauthenticated"));

    void apiFetch(listOf("GAR")).catch(() => {});

    await vi.waitFor(() => expect(device.postMessage).toHaveBeenCalledOnce());
    expect(await device.failures()).toEqual([]);
    expect(await device.personShownOffline()).toBeNull();
  });
});

describe.each([
  {
    failure: "the cache cannot be opened",
    fail: ({ caches }: Device) =>
      caches.open.mockRejectedValueOnce(cacheUnavailable),
  },
  {
    failure: "the saved person cannot be looked up",
    fail: ({ cache }: Device) =>
      cache.match.mockRejectedValueOnce(cacheUnavailable),
  },
  {
    failure: "the saved person cannot be read",
    fail: ({ cache }: Device) =>
      cache.match.mockResolvedValueOnce(new Response("{")),
  },
])("GET /api/v1/me when $failure", ({ fail }) => {
  async function openTheAppUncompared(device: Device) {
    fail(device);
    await device.openTheApp();
    await device.failures();
  }

  test("the outgoing person is not shown offline, and the next comparison ends their push and saves the next person", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";

    await openTheAppUncompared(device);
    expect(await device.personShownOffline()).toBeNull();

    await device.openTheApp();
    await device.failures();
    expect(await device.personShownOffline()).toBe("grace");
    expect(device.push.endpoint()).toBeNull();
  });

  test("the same person keeps push, and is shown offline after the next comparison", async () => {
    const device = await adaWithPush();

    await openTheAppUncompared(device);
    expect(await device.personShownOffline()).toBeNull();
    expect(device.push.endpoint()).toBe("https://push.example.test/1");

    await device.openTheApp();
    await device.failures();
    expect(await device.personShownOffline()).toBe("ada");
    expect(device.push.endpoint()).toBe("https://push.example.test/1");
  });

  test("other answers are not saved until the next comparison", async () => {
    const device = await adaSignedIn();
    device.server.signedIn = "grace";

    await openTheAppUncompared(device);
    await device.openProjects();
    await device.failures();

    expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
  });

  test.each(sessionEnds)(
    "$how, which ends push and deletes the saved answers",
    async ({ endSession }) => {
      const device = await adaWithPush();
      await openTheAppUncompared(device);

      await endSession(device);
      await device.failures();

      expect(device.push.endpoint()).toBeNull();
      expect(device.cache.savedOfThePerson()).toEqual([]);

      await device.signIn("grace");
      await device.openTheApp();
      await device.openProjects();
      await device.failures();
      expect(device.cache.savedOfThePerson()).toEqual([
        "/api/v1/me",
        "/api/v1/projects",
      ]);
    },
  );

  test("a 401 to an earlier request still ends the session", async () => {
    const device = await adaWithPush();
    const lateAnswer = holdNext(device.answer);
    const opened = device.openTheApp();
    await lateAnswer.reached;
    await openTheAppUncompared(device);
    device.server.signedIn = null;

    lateAnswer.release();
    expect((await opened).status).toBe(401);
    await device.failures();

    expect(await device.personShownOffline()).toBeNull();
    expect(device.push.endpoint()).toBeNull();
  });

  test("an earlier request that fails is not answered with a saved answer", async () => {
    const device = await adaSignedIn();
    const lateFailure = holdNext(device.answer, () => Promise.reject(offline));
    const opened = device.openTheApp();
    await lateFailure.reached;
    device.server.signedIn = "grace";
    await openTheAppUncompared(device);

    lateFailure.release();

    await expect(opened).rejects.toBe(offline);
  });

  describe("after the next person was compared", () => {
    async function graceCompared(
      device: Device,
      openEarlier: (device: Device) => Promise<Response>,
      answer?: () => Promise<Response>,
    ) {
      const late = holdNext(device.answer, answer);
      const opened = openEarlier(device);
      await late.reached;
      device.server.signedIn = "grace";
      await openTheAppUncompared(device);
      await device.openTheApp();
      await device.failures();
      return { opened, release: late.release };
    }

    test("an earlier request that fails is not answered with the next person's answer", async () => {
      const device = await adaSignedIn();
      const { opened, release } = await graceCompared(
        device,
        () => device.openTheApp(),
        () => Promise.reject(offline),
      );

      release();

      await expect(opened).rejects.toBe(offline);
    });

    test("an earlier answer that names the outgoing person changes neither the saved answers nor push", async () => {
      const device = await adaWithPush();
      const { opened, release } = await graceCompared(
        device,
        () => device.openTheApp(),
        async () => Response.json({ id: "ada", kind: "human" }),
      );
      await device.turnOnPush();

      release();
      await opened;
      await device.failures();

      expect(await device.personShownOffline()).toBe("grace");
      expect(device.push.endpoint()).toBe("https://push.example.test/2");
    });

    test("an earlier answer of the outgoing person is not saved", async () => {
      const device = await adaSignedIn();
      const { opened, release } = await graceCompared(device, () =>
        device.openProjects(),
      );

      release();
      await opened;
      await device.failures();

      expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
    });
  });
});

test("GET /api/v1/me that names another person does not show the outgoing person offline when the cache can be neither opened nor deleted", async () => {
  const device = await adaSignedIn();
  device.server.signedIn = "grace";
  device.caches.open.mockRejectedValue(cacheUnavailable);
  device.caches.delete.mockRejectedValue(cacheUndeletable);

  await device.openTheApp();
  expect(await device.personShownOffline()).toBeNull();
  device.caches.open.mockReset();
  device.caches.delete.mockReset();
  expect(await device.personShownOffline()).toBeNull();

  await device.openTheApp();
  await device.failures();
  expect(await device.personShownOffline()).toBe("grace");
});

test("the next person keeps push at their first answer after the outgoing person's answers could not be deleted", async () => {
  const device = await adaWithPush();
  device.caches.open.mockRejectedValue(cacheUnavailable);
  device.caches.delete.mockRejectedValue(cacheUndeletable);
  await device.signIn("grace");
  await device.failures();
  device.caches.open.mockReset();
  device.caches.delete.mockReset();
  await device.push.pushManager.subscribe({
    applicationServerKey: new Uint8Array([1, 1, 1]),
  });

  await device.openTheApp();
  await device.failures();

  expect(device.push.endpoint()).toBe("https://push.example.test/2");
  expect(await device.personShownOffline()).toBe("grace");
});

test("GET /api/v1/me with an unreadable answer keeps the saved person", async () => {
  const device = await adaSignedIn();
  device.answer.mockResolvedValueOnce(new Response("{"));

  await device.openTheApp();
  await device.failures();

  expect(await device.personShownOffline()).toBe("ada");
});

test("a second answer that overlaps the first keeps the next person's saved answer when the cache cannot be opened for it", async () => {
  const device = await adaSignedIn();
  device.server.signedIn = "grace";
  const write = holdNext(device.cache.put);
  const comparison = holdNext(device.cache.match);
  await device.openTheApp();
  await comparison.reached;
  await device.openTheApp();
  comparison.release();
  await write.reached;
  device.caches.open.mockRejectedValueOnce(cacheUnavailable);

  write.release();
  await device.failures();
  device.caches.open.mockReset();

  expect(await device.personShownOffline()).toBe("grace");
});

test("a person who signs in while the worker opens the cache for an earlier answer keeps their first saved answer", async () => {
  const device = await adaSignedIn();
  device.server.signedIn = "grace";
  const opening = holdNext(device.caches.open);
  await device.openTheApp();
  await opening.reached;

  await device.signIn("katherine");
  await device.openTheApp();
  opening.release();

  expect(await device.failures()).toEqual([]);
  expect(await device.personShownOffline()).toBe("katherine");
});

test("an answer still waiting to be saved when the session ends is not saved, even when the cleanup fails", async () => {
  const device = await adaSignedIn();
  const write = holdNext(device.cache.put);
  await device.openTheApp();
  await write.reached;
  await device.openProjects();
  device.cache.keys.mockRejectedValueOnce(cacheUnavailable);
  device.caches.delete.mockRejectedValueOnce(cacheUndeletable);

  await device.signIn("grace");
  write.release();

  expect(await device.failures()).toEqual([cacheUndeletable]);
  expect(device.cache.savedOfThePerson()).toEqual([]);
});

test("the next person's first saved answer replaces the outgoing person's answers that could not be deleted", async () => {
  const device = await adaSignedIn();
  device.caches.open.mockRejectedValue(cacheUnavailable);
  device.caches.delete.mockRejectedValue(cacheUndeletable);
  await device.signIn("grace");
  expect(await device.failures()).toEqual([cacheUndeletable]);
  expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
  device.caches.open.mockReset();
  device.caches.delete.mockReset();

  await device.openTheApp();

  expect(await device.failures()).toEqual([cacheUndeletable]);
  expect(await device.personShownOffline()).toBe("grace");
});

describe.each([
  { locks: "missing", outgoingPush: null },
  { locks: "throwing", outgoingPush: "https://push.example.test/1" },
  { locks: "rejecting", outgoingPush: "https://push.example.test/1" },
] as const)("with $locks Web Locks", ({ locks, outgoingPush }) => {
  test(`signing in and opening the app answer, delete the saved answers, and ${outgoingPush === null ? "end" : "keep"} the outgoing person's push`, async () => {
    const device = await adaSignedIn(locks);
    await device.push.pushManager.subscribe({
      applicationServerKey: new Uint8Array([1, 1, 1]),
    });

    expect((await device.signIn("grace")).status).toBe(200);
    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBe(outgoingPush);
    expect(device.cache.savedOfThePerson()).toEqual([]);

    expect((await device.openTheApp()).status).toBe(200);
    expect(await device.failures()).toEqual([]);
    expect(device.cache.savedOfThePerson()).toEqual(["/api/v1/me"]);
  });

  test("nothing is subscribed or registered", async () => {
    const device = await adaSignedIn(locks);

    await expect(device.turnOnPush()).rejects.toThrow();
    await device.renewPushAtStart();
    device.theBrowserReplacesTheSubscription();

    expect(await device.failures()).toEqual([]);
    expect(device.push.endpoint()).toBeNull();
    expect(device.server.registered.size).toBe(0);
  });
});

test("a cleanup whose lock request is refused once keeps the subscription that the next person inherits", async () => {
  const device = await adaWithPush();
  const unsubscription = holdNext(device.push.unsubscribe);
  vi.spyOn(navigator.locks, "request").mockRejectedValueOnce(
    new Error("Locks are refused"),
  );

  await device.signIn("grace");
  await device.turnOnPush();
  unsubscription.release();

  expect(device.push.endpoint()).toBe("https://push.example.test/1");
  await expectPushToReach(device, "grace");
});

test("push is available only with Web Locks", async () => {
  expect((await browser("working")).pushManagerOn).toBe(true);
  vi.resetModules();
  expect((await browser("missing")).pushManagerOn).toBe(false);
});

describe("saved project answers", () => {
  const outcomeId = "0190f6a0-0000-7000-8000-00000000000b";
  const otherId = "0190f6a0-0000-7000-8000-00000000000c";
  const listPath = "/api/v1/outcomes?limit=200&archived=false";
  const detailPath = `/api/v1/outcomes/${outcomeId}`;
  const updatesPath = `/api/v1/outcomes/${outcomeId}/updates?limit=20`;
  const tasksPath = `/api/v1/tasks?outcome=${outcomeId}&limit=200&archived=false`;
  const otherPath = `/api/v1/outcomes/${otherId}`;

  test.each([403, 404])(
    "a %i refusal on a project removes that project, its updates, its tasks, and the project list while keeping other projects",
    async (status) => {
      const device = await adaSignedIn();
      for (const path of [
        listPath,
        detailPath,
        updatesPath,
        tasksPath,
        otherPath,
      ]) {
        device.answer.mockResolvedValueOnce(Response.json({ path }));
        await device.open(path);
      }
      await device.failures();
      expect(await device.shownOffline(detailPath)).toEqual({
        path: detailPath,
      });
      expect(await device.shownOffline(updatesPath)).toEqual({
        path: updatesPath,
      });
      expect(await device.shownOffline(tasksPath)).toEqual({ path: tasksPath });

      device.answer.mockResolvedValueOnce(new Response(null, { status }));
      expect((await device.open(detailPath)).status).toBe(status);
      expect(await device.failures()).toEqual([]);

      expect(await device.shownOffline(detailPath)).toBeNull();
      expect(await device.shownOffline(updatesPath)).toBeNull();
      expect(await device.shownOffline(tasksPath)).toBeNull();
      expect(await device.shownOffline(listPath)).toBeNull();
      expect(await device.shownOffline(otherPath)).toEqual({ path: otherPath });
    },
  );

  test("leaving a team removes saved project lists and opened project pages", async () => {
    const device = await adaSignedIn();
    for (const path of [listPath, detailPath, updatesPath]) {
      device.answer.mockResolvedValueOnce(Response.json({ path }));
      await device.open(path);
    }
    await device.failures();

    device.postMessage({ forget: "GAR-" });
    expect(await device.failures()).toEqual([]);

    expect(await device.shownOffline(listPath)).toBeNull();
    expect(await device.shownOffline(detailPath)).toBeNull();
    expect(await device.shownOffline(updatesPath)).toBeNull();
  });

  test("keeps the 50 most recently opened projects and evicts the oldest", async () => {
    const device = await adaSignedIn();
    for (let index = 1; index <= 51; index++) {
      const path = `/api/v1/outcomes/p-${index}`;
      device.answer.mockResolvedValueOnce(Response.json({ index }));
      await device.open(path);
    }
    await device.failures();

    expect(await device.shownOffline("/api/v1/outcomes/p-1")).toBeNull();
    expect(await device.shownOffline("/api/v1/outcomes/p-2")).toEqual({
      index: 2,
    });
    expect(await device.shownOffline("/api/v1/outcomes/p-51")).toEqual({
      index: 51,
    });
  });

  test("an older answer is still given to the page without replacing a newer saved answer", async () => {
    const device = await adaSignedIn();
    const earlier = holdNext(device.answer, async () =>
      Response.json({ name: "Old name" }),
    );
    const first = device.open(detailPath);
    await earlier.reached;
    device.answer.mockResolvedValueOnce(Response.json({ name: "New name" }));
    expect(await (await device.open(detailPath)).json()).toEqual({
      name: "New name",
    });
    await device.failures();

    earlier.release();
    expect(await (await first).json()).toEqual({ name: "Old name" });

    expect(await device.failures()).toEqual([]);
    expect(await device.shownOffline(detailPath)).toEqual({ name: "New name" });
  });

  test.each([
    {
      failure: "the network fails",
      fail: () => Promise.reject(offline),
    },
    {
      failure: "the server returns 503",
      fail: async () => new Response(null, { status: 503 }),
    },
    {
      failure: "the body breaks off",
      fail: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(offline);
            },
          }),
        ),
    },
  ])(
    "an older good answer is saved when a newer request fails because $failure",
    async ({ fail }) => {
      const device = await adaSignedIn();
      const earlier = holdNext(device.answer, async () =>
        Response.json({ name: "Old name" }),
      );
      const first = device.open(detailPath);
      await earlier.reached;
      device.answer.mockImplementationOnce(fail);
      await device.open(detailPath).catch(() => {});
      await device.failures();

      earlier.release();
      expect(await (await first).json()).toEqual({ name: "Old name" });

      expect(await device.failures()).toEqual([]);
      expect(await device.shownOffline(detailPath)).toEqual({
        name: "Old name",
      });
    },
  );

  test("the same address saves again after the session ends and ignores an answer from the ended session", async () => {
    const device = await adaSignedIn();
    const earlier = holdNext(device.answer, async () =>
      Response.json({ name: "Old session" }),
    );
    const first = device.open(detailPath);
    await earlier.reached;
    device.answer.mockResolvedValueOnce(Response.json({ name: "Ada" }));
    await device.open(detailPath);
    await device.failures();

    await device.signIn("grace");
    await device.openTheApp();
    earlier.release();
    await first;
    expect(await device.failures()).toEqual([]);
    expect(await device.shownOffline(detailPath)).toBeNull();

    device.answer.mockResolvedValueOnce(Response.json({ name: "Grace" }));
    await device.open(detailPath);

    expect(await device.failures()).toEqual([]);
    expect(await device.shownOffline(detailPath)).toEqual({ name: "Grace" });
  });
});
