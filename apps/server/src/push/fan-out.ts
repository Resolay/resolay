import type {
  ActorId,
  NotificationId,
  NotificationSettings,
  NotificationType,
  PushSubscriptionId,
} from "@resolay/schema";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { storedSettings } from "../db/notifications.ts";
import { pushDelivery, pushSubscription, webSession } from "../db/schema.ts";
import { deliveryChannels } from "../domain/notification-settings.ts";

export type NewNotification = {
  id: NotificationId;
  userId: ActorId;
  type: NotificationType;
  eventSeq: number;
};

const insertBatch = 1000;
const pushOnly = { emailConfigured: false };

export async function queuePushDeliveries(
  tx: Transaction,
  notifications: readonly NewNotification[],
): Promise<void> {
  if (notifications.length === 0) return;
  const recipients = [...new Set(notifications.map(({ userId }) => userId))];
  const live = await tx
    .select({
      id: pushSubscription.id,
      userId: pushSubscription.userId,
      channel: pushSubscription.channel,
    })
    .from(pushSubscription)
    .innerJoin(
      webSession,
      eq(webSession.idHash, pushSubscription.sessionIdHash),
    )
    .where(
      and(
        inArray(pushSubscription.userId, recipients),
        gt(webSession.expiresAt, sql`now()`),
      ),
    )
    .for("key share", { of: pushSubscription });
  const subscriptionsOf = Map.groupBy(live, ({ userId }) => userId);
  const settingsOf = new Map<ActorId, NotificationSettings>();
  for (const userId of subscriptionsOf.keys()) {
    settingsOf.set(userId, await storedSettings(tx, userId));
  }
  const deliveries: {
    subscriptionId: PushSubscriptionId;
    eventSeq: number;
    notificationId: NotificationId;
  }[] = [];
  for (const { id, userId, type, eventSeq } of notifications) {
    const settings = settingsOf.get(userId);
    if (!settings) continue;
    const channels = deliveryChannels(settings, type, pushOnly);
    for (const subscription of subscriptionsOf.get(userId) ?? []) {
      if (channels.includes(subscription.channel)) {
        deliveries.push({
          subscriptionId: subscription.id,
          eventSeq,
          notificationId: id,
        });
      }
    }
  }
  for (let start = 0; start < deliveries.length; start += insertBatch) {
    await tx
      .insert(pushDelivery)
      .values(deliveries.slice(start, start + insertBatch))
      .onConflictDoNothing();
  }
}
