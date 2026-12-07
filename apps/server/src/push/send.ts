import type {
  ActorId,
  PushPayload,
  PushSubscriptionId,
  TaskId,
  User,
} from "@resolay/schema";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Content, Segment } from "../chat/content.ts";
import type { Queryable } from "../db/client.ts";
import { summaries } from "../db/graph.ts";
import {
  comment,
  event,
  notification,
  pushDelivery,
  pushSubscription,
  task,
} from "../db/schema.ts";
import { actorRefs, visibleTo } from "../db/tasks.ts";
import { findUser } from "../db/users.ts";
import type { Outcome } from "../events/dispatcher.ts";
import type { EgressAllowList } from "../events/egress.ts";
import { httpPost, type PostResult } from "../events/http-post.ts";
import { toEvent } from "../events/log.ts";
import {
  notificationContent,
  systemWriter,
} from "../events/notification-content.ts";
import { open, type SecretKey } from "../secret-box.ts";
import { encryptPayload, type PushKeys } from "./encryption.ts";
import { openPushKeys } from "./subscriptions.ts";
import { type VapidKeys, vapidAuthorization } from "./vapid.ts";

export const pushPayloadMaxBytes = 3000;
const timeToLiveSeconds = 86_400;

export type PushDropReason =
  | "notification-read"
  | "notification-archived"
  | "user-deactivated"
  | "task-not-visible"
  | "event-pruned"
  | "nothing-to-send";

export type NotificationPush =
  | { kind: "send"; payload: PushPayload }
  | { kind: "drop"; reason: PushDropReason };

export type PushTarget = { endpoint: URL; keys: PushKeys };

export type PushDeliveryKey = { subscriptionId: string; eventSeq: number };

export function pushDeliveryKey({
  subscriptionId,
  eventSeq,
}: PushDeliveryKey): string {
  return `${subscriptionId}:${eventSeq}`;
}

export function testPushPayload(publicUrl: URL): PushPayload {
  return {
    notificationId: null,
    title: "Resolay",
    body: "Push notifications are on for this device.",
    url: new URL("/settings/notifications", publicUrl).href,
    tag: "push-test",
  };
}

export function pushPayloadJson(payload: PushPayload): string {
  const whole = JSON.stringify(payload);
  if (Buffer.byteLength(whole) <= pushPayloadMaxBytes) return whole;
  const codePoints = Array.from(payload.body);
  const cutTo = (kept: number) =>
    JSON.stringify({
      ...payload,
      body: `${codePoints.slice(0, kept).join("")}…`,
    });
  let fits = 0;
  let tooLong = codePoints.length;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (Buffer.byteLength(cutTo(middle)) <= pushPayloadMaxBytes) fits = middle;
    else tooLong = middle;
  }
  return cutTo(fits);
}

export async function pushTargetsOf(
  db: Queryable,
  secretKey: SecretKey,
  subscriptionIds: readonly string[],
): Promise<Map<string, PushTarget>> {
  const rows = await db
    .select({
      id: pushSubscription.id,
      endpoint: pushSubscription.endpoint,
      keys: pushSubscription.keys,
    })
    .from(pushSubscription)
    .where(
      inArray(pushSubscription.id, subscriptionIds as PushSubscriptionId[]),
    );
  return new Map(
    rows.map(({ id, endpoint, keys }) => [
      id,
      {
        endpoint: new URL(open(secretKey, endpoint)),
        keys: openPushKeys(secretKey, keys),
      },
    ]),
  );
}

function plainText(segments: readonly Segment[]): string {
  return segments.map(({ text }) => text).join("");
}

function bodyOf({ line, excerpt }: Content, commentDeleted: boolean): string {
  return excerpt && !commentDeleted
    ? `${plainText(line)}\n${plainText(excerpt)}`
    : plainText(line);
}

async function visibleTasksOf(
  db: Queryable,
  reader: User,
  taskIds: readonly TaskId[],
): Promise<Set<TaskId>> {
  const rows = await db
    .select({ id: task.id })
    .from(task)
    .where(and(inArray(task.id, [...taskIds]), visibleTo(reader)));
  return new Set(rows.map(({ id }) => id));
}

export async function notificationPushesOf(
  { db, publicUrl }: { db: Queryable; publicUrl: URL },
  deliveries: readonly PushDeliveryKey[],
): Promise<Map<string, NotificationPush>> {
  const rows = await db
    .select({
      subscriptionId: pushDelivery.subscriptionId,
      eventSeq: pushDelivery.eventSeq,
      notificationId: notification.id,
      userId: notification.userId,
      type: notification.type,
      taskId: notification.taskId,
      actorId: notification.actorId,
      read: sql<boolean>`${notification.readAt} IS NOT NULL`,
      archived: sql<boolean>`${notification.archivedAt} IS NOT NULL`,
      commentDeleted: sql<boolean>`${comment.deletedAt} IS NOT NULL`,
    })
    .from(pushDelivery)
    .innerJoin(notification, eq(notification.id, pushDelivery.notificationId))
    .leftJoin(comment, eq(comment.id, notification.commentId))
    .where(
      or(
        ...deliveries.map(({ subscriptionId, eventSeq }) =>
          and(
            eq(
              pushDelivery.subscriptionId,
              subscriptionId as PushSubscriptionId,
            ),
            eq(pushDelivery.eventSeq, eventSeq),
          ),
        ),
      ),
    );
  if (rows.length === 0) return new Map();
  const readers = new Map<ActorId, User | null>();
  const visible = new Map<ActorId, Set<TaskId>>();
  for (const [userId, own] of Map.groupBy(rows, ({ userId }) => userId)) {
    const reader = await findUser(db, userId);
    readers.set(userId, reader);
    if (reader && reader.deactivatedAt === null) {
      visible.set(
        userId,
        await visibleTasksOf(
          db,
          reader,
          own.map(({ taskId }) => taskId),
        ),
      );
    }
  }
  const [events, tasks, writers] = await Promise.all([
    db
      .select()
      .from(event)
      .where(
        inArray(
          event.seq,
          rows.map(({ eventSeq }) => eventSeq),
        ),
      ),
    summaries(
      db,
      rows.map(({ taskId }) => taskId),
    ),
    actorRefs(
      db,
      rows.map(({ actorId }) => actorId),
    ),
  ]);
  const eventsBySeq = new Map(events.map((row) => [row.seq, toEvent(row)]));
  const pushOf = (row: (typeof rows)[number]): NotificationPush => {
    const drop = (reason: PushDropReason) =>
      ({ kind: "drop", reason }) as const;
    if (row.read) return drop("notification-read");
    if (row.archived) return drop("notification-archived");
    const reader = readers.get(row.userId);
    if (!reader || reader.deactivatedAt !== null) {
      return drop("user-deactivated");
    }
    const shown = tasks.get(row.taskId);
    if (!shown || !visible.get(row.userId)?.has(row.taskId)) {
      return drop("task-not-visible");
    }
    const source = eventsBySeq.get(row.eventSeq);
    if (!source) return drop("event-pruned");
    const taskUrl = new URL(`/tasks/${shown.identifier}`, publicUrl).href;
    const content = notificationContent({
      type: row.type,
      event: source,
      writer:
        (row.actorId && writers.get(row.actorId)?.displayName) ?? systemWriter,
      task: { identifier: shown.identifier, title: shown.title },
      taskUrl,
    });
    if (!content) return drop("nothing-to-send");
    return {
      kind: "send",
      payload: {
        notificationId: row.notificationId,
        title: `${shown.identifier} ${shown.title}`,
        body: bodyOf(content, row.commentDeleted),
        url: taskUrl,
        tag: row.taskId,
      },
    };
  };
  return new Map(rows.map((row) => [pushDeliveryKey(row), pushOf(row)]));
}

function outcomeOf(result: PostResult): Outcome {
  if (result.kind === "failed") {
    return {
      kind: "failed",
      status: null,
      error: result.error,
      retryAfterSeconds: null,
    };
  }
  const { status } = result;
  if (status >= 200 && status < 300) return { kind: "succeeded", status };
  if (status === 404 || status === 410) return { kind: "gone", status };
  if (status === 413) {
    return { kind: "rejected", status, error: "payload-too-large" };
  }
  return {
    kind: "failed",
    status,
    error: null,
    retryAfterSeconds: status === 429 ? result.retryAfterSeconds : null,
  };
}

export async function sendPush(
  { publicUrl, egressAllow }: { publicUrl: URL; egressAllow: EgressAllowList },
  vapid: VapidKeys,
  target: PushTarget,
  payload: PushPayload,
  timeoutMs: number,
): Promise<Outcome> {
  const body = encryptPayload(
    Buffer.from(pushPayloadJson(payload)),
    target.keys,
  );
  const result = await httpPost(
    target.endpoint,
    {
      ttl: String(timeToLiveSeconds),
      urgency: "high",
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      authorization: vapidAuthorization(
        vapid,
        target.endpoint,
        publicUrl,
        new Date(),
      ),
    },
    body,
    egressAllow,
    timeoutMs,
  );
  return outcomeOf(result);
}
