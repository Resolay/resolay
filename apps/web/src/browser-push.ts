import { createPushSubscriptionRoute } from "@resolay/schema";
import { isProblem } from "@resolay/sdk";
import type { QueryClient } from "@tanstack/react-query";
import { api, instanceQuery } from "./api.ts";
import {
  type BrowserPushManager,
  isIosOutsideTheApp,
  type PushRegistration,
  pushChannelOf,
  renewUnderTheCurrentKey,
  subscribeAndRegister,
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
    register: async (body) => {
      try {
        await api.request(createPushSubscriptionRoute, { body });
        return "registered";
      } catch (error) {
        if (isProblem(error, "vapid-key-changed")) return "vapid-key-changed";
        throw error;
      }
    },
  };
}

export async function turnOnPush(
  queryClient: QueryClient,
  permission: Promise<NotificationPermission>,
): Promise<void> {
  if ((await permission) !== "granted") return;
  const { pushManager } = await navigator.serviceWorker.ready;
  await subscribeAndRegister(registrationThrough(queryClient, pushManager));
}

export async function renewPushAtStart(
  queryClient: QueryClient,
): Promise<void> {
  if (!pushManagerOn) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration === undefined) return;
  await renewUnderTheCurrentKey(
    registrationThrough(queryClient, registration.pushManager),
  );
}

export async function unsubscribeThisBrowser(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  await subscription?.unsubscribe();
}
