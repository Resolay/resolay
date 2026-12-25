import type {
  CreatePushSubscription,
  Problem,
  ProblemType,
  PushChannel,
  PushSubscription,
} from "@resolay/schema";

export type Device = {
  userAgent: string;
  userAgentData?: { mobile: boolean } | undefined;
  maxTouchPoints?: number | undefined;
};

function isAppleMobile({ userAgent, maxTouchPoints = 0 }: Device): boolean {
  return (
    /iPhone|iPad|iPod/.test(userAgent) ||
    (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
  );
}

export function pushChannelOf(device: Device): PushChannel {
  const mobile =
    device.userAgentData?.mobile ??
    (/Mobi|Android/.test(device.userAgent) || isAppleMobile(device));
  return mobile ? "mobile" : "desktop";
}

export function isIosOutsideTheApp(
  device: Device,
  { standalone }: { standalone: boolean },
): boolean {
  return isAppleMobile(device) && !standalone;
}

export function bytesOfBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
}

export function sameKey(
  applicationServerKey: ArrayBuffer | null,
  vapidPublicKey: string,
): boolean {
  if (applicationServerKey === null) return false;
  const given = new Uint8Array(applicationServerKey);
  const current = bytesOfBase64url(vapidPublicKey);
  return (
    given.length === current.length &&
    given.every((byte, index) => byte === current[index])
  );
}

export function registrationOf(
  { endpoint, expirationTime = null, keys = {} }: PushSubscriptionJSON,
  vapidPublicKey: string,
  channel: PushChannel,
): CreatePushSubscription {
  const { p256dh, auth } = keys;
  if (endpoint === undefined || p256dh === undefined || auth === undefined) {
    throw new Error("The browser's push subscription has no keys.");
  }
  return {
    endpoint,
    expirationTime,
    keys: { p256dh, auth },
    vapidPublicKey,
    channel,
  };
}

export type BrowserSubscription = {
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON(): PushSubscriptionJSON;
  unsubscribe(): Promise<boolean>;
};

export type BrowserPushManager = {
  getSubscription(): Promise<BrowserSubscription | null>;
  subscribe(options: {
    userVisibleOnly: true;
    applicationServerKey: Uint8Array<ArrayBuffer>;
  }): Promise<BrowserSubscription>;
};

export function pushLocksAvailable(): boolean {
  return typeof navigator.locks?.request === "function";
}

export async function inPushOrder(work: () => Promise<void>): Promise<void> {
  await navigator.locks.request("resolay-push", work);
}

export function pushRequestDeadline(): AbortSignal {
  return AbortSignal.timeout(30_000);
}

function beforeTheDeadline<T>(answer: Promise<T>): Promise<T> {
  const deadline = pushRequestDeadline();
  return Promise.race([
    answer,
    new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(deadline.reason));
    }),
  ]);
}

export async function unsubscribe(
  pushManager: BrowserPushManager | undefined,
): Promise<void> {
  const subscription = await pushManager?.getSubscription();
  await subscription?.unsubscribe();
}

export async function noSubscriptionOfTheSession(
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<boolean> {
  const query = new URLSearchParams({ limit: "200" });
  for (;;) {
    const response = await send(`/api/v1/me/push-subscriptions?${query}`, {
      cache: "no-store",
      signal: pushRequestDeadline(),
    });
    if (!response.ok) return true;
    const page: { data: PushSubscription[]; nextCursor: string | null } =
      await response.json();
    if (page.data.some(({ current }) => current)) return false;
    if (page.nextCursor === null) return true;
    query.set("cursor", page.nextCursor);
  }
}

type RegisterAnswer = "registered" | "vapid-key-changed";

export type PushRegistration = {
  pushManager: BrowserPushManager;
  channel: PushChannel;
  vapidPublicKey: (fresh: boolean) => Promise<string | null>;
  register: (subscription: CreatePushSubscription) => Promise<RegisterAnswer>;
};

const vapidKeyChanged: ProblemType<"vapid-key-changed"> =
  "urn:resolay:problem:vapid-key-changed";

export async function registerSubscription(
  send: (url: string, init: RequestInit) => Promise<Response>,
  subscription: CreatePushSubscription,
): Promise<RegisterAnswer> {
  const response = await send("/api/v1/me/push-subscriptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(subscription),
    signal: pushRequestDeadline(),
  });
  if (response.ok) return "registered";
  const problem: Partial<Problem> = await response.json().catch(() => ({}));
  if (problem.type === vapidKeyChanged) return "vapid-key-changed";
  throw new Error(
    problem.detail ??
      problem.title ??
      (response.statusText || `HTTP ${response.status}`),
  );
}

async function subscriptionUnder(
  pushManager: BrowserPushManager,
  vapidPublicKey: string,
): Promise<BrowserSubscription> {
  const existing = await pushManager.getSubscription();
  if (
    existing !== null &&
    sameKey(existing.options.applicationServerKey, vapidPublicKey)
  ) {
    return existing;
  }
  await existing?.unsubscribe();
  return pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: bytesOfBase64url(vapidPublicKey),
  });
}

export async function subscribeAndRegister({
  pushManager,
  channel,
  vapidPublicKey,
  register,
}: PushRegistration): Promise<void> {
  for (const fresh of [false, true]) {
    const key = await beforeTheDeadline(vapidPublicKey(fresh));
    if (key === null) return;
    const subscription = await subscriptionUnder(pushManager, key);
    const answer = await register(
      registrationOf(subscription.toJSON(), key, channel),
    );
    if (answer === "registered") return;
  }
  throw new Error(
    "The server's push key changed twice while this device registered. Try again.",
  );
}

export async function renewUnderTheCurrentKey(
  registration: PushRegistration,
): Promise<void> {
  const subscription = await registration.pushManager.getSubscription();
  if (subscription === null) return;
  const key = await beforeTheDeadline(registration.vapidPublicKey(false));
  if (key === null || sameKey(subscription.options.applicationServerKey, key)) {
    return;
  }
  await subscribeAndRegister(registration);
}

export type DevicePush =
  | "unavailable"
  | "add-to-home-screen"
  | "blocked"
  | "off"
  | "on";

export function devicePushOf({
  pushOn,
  iosOutsideTheApp,
  pushManager,
  permission,
  registered,
}: {
  pushOn: boolean;
  iosOutsideTheApp: boolean;
  pushManager: boolean;
  permission: NotificationPermission;
  registered: boolean;
}): DevicePush {
  if (!pushOn) return "unavailable";
  if (iosOutsideTheApp) return "add-to-home-screen";
  if (!pushManager) return "unavailable";
  if (permission === "denied") return "blocked";
  return permission === "granted" && registered ? "on" : "off";
}
