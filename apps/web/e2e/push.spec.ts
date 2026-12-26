import { createECDH, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { instanceRoute, listPushSubscriptionsRoute } from "@resolay/schema";
import { createClient } from "@resolay/sdk";
import { answered } from "./api.ts";
import {
  forwardedFor,
  ownAddress,
  pushServiceAddress,
  serverUrl,
} from "./instance.ts";
import { newReader, type Reader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import {
  expect,
  fetchFromItsOwnAddress,
  type Page,
  test,
  withoutPushManager,
} from "./test.ts";

test.use({
  channel: [
    async ({ browserName }, use) => {
      await use(browserName === "chromium" ? "chromium" : undefined);
    },
    { scope: "worker" },
  ],
});

type Received = { path: string; contentEncoding: string | undefined };

let receiver: Server;
const received: Received[] = [];

test.beforeAll(async () => {
  receiver = createServer((request, response) => {
    received.push({
      path: request.url ?? "",
      contentEncoding: request.headers["content-encoding"],
    });
    request.resume();
    response.writeHead(201).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
});

test.afterAll(() => {
  receiver.closeAllConnections();
  receiver.close();
});

function receiverHost(): string {
  return `${pushServiceAddress}:${(receiver.address() as AddressInfo).port}`;
}

async function stubPushService(page: Page): Promise<string> {
  const endpoint = `https://${receiverHost()}/push/${randomBytes(8).toString("hex")}`;
  const browserKeys = createECDH("prime256v1");
  browserKeys.generateKeys();
  const subscription = {
    endpoint,
    p256dh: browserKeys.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  await page.addInitScript(`(() => {
    const given = ${JSON.stringify(subscription)};
    let current = null;
    PushManager.prototype.getSubscription = async () => current;
    PushManager.prototype.subscribe = async (options) => {
      const applicationServerKey = new Uint8Array(options.applicationServerKey).buffer;
      current = {
        endpoint: given.endpoint,
        expirationTime: null,
        options: { userVisibleOnly: options.userVisibleOnly, applicationServerKey },
        toJSON: () => ({
          endpoint: given.endpoint,
          expirationTime: null,
          keys: { p256dh: given.p256dh, auth: given.auth },
        }),
        unsubscribe: async () => {
          current = null;
          return true;
        },
      };
      return current;
    };
  })()`);
  return endpoint;
}

function browserSubscriptionKey(page: Page): Promise<string | null> {
  return page.evaluate<string | null>(`(async () => {
    const { pushManager } = await navigator.serviceWorker.ready;
    const subscription = await pushManager.getSubscription();
    if (subscription === null) return null;
    const bytes = new Uint8Array(subscription.options.applicationServerKey);
    return btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  })()`);
}

const signedOut = createClient({
  baseUrl: serverUrl.origin,
  headers: { [forwardedFor]: ownAddress() },
});

async function instanceKey(): Promise<string | null> {
  return (await signedOut.request(instanceRoute)).vapidPublicKey;
}

async function openPushSettings(page: Page): Promise<Reader> {
  const { api, project } = await workspace();
  const reader = await newReader(api, project);
  await signIn(page, reader.credentials);
  await page.goto("/settings/account/notifications");
  return reader;
}

function pushSection(page: Page) {
  return page.getByRole("region", { name: "Push notifications" });
}

async function expectPushNotAvailable(page: Page) {
  const push = pushSection(page);
  await expect(push).toContainText("Push notifications are not available.");
  await expect(push.getByRole("button")).toHaveCount(0);
  await expect(push.getByRole("list")).toHaveCount(0);
}

function hasPushManager(page: Page): Promise<boolean> {
  return page.evaluate<boolean>("'PushManager' in window");
}

async function turnOnPush(page: Page) {
  const push = pushSection(page);
  await expect(push).toContainText(
    "Push notifications are off for this device.",
  );
  await push
    .getByRole("button", { name: "Turn on push notifications" })
    .click();
  await expect(push).toContainText(
    "Push notifications are on for this device.",
  );
}

test.describe("with notifications allowed", () => {
  test.use({ permissions: ["notifications"] });
  test.skip(
    ({ browserName }) => browserName === "webkit",
    "Playwright's WebKit ignores the notifications grant: Notification.permission stays default and Notification.requestPermission() answers denied",
  );

  test("Turn on push notifications subscribes with the instance's key and registers this browser, which the list shows as This device", async ({
    page,
  }) => {
    await stubPushService(page);
    const reader = await openPushSettings(page);

    await turnOnPush(page);

    expect(await browserSubscriptionKey(page)).toBe(await instanceKey());
    const devices = pushSection(page).getByRole("list", { name: "Devices" });
    await expect(devices.getByRole("listitem")).toHaveCount(1);
    await expect(devices.getByRole("listitem")).toContainText("Desktop");
    await expect(devices.getByRole("listitem")).toContainText(receiverHost());
    await expect(devices.getByRole("listitem")).toContainText("This device");
    expect(
      await reader.api.requestAll(listPushSubscriptionsRoute),
    ).toMatchObject([
      { channel: "desktop", endpointHint: receiverHost(), current: false },
    ]);
  });

  test("removing this device empties the list, deletes the registration, and unsubscribes the browser", async ({
    page,
  }) => {
    await stubPushService(page);
    const reader = await openPushSettings(page);
    await turnOnPush(page);

    const push = pushSection(page);
    await push.getByRole("button", { name: "Remove this device" }).click();

    await expect(push.getByText("No devices.")).toBeVisible();
    await expect(push).toContainText(
      "Push notifications are off for this device.",
    );
    expect(await reader.api.requestAll(listPushSubscriptionsRoute)).toEqual([]);
    expect(await browserSubscriptionKey(page)).toBeNull();
  });

  test("Send a test push reaches this device's push service, and a fourth request within a minute shows the limit", async ({
    page,
  }) => {
    const endpoint = await stubPushService(page);
    await openPushSettings(page);
    await turnOnPush(page);

    const push = pushSection(page);
    const sendTest = push.getByRole("button", { name: "Send a test push" });
    async function sendTestAnswers() {
      const answer = answered(
        page,
        "POST",
        /^\/api\/v1\/me\/push-subscriptions\/test$/,
      );
      await sendTest.click();
      return (await answer).status();
    }
    expect(await sendTestAnswers()).toBe(202);
    await expect(push.getByRole("status")).toHaveText("Test push queued.");
    await expect
      .poll(() => received, { timeout: 15_000 })
      .toContainEqual({
        path: new URL(endpoint).pathname,
        contentEncoding: "aes128gcm",
      });

    expect(await sendTestAnswers()).toBe(202);
    expect(await sendTestAnswers()).toBe(202);
    expect(await sendTestAnswers()).toBe(429);
    await expect(push.getByRole("alert")).toHaveText(
      "Too many attempts in a short time",
    );
  });

  test("a push shows its notification while a Resolay window is open and focused, with the payload's title, body, tag, and URL", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "The test injects a push message with ServiceWorker.deliverPushMessage, and Playwright opens Chrome DevTools Protocol sessions only on Chromium",
    );
    await openPushSettings(page);
    await expect
      .poll(() => page.evaluate("navigator.serviceWorker.controller !== null"))
      .toBe(true);
    const chromium = await page.context().newCDPSession(page);
    const registrationId = new Promise<string>((resolve) =>
      chromium.on(
        "ServiceWorker.workerRegistrationUpdated",
        ({ registrations }) => {
          const ours = registrations.find(
            ({ scopeURL, isDeleted }) =>
              scopeURL === `${serverUrl.origin}/` && !isDeleted,
          );
          if (ours !== undefined) resolve(ours.registrationId);
        },
      ),
    );
    await chromium.send("ServiceWorker.enable");
    const worker =
      page.context().serviceWorkers()[0] ??
      (await page.context().waitForEvent("serviceworker"));
    await worker.evaluate(`(() => {
      const show = ServiceWorkerRegistration.prototype.showNotification;
      self.settledNotifications = 0;
      ServiceWorkerRegistration.prototype.showNotification = function (...args) {
        return show.apply(this, args).finally(() => {
          self.settledNotifications += 1;
        });
      };
    })()`);
    const payload = {
      notificationId: null,
      title: "ENG-1 Ship the release",
      body: "Ada delegated ENG-1 Ship the release to you",
      url: new URL("/tasks/ENG-1", serverUrl).href,
      tag: "c0ffee00-0000-4000-8000-000000000001",
    };

    expect(await page.evaluate("document.hasFocus()")).toBe(true);
    await chromium.send("ServiceWorker.deliverPushMessage", {
      origin: serverUrl.origin,
      registrationId: await registrationId,
      data: JSON.stringify(payload),
    });

    await expect
      .poll(() => worker.evaluate("self.settledNotifications"))
      .toBe(1);
    expect(
      await page.evaluate(`navigator.serviceWorker.ready
        .then((registration) => registration.getNotifications())
        .then((shown) => shown.map(({ title, body, tag, data }) => ({ title, body, tag, data })))`),
    ).toEqual([
      {
        title: payload.title,
        body: payload.body,
        tag: payload.tag,
        data: { url: payload.url },
      },
    ]);
  });
});

async function expectBlockedWithNothingRegistered(page: Page, reader: Reader) {
  await expect(pushSection(page)).toContainText(
    "Notifications are blocked in this browser's settings.",
  );
  await expect(
    pushSection(page).getByRole("button", {
      name: "Turn on push notifications",
    }),
  ).toHaveCount(0);
  expect(await reader.api.requestAll(listPushSubscriptionsRoute)).toEqual([]);
}

test("when the browser refuses notifications, the page says they are blocked in the browser's settings and registers nothing", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === "firefox",
    "Firefox holds Notification.requestPermission() behind a prompt that Playwright cannot answer, so the firefox project starts with notifications blocked and the next test covers it",
  );
  test.skip(
    browserName === "webkit",
    "Playwright's WebKit answers Notification.requestPermission() with denied but leaves Notification.permission at default, which is what the page reads",
  );
  await stubPushService(page);
  const reader = await openPushSettings(page);

  await pushSection(page)
    .getByRole("button", { name: "Turn on push notifications" })
    .click();

  await expectBlockedWithNothingRegistered(page, reader);
});

async function blockNotificationsInChromium(page: Page) {
  const chromium = await page.context().newCDPSession(page);
  const { browserContextId } = (await chromium.send("Target.getTargetInfo"))
    .targetInfo;
  if (browserContextId === undefined) {
    throw new Error("A Playwright page belongs to a browser context");
  }
  await chromium.send("Browser.setPermission", {
    permission: { name: "notifications" },
    setting: "denied",
    origin: serverUrl.origin,
    browserContextId,
  });
}

test("when notifications are already blocked in the browser's settings, the page says so without offering the button and registers nothing", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === "webkit",
    "Playwright can grant or clear a permission but not deny one. Chromium is denied through Browser.setPermission and Firefox through the permissions.default.desktop-notification preference of the firefox project, and Playwright's WebKit has neither",
  );
  if (browserName === "chromium") await blockNotificationsInChromium(page);
  const reader = await openPushSettings(page);

  await expectBlockedWithNothingRegistered(page, reader);
});

test("in a browser without PushManager, Settings > Notifications says push is not available and shows no push controls", async ({
  page,
}) => {
  await page.addInitScript(withoutPushManager);
  await openPushSettings(page);

  await expectPushNotAvailable(page);
  expect(await hasPushManager(page)).toBe(false);
});

test.describe("in iPhone Safari outside the installed app", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  });

  test("Settings > Notifications asks to add Resolay to the Home Screen instead of offering the button", async ({
    page,
  }) => {
    await openPushSettings(page);

    const push = pushSection(page);
    await expect(push).toContainText(
      "Add Resolay to your Home Screen to get notifications.",
    );
    await expect(
      push.getByRole("button", { name: "Turn on push notifications" }),
    ).toHaveCount(0);
  });
});

test.describe("while the server has push off", () => {
  test.use({ serviceWorkers: "block" });

  test("Settings > Notifications says push is not available and shows no push controls", async ({
    page,
  }) => {
    await page.route("**/api/v1/instance", async (route) => {
      const response = await fetchFromItsOwnAddress(route, page.context());
      await route.fulfill({
        response,
        json: { ...(await response.json()), vapidPublicKey: null },
      });
    });
    await openPushSettings(page);

    await expectPushNotAvailable(page);
    expect(await hasPushManager(page)).toBe(true);
  });
});
