import type { QueryClient } from "@tanstack/react-query";
import { apiFetch, instanceQuery } from "./api.ts";
import {
  type BrowserPushManager,
  inPushOrder,
  isIosOutsideTheApp,
  type PushRegistration,
  pushChannelOf,
  registerSubscription,
  renewUnderTheCurrentKey,
  subscribeAndRegister,
  unsubscribe,
} from "./push.ts";

export const serviceWorkerOn =
  import.meta.env.PROD && "serviceWorker" in navigator;

export const pushManagerOn =
  serviceWorkerOn && "PushManager" in window && "Notification" in window;

export function iosOutsideTheApp(): boolean {
  return isIosOutsideTheApp(navigator, {
    standalone:
      matchMedia("(display-mode: standalone)").matches ||
      ("standalone" in navigator && navigator.standalone === true),
  });
}

function registrationThrough(
  queryClient: QueryClient,
  pushManager: BrowserPushManager,
): PushRegistration {
  return {
    pushManager,
    channel: pushChannelOf(navigator),
    vapidPublicKey: async (fresh) =>
      (
        await queryClient.fetchQuery({
          ...instanceQuery,
          staleTime: fresh ? 0 : Number.POSITIVE_INFINITY,
        })
      ).vapidPublicKey,
    register: (subscription) => registerSubscription(apiFetch, subscription),
  };
}

export async function turnOnPush(
  queryClient: QueryClient,
  permission: Promise<NotificationPermission>,
): Promise<void> {
  if ((await permission) !== "granted") return;
  const { pushManager } = await navigator.serviceWorker.ready;
  await inPushOrder(() =>
    subscribeAndRegister(registrationThrough(queryClient, pushManager)),
  );
}

export async function renewPushAtStart(
  queryClient: QueryClient,
): Promise<void> {
  if (!pushManagerOn) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration === undefined) return;
  await inPushOrder(() =>
    renewUnderTheCurrentKey(
      registrationThrough(queryClient, registration.pushManager),
    ),
  );
}

export async function unsubscribeThisBrowser(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  await inPushOrder(() => unsubscribe(registration?.pushManager));
}
