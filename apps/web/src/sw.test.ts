import type { Instance } from "@resolay/schema";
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

const origin = "https://resolay.example.test";
const firstKey = "AQEB";
const rotatedKey = "AgIC";

type Subscription = {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer };
  toJSON: () => PushSubscriptionJSON;
  unsubscribe: () => Promise<boolean>;
};

function browserPush() {
  let made = 0;
  let current: Subscription | null = null;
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
      unsubscribe: async () => {
        if (current === subscription) current = null;
        return true;
      },
    };
    current = subscription;
    return subscription;
  };
  return {
    pushManager: { getSubscription: vi.fn(async () => current), subscribe },
    endpoint: () => current?.endpoint ?? null,
  };
}

function holdNext<Args extends unknown[], T>(
  call: Mock<(...args: Args) => Promise<T>>,
) {
  const now = call.getMockImplementation();
  let release = () => {};
  let reach = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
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
      answers.set(keyOf(request), response);
    }),
    keys: async () => [...answers.keys()].map((url) => new Request(url)),
    delete: async (request: Request) => answers.delete(request.url),
    saved: () => [...answers.keys()].map((url) => new URL(url).pathname),
  };
}

async function browser() {
  const push = browserPush();
  const registration = { pushManager: push.pushManager };
  const cache = savedAnswers();
  const server = {
    signedIn: "ada",
    vapidPublicKey: firstKey,
    registered: new Map<string, string>(),
  };
  const answer = vi.fn(async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/v1/auth/login") {
      server.signedIn = (await request.json()).person;
      return Response.json({});
    }
    if (pathname === "/api/v1/me") {
      return Response.json({ id: server.signedIn, kind: "human" });
    }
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
      waitUntil: (kept: Promise<unknown>) => work.push(kept),
    });
    return response ?? answer(request);
  };

  vi.stubGlobal("self", {
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    location: { origin },
    registration,
  });
  vi.stubGlobal("__PRECACHE__", { name: "precache", urls: [] });
  vi.stubGlobal("caches", { open: async () => cache });
  const worker = "./sw.ts";
  await import(worker);

  vi.stubGlobal("navigator", {
    onLine: true,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    locks: navigator.locks,
    serviceWorker: {
      controller: {},
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
    },
  });
  vi.stubGlobal("location", { href: `${origin}/`, origin });
  vi.stubGlobal("window", { PushManager: {}, Notification: {} });
  vi.stubGlobal("fetch", send);
  vi.stubEnv("PROD", true);
  const { renewPushAtStart, turnOnPush, unsubscribeThisBrowser } = await import(
    "./browser-push.ts"
  );

  return {
    push,
    cache,
    server,
    answer,
    signIn: (person: string) =>
      send("/api/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ person }),
      }),
    openTheApp: () => send("/api/v1/me"),
    turnOnPush: () => turnOnPush(new QueryClient(), Promise.resolve("granted")),
    renewPushAtStart: () => renewPushAtStart(new QueryClient()),
    unsubscribeThisBrowser,
    theBrowserReplacesTheSubscription: async () => {
      let replaced: Promise<unknown> = Promise.resolve();
      listeners.get("pushsubscriptionchange")?.({
        waitUntil: (kept: Promise<unknown>) => {
          replaced = kept;
        },
      });
      await replaced;
    },
    settled: async () => {
      for (const kept of work) await kept.catch(() => {});
    },
  };
}

const soon = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("push when one person's session replaces another's", () => {
  async function adaSignedIn() {
    const device = await browser();
    await device.signIn("ada");
    await device.openTheApp();
    await device.settled();
    return device;
  }

  async function adaWithPush() {
    const device = await adaSignedIn();
    await device.turnOnPush();
    expect(device.push.endpoint()).toBe("https://push.example.test/1");
    return device;
  }

  function expectPushToReach(
    { push, server }: Awaited<ReturnType<typeof browser>>,
    person: string,
  ) {
    expect(push.endpoint()).not.toBeNull();
    expect(server.registered.get(person)).toBe(push.endpoint());
  }

  test("the outgoing person's subscription ends", async () => {
    const device = await adaWithPush();

    await device.signIn("grace");
    await device.settled();

    expect(device.push.endpoint()).toBeNull();
  });

  test.each([
    { outgoing: "had push on", start: adaWithPush },
    { outgoing: "had push off", start: adaSignedIn },
  ])(
    "a cleanup lookup that answers late keeps the subscription of the next person, when the outgoing person $outgoing",
    async ({ start }) => {
      const device = await start();
      const lookup = holdNext(device.push.pushManager.getSubscription);

      await device.signIn("grace");
      await lookup.reached;
      const turnedOn = device.turnOnPush();
      await soon();
      lookup.release();
      await turnedOn;
      await device.settled();

      expectPushToReach(device, "grace");
    },
  );

  test("a cleanup lookup that answers late keeps the subscription that the worker registers after the browser replaced it", async () => {
    const device = await adaWithPush();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    const replaced = device.theBrowserReplacesTheSubscription();
    await soon();
    lookup.release();
    await replaced;
    await device.settled();

    expectPushToReach(device, "grace");
  });

  test("the renewal at app start does not register the outgoing person's subscription for the next person", async () => {
    const device = await adaWithPush();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    device.server.vapidPublicKey = rotatedKey;
    const renewed = device.renewPushAtStart();
    await soon();
    lookup.release();
    await renewed;
    await device.settled();

    expect(device.push.endpoint()).toBeNull();
    expect(device.server.registered.has("grace")).toBe(false);
  });

  test("removing this device with a lookup that answers late keeps the subscription of the next person", async () => {
    const device = await adaWithPush();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    const removed = device.unsubscribeThisBrowser();
    await lookup.reached;
    await device.signIn("grace");
    const turnedOn = device.turnOnPush();
    await soon();
    lookup.release();
    await removed;
    await turnedOn;
    await device.settled();

    expectPushToReach(device, "grace");
  });

  test("a saved answer still being written when the session changes does not move the cleanup behind the next person's registration", async () => {
    const device = await adaWithPush();
    const write = holdNext(device.cache.put);

    await device.openTheApp();
    await write.reached;
    await device.signIn("grace");
    const turnedOn = device.turnOnPush();
    await soon();
    write.release();
    await turnedOn;
    await device.settled();

    expectPushToReach(device, "grace");
  });

  test("a session that changed out of the worker's sight ends the outgoing person's subscription before the next person's registration", async () => {
    const device = await adaWithPush();
    device.server.signedIn = "grace";
    const comparison = holdNext(device.cache.match);

    await device.openTheApp();
    await comparison.reached;
    const turnedOn = device.turnOnPush();
    await soon();
    comparison.release();
    await turnedOn;
    await device.settled();

    expect(device.push.endpoint()).toBe("https://push.example.test/2");
    expectPushToReach(device, "grace");
  });

  test("an answer from before the session changed does not end the next person's subscription", async () => {
    const device = await adaSignedIn();
    const lateAnswer = holdNext(device.answer);

    const opened = device.openTheApp();
    await lateAnswer.reached;
    await device.signIn("grace");
    await device.turnOnPush();
    lateAnswer.release();
    await opened;
    await device.settled();

    expectPushToReach(device, "grace");
  });

  test("the same person opening the app again keeps push on", async () => {
    const device = await adaWithPush();

    await device.openTheApp();
    await device.settled();

    expectPushToReach(device, "ada");
  });

  test("the worker deletes and saves answers while the cleanup lookup is not answered", async () => {
    const device = await adaSignedIn();
    const lookup = holdNext(device.push.pushManager.getSubscription);

    await device.signIn("grace");
    await lookup.reached;
    await vi.waitFor(() => expect(device.cache.saved()).toEqual([]));
    await device.openTheApp();
    await vi.waitFor(() =>
      expect(device.cache.saved()).toEqual(["/api/v1/me"]),
    );
    lookup.release();
    await device.settled();
  });

  test("the worker deletes the outgoing person's answers when the push service refuses the lookup", async () => {
    const device = await adaSignedIn();
    device.push.pushManager.getSubscription.mockRejectedValueOnce(
      new Error("The push service is unreachable"),
    );

    await device.signIn("grace");
    await device.settled();

    expect(device.cache.saved()).toEqual([]);
  });
});
