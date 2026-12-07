import type {
  ActorId,
  CreatePushSubscription,
  PushSubscription,
} from "@resolay/schema";
import { and, eq, gt, or, sql } from "drizzle-orm";
import { sameHash } from "../auth/secrets.ts";
import { type Database, one, type Transaction } from "../db/client.ts";
import {
  pushSubscription,
  pushTest,
  pushTestRequest,
  webSession,
} from "../db/schema.ts";
import { limitedForSeconds } from "../db/sliding-window.ts";
import { keyedHash, open, type SecretKey, seal } from "../secret-box.ts";
import type { PushKeys } from "./encryption.ts";
import { readVapidKeys } from "./vapid.ts";

export const testRequestsPerWindow = 3;
export const testRequestWindowMinutes = 1;

const endpointKeyPurpose = "resolay push endpoint";

export function endpointHashOf(secretKey: SecretKey, endpoint: string): Buffer {
  return keyedHash(secretKey, endpointKeyPurpose, endpoint);
}

export type StoredPushSubscription = typeof pushSubscription.$inferSelect;

export function toPushSubscription(
  row: Pick<
    StoredPushSubscription,
    "id" | "channel" | "endpointHint" | "createdAt" | "sessionIdHash"
  >,
  callerSessionIdHash: Buffer | null,
): PushSubscription {
  return {
    id: row.id,
    channel: row.channel,
    endpointHint: row.endpointHint,
    createdAt: row.createdAt.toISOString(),
    current:
      callerSessionIdHash !== null &&
      sameHash(row.sessionIdHash, callerSessionIdHash),
  };
}

export function openPushKeys(secretKey: SecretKey, sealed: Buffer): PushKeys {
  const { p256dh, auth } = JSON.parse(open(secretKey, sealed)) as PushKeys;
  return { p256dh, auth };
}

export type PushSubscriber = { userId: ActorId; sessionIdHash: Buffer };

export type Registration =
  | { kind: "vapid-key-changed" }
  | { kind: "session-ended" }
  | { kind: "unchanged" | "registered"; row: StoredPushSubscription };

export async function registerPushSubscription(
  tx: Transaction,
  secretKey: SecretKey,
  subscriber: PushSubscriber,
  request: CreatePushSubscription,
): Promise<Registration> {
  const vapid = await readVapidKeys(tx, secretKey, "share");
  if (vapid?.publicKey !== request.vapidPublicKey) {
    return { kind: "vapid-key-changed" };
  }
  const [session] = await tx
    .select({ idHash: webSession.idHash })
    .from(webSession)
    .where(
      and(
        eq(webSession.idHash, subscriber.sessionIdHash),
        gt(webSession.expiresAt, sql`now()`),
      ),
    )
    .for("no key update");
  if (!session) return { kind: "session-ended" };
  const endpointHash = endpointHashOf(secretKey, request.endpoint);
  const [own] = await tx
    .select()
    .from(pushSubscription)
    .where(eq(pushSubscription.sessionIdHash, subscriber.sessionIdHash));
  if (
    own &&
    sameHash(own.endpointHash, endpointHash) &&
    own.channel === request.channel
  ) {
    const stored = openPushKeys(secretKey, own.keys);
    if (
      stored.p256dh === request.keys.p256dh &&
      stored.auth === request.keys.auth
    ) {
      return { kind: "unchanged", row: own };
    }
  }
  await tx
    .delete(pushSubscription)
    .where(
      or(
        eq(pushSubscription.endpointHash, endpointHash),
        eq(pushSubscription.sessionIdHash, subscriber.sessionIdHash),
      ),
    );
  const keys: PushKeys = {
    p256dh: request.keys.p256dh,
    auth: request.keys.auth,
  };
  const row = one(
    await tx
      .insert(pushSubscription)
      .values({
        userId: subscriber.userId,
        sessionIdHash: subscriber.sessionIdHash,
        channel: request.channel,
        endpoint: seal(secretKey, request.endpoint),
        endpointHash,
        keys: seal(secretKey, JSON.stringify(keys)),
        endpointHint: new URL(request.endpoint).host,
      })
      .returning(),
  );
  return { kind: "registered", row };
}

export type TestPushRequest =
  | { kind: "queued" }
  | { kind: "limited"; retryAfterSeconds: number };

export async function queueTestPushes(
  db: Database,
  userId: ActorId,
): Promise<TestPushRequest> {
  return db.transaction(async (tx) => {
    const retryAfterSeconds = await limitedForSeconds(tx, {
      lockKey: `push-test:${userId}`,
      table: pushTestRequest,
      at: pushTestRequest.requestedAt,
      counted: eq(pushTestRequest.userId, userId),
      limit: testRequestsPerWindow,
      minutes: testRequestWindowMinutes,
    });
    if (retryAfterSeconds !== null) {
      return { kind: "limited", retryAfterSeconds };
    }
    await tx.insert(pushTestRequest).values({ userId });
    const subscriptions = await tx
      .select({ subscriptionId: pushSubscription.id })
      .from(pushSubscription)
      .where(eq(pushSubscription.userId, userId))
      .for("key share");
    if (subscriptions.length > 0) {
      await tx.insert(pushTest).values(subscriptions);
    }
    return { kind: "queued" };
  });
}
