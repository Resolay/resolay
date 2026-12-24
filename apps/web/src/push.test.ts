import type { CreatePushSubscription } from "@resolay/schema";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type BrowserPushManager,
  type BrowserSubscription,
  bytesOfBase64url,
  type DevicePush,
  devicePushOf,
  isIosOutsideTheApp,
  type PushRegistration,
  pushChannelOf,
  registerSubscription,
  registrationOf,
  renewUnderTheCurrentKey,
  sameKey,
  subscribeAndRegister,
} from "./push.ts";

const userAgents = {
  androidPhone:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet:
    "Mozilla/5.0 (Android 14; Tablet; rv:133.0) Gecko/133.0 Firefox/133.0",
  iPhone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  olderIpad:
    "Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1",
  macSafari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  windowsFirefox:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  linuxChrome:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

describe("pushChannelOf", () => {
  test.each([
    ["an Android phone", { userAgent: userAgents.androidPhone }],
    ["an Android tablet", { userAgent: userAgents.androidTablet }],
    ["an iPhone", { userAgent: userAgents.iPhone }],
    ["an iPad with an iPad user agent", { userAgent: userAgents.olderIpad }],
    [
      "an iPad that sends the Mac user agent, told apart by its touch points",
      { userAgent: userAgents.macSafari, maxTouchPoints: 5 },
    ],
  ])("%s without userAgentData is mobile", (_, device) => {
    expect(pushChannelOf(device)).toBe("mobile");
  });

  test.each([
    ["a Mac", { userAgent: userAgents.macSafari, maxTouchPoints: 0 }],
    [
      "a service worker on a Mac, which has no maxTouchPoints",
      { userAgent: userAgents.macSafari },
    ],
    ["Windows", { userAgent: userAgents.windowsFirefox, maxTouchPoints: 0 }],
    ["Linux", { userAgent: userAgents.linuxChrome, maxTouchPoints: 0 }],
  ])("%s without userAgentData is desktop", (_, device) => {
    expect(pushChannelOf(device)).toBe("desktop");
  });

  test("userAgentData's mobile flag decides over the user agent", () => {
    expect(
      pushChannelOf({
        userAgent: userAgents.androidPhone,
        userAgentData: { mobile: false },
      }),
    ).toBe("desktop");
    expect(
      pushChannelOf({
        userAgent: userAgents.linuxChrome,
        userAgentData: { mobile: true },
      }),
    ).toBe("mobile");
  });
});

describe("isIosOutsideTheApp", () => {
  test.each([
    ["iPhone Safari", { userAgent: userAgents.iPhone }],
    [
      "iPad Safari with the Mac user agent",
      { userAgent: userAgents.macSafari, maxTouchPoints: 5 },
    ],
  ])(
    "%s outside the installed app is told to add Resolay to the Home Screen",
    (_, device) => {
      expect(isIosOutsideTheApp(device, { standalone: false })).toBe(true);
    },
  );

  test("the app installed on the Home Screen of an iPhone can turn push on", () => {
    expect(
      isIosOutsideTheApp(
        { userAgent: userAgents.iPhone },
        { standalone: true },
      ),
    ).toBe(false);
  });

  test.each([
    ["a Mac", { userAgent: userAgents.macSafari, maxTouchPoints: 0 }],
    ["an Android phone", { userAgent: userAgents.androidPhone }],
  ])("%s in a browser tab can turn push on", (_, device) => {
    expect(isIosOutsideTheApp(device, { standalone: false })).toBe(false);
  });
});

describe("bytesOfBase64url and sameKey", () => {
  test("decodes the base64url alphabet, without padding", () => {
    expect([...bytesOfBase64url("-_-_")]).toEqual([0xfb, 0xff, 0xbf]);
    expect([...bytesOfBase64url("AQI")]).toEqual([1, 2]);
  });

  const key = Uint8Array.from([4, ...Array.from({ length: 64 }, (_, i) => i)]);

  test("a subscription's applicationServerKey with the same bytes is the same key", () => {
    expect(sameKey(arrayBufferOf(key), base64urlOf(key))).toBe(true);
  });

  test("a key that differs in one byte is another key", () => {
    const other = Uint8Array.from(key);
    other[64] = 0xff;
    expect(sameKey(arrayBufferOf(other), base64urlOf(key))).toBe(false);
  });

  test("a key of another length is another key", () => {
    expect(sameKey(arrayBufferOf(key.subarray(1)), base64urlOf(key))).toBe(
      false,
    );
  });

  test("a subscription made without an applicationServerKey matches no key", () => {
    expect(sameKey(null, base64urlOf(key))).toBe(false);
  });
});

describe("registrationOf", () => {
  test("sends the browser's endpoint and keys with the key the browser subscribed with and the device's channel", () => {
    expect(
      registrationOf(
        {
          endpoint: "https://push.example.test/abc",
          expirationTime: null,
          keys: { p256dh: "BP256", auth: "secret" },
        },
        "BKey",
        "mobile",
      ),
    ).toEqual({
      endpoint: "https://push.example.test/abc",
      expirationTime: null,
      keys: { p256dh: "BP256", auth: "secret" },
      vapidPublicKey: "BKey",
      channel: "mobile",
    });
  });

  test("a subscription without keys is refused before it reaches the server", () => {
    expect(() =>
      registrationOf(
        { endpoint: "https://push.example.test/abc" },
        "BKey",
        "desktop",
      ),
    ).toThrow();
  });
});

describe("devicePushOf", () => {
  const supported: Parameters<typeof devicePushOf>[0] = {
    pushOn: true,
    iosOutsideTheApp: false,
    pushManager: true,
    permission: "default",
    registered: false,
  };

  test.each<[string, Partial<typeof supported>, DevicePush]>([
    [
      "push is off on the server, even in iOS Safari",
      { pushOn: false, iosOutsideTheApp: true },
      "unavailable",
    ],
    [
      "iOS Safari outside the installed app, which has no PushManager",
      { iosOutsideTheApp: true, pushManager: false },
      "add-to-home-screen",
    ],
    ["a browser without PushManager", { pushManager: false }, "unavailable"],
    [
      "notifications blocked in the browser",
      { permission: "denied" },
      "blocked",
    ],
    ["permission not asked yet", {}, "off"],
    [
      "permission given, but no subscription of this session",
      { permission: "granted" },
      "off",
    ],
    [
      "this session's subscription is registered",
      { permission: "granted", registered: true },
      "on",
    ],
    [
      "a registered subscription whose permission was reset",
      { permission: "default", registered: true },
      "off",
    ],
  ])("%s shows %s", (_, change, shown) => {
    expect(devicePushOf({ ...supported, ...change })).toBe(shown);
  });
});

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function base64urlOf(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

const firstKeyBytes = new Uint8Array(65).fill(1);
const firstKey = base64urlOf(firstKeyBytes);
const secondKey = base64urlOf(new Uint8Array(65).fill(2));
const thirdKey = base64urlOf(new Uint8Array(65).fill(3));

function browserSubscribedUnder(key: Uint8Array | null) {
  const log: string[] = [];
  let made = 0;
  const subscriptionUnder = (
    applicationServerKey: Uint8Array,
  ): BrowserSubscription => {
    made += 1;
    const endpoint = `https://push.example.test/${made}`;
    const keys = { p256dh: `p256dh-${made}`, auth: `auth-${made}` };
    return {
      options: { applicationServerKey: arrayBufferOf(applicationServerKey) },
      toJSON: () => ({ endpoint, expirationTime: null, keys }),
      unsubscribe: async () => {
        log.push(`unsubscribe ${endpoint}`);
        subscription = null;
        return true;
      },
    };
  };
  let subscription: BrowserSubscription | null =
    key === null ? null : subscriptionUnder(key);
  const pushManager: BrowserPushManager = {
    getSubscription: async () => subscription,
    subscribe: async ({ applicationServerKey }) => {
      subscription = subscriptionUnder(applicationServerKey);
      log.push(`subscribe ${subscription.toJSON().endpoint}`);
      return subscription;
    },
  };
  return { pushManager, log };
}

function server({
  shown,
  fetchedAgain = [],
  current,
}: {
  shown: string | null;
  fetchedAgain?: (string | null)[];
  current: string[];
}) {
  const attempts: string[] = [];
  const registered: CreatePushSubscription[] = [];
  let fetches = 0;
  const registration = (pushManager: BrowserPushManager): PushRegistration => ({
    pushManager,
    channel: "desktop",
    vapidPublicKey: async (fresh) =>
      fresh ? (fetchedAgain[fetches++] ?? null) : shown,
    register: async (subscription) => {
      const currentKey = current[attempts.length];
      attempts.push(subscription.vapidPublicKey);
      if (subscription.vapidPublicKey !== currentKey) {
        return "vapid-key-changed";
      }
      registered.push(subscription);
      return "registered";
    },
  });
  return { registration, attempts, registered };
}

describe("subscribeAndRegister", () => {
  test("subscribes with the instance's key and registers the subscription with that key", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, registered } = server({
      shown: firstKey,
      current: [firstKey],
    });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(browser.log).toEqual(["subscribe https://push.example.test/1"]);
    expect(registered).toEqual([
      {
        endpoint: "https://push.example.test/1",
        expirationTime: null,
        keys: { p256dh: "p256dh-1", auth: "auth-1" },
        vapidPublicKey: firstKey,
        channel: "desktop",
      },
    ]);
  });

  test("a subscription the browser already holds under the current key is registered as it is", async () => {
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration, registered } = server({
      shown: firstKey,
      current: [firstKey],
    });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(browser.log).toEqual([]);
    expect(registered.map(({ endpoint }) => endpoint)).toEqual([
      "https://push.example.test/1",
    ]);
  });

  test("a subscription under another key is dropped before subscribing with the current one", async () => {
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration, registered } = server({
      shown: secondKey,
      current: [secondKey],
    });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(browser.log).toEqual([
      "unsubscribe https://push.example.test/1",
      "subscribe https://push.example.test/2",
    ]);
    expect(registered.map(({ vapidPublicKey }) => vapidPublicKey)).toEqual([
      secondKey,
    ]);
  });

  test("a 409 vapid-key-changed starts over once with the instance fetched again", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, attempts, registered } = server({
      shown: firstKey,
      fetchedAgain: [secondKey],
      current: [secondKey, secondKey],
    });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(browser.log).toEqual([
      "subscribe https://push.example.test/1",
      "unsubscribe https://push.example.test/1",
      "subscribe https://push.example.test/2",
    ]);
    expect(attempts).toEqual([firstKey, secondKey]);
    expect(registered.map(({ endpoint }) => endpoint)).toEqual([
      "https://push.example.test/2",
    ]);
  });

  test("a second 409 in a row fails instead of starting over again", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, attempts, registered } = server({
      shown: firstKey,
      fetchedAgain: [secondKey],
      current: [secondKey, thirdKey],
    });

    await expect(
      subscribeAndRegister(registration(browser.pushManager)),
    ).rejects.toThrow();
    expect(attempts).toEqual([firstKey, secondKey]);
    expect(registered).toEqual([]);
  });

  test("while the instance's vapidPublicKey is null, nothing is subscribed or registered", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, attempts } = server({ shown: null, current: [] });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(browser.log).toEqual([]);
    expect(attempts).toEqual([]);
  });

  test("push turned off on the server before the second fetch registers nothing more", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, attempts, registered } = server({
      shown: firstKey,
      fetchedAgain: [null],
      current: [secondKey],
    });

    await subscribeAndRegister(registration(browser.pushManager));

    expect(attempts).toEqual([firstKey]);
    expect(registered).toEqual([]);
  });
});

describe("registerSubscription", () => {
  const subscription: CreatePushSubscription = {
    endpoint: "https://push.example.test/1",
    expirationTime: null,
    keys: { p256dh: "p256dh-1", auth: "auth-1" },
    vapidPublicKey: firstKey,
    channel: "desktop",
  };

  const problem = (status: number, slug: string, title: string) => async () =>
    Response.json(
      { type: `urn:resolay:problem:${slug}`, title, status },
      { status },
    );

  test("posts the subscription to the person's push subscriptions and reads a 201 as registered", async () => {
    const sent: { url: string; method: string | undefined; body: unknown }[] =
      [];
    const answer = await registerSubscription(async (url, init) => {
      sent.push({ url, method: init.method, body: JSON.parse(`${init.body}`) });
      return Response.json({}, { status: 201 });
    }, subscription);

    expect(answer).toBe("registered");
    expect(sent).toEqual([
      {
        url: "/api/v1/me/push-subscriptions",
        method: "POST",
        body: subscription,
      },
    ]);
  });

  test("a 409 vapid-key-changed problem asks to start over", async () => {
    const answer = await registerSubscription(
      problem(409, "vapid-key-changed", "The key is not current"),
      subscription,
    );

    expect(answer).toBe("vapid-key-changed");
  });

  test("any other problem fails with its title, another 409 included", async () => {
    await expect(
      registerSubscription(
        problem(409, "conflict", "Something else conflicts"),
        subscription,
      ),
    ).rejects.toThrow("Something else conflicts");
    await expect(
      registerSubscription(
        problem(422, "egress-blocked", "The endpoint is not allowed"),
        subscription,
      ),
    ).rejects.toThrow("The endpoint is not allowed");
  });
});

describe("renewUnderTheCurrentKey, at app start", () => {
  test("a browser with no subscription is left alone, so push stays off until the person turns it on", async () => {
    const browser = browserSubscribedUnder(null);
    const { registration, attempts } = server({
      shown: firstKey,
      current: [firstKey],
    });

    await renewUnderTheCurrentKey(registration(browser.pushManager));

    expect(browser.log).toEqual([]);
    expect(attempts).toEqual([]);
  });

  test("a subscription under the current key is left alone", async () => {
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration, attempts } = server({
      shown: firstKey,
      current: [firstKey],
    });

    await renewUnderTheCurrentKey(registration(browser.pushManager));

    expect(browser.log).toEqual([]);
    expect(attempts).toEqual([]);
  });

  test("a subscription under a rotated key is dropped, made again under the new key, and registered", async () => {
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration, registered } = server({
      shown: secondKey,
      current: [secondKey],
    });

    await renewUnderTheCurrentKey(registration(browser.pushManager));

    expect(browser.log).toEqual([
      "unsubscribe https://push.example.test/1",
      "subscribe https://push.example.test/2",
    ]);
    expect(registered.map(({ vapidPublicKey }) => vapidPublicKey)).toEqual([
      secondKey,
    ]);
  });

  test("while the instance's vapidPublicKey is null, the subscription is kept and nothing is registered", async () => {
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration, attempts } = server({ shown: null, current: [] });

    await renewUnderTheCurrentKey(registration(browser.pushManager));

    expect(browser.log).toEqual([]);
    expect(attempts).toEqual([]);
  });
});

describe("a push request that the server does not answer in time", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function deadline() {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    return () => controller.abort(new Error("Too late"));
  }

  test.each([
    { step: "turning push on", start: subscribeAndRegister },
    { step: "the renewal at app start", start: renewUnderTheCurrentKey },
  ])("$step fails and leaves the subscription as it is", async ({ start }) => {
    const pass = deadline();
    const browser = browserSubscribedUnder(firstKeyBytes);
    const { registration } = server({ shown: secondKey, current: [secondKey] });

    const started = start({
      ...registration(browser.pushManager),
      vapidPublicKey: () => new Promise(() => {}),
    });
    setTimeout(pass);

    await expect(started).rejects.toThrow("Too late");
    expect(browser.log).toEqual([]);
  });

  test("the registration request is aborted", async () => {
    const pass = deadline();
    const registered = registerSubscription(
      (_, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
      {
        endpoint: "https://push.example.test/1",
        expirationTime: null,
        keys: { p256dh: "p256dh-1", auth: "auth-1" },
        vapidPublicKey: firstKey,
        channel: "desktop",
      },
    );
    pass();

    await expect(registered).rejects.toThrow("Too late");
  });
});
