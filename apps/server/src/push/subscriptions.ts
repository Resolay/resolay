import type {
  ActorId,
  CreatePushSubscription,
  PushSubscription,
} from "@resolay/schema";
import { and, eq, or, sql } from "drizzle-orm";
import { sameHash } from "../auth/secrets.ts";
import { liveSession } from "../auth/sessions.ts";
import { type Database, one, type Transaction } from "../db/client.ts";
import { lockPushEndpoint } from "../db/locks.ts";
import {
  pushSubscription,
  pushTest,
  pushTestRequest,
  webSession,
} from "../db/schema.ts";
import { limitedForSeconds, withinWindow } from "../db/sliding-window.ts";
import { keyedHash, open, type SecretKey, seal } from "../secret-box.ts";
import type { PushKeys } from "./encryption.ts";
import { readVapidKeys } from "./vapid.ts";

const testRequestsPerWindow = 3;
export const testRequestWindowMinutes = 1;

const endpointKeyPurpose = "resolay push endpoint";

type StoredPushSubscription = typeof pushSubscription.$inferSelect;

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
  return JSON.parse(open(secretKey, sealed));
}

type PushSubscriber = { userId: ActorId; sessionIdHash: Buffer };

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
    .where(and(eq(webSession.idHash, subscriber.sessionIdHash), liveSession))
    .for("no key update");
  if (!session) return { kind: "session-ended" };
  const endpointHash = keyedHash(
    secretKey,
    endpointKeyPurpose,
    request.endpoint,
  );
  await lockPushEndpoint(tx, endpointHash);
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
  const row = one(
    await tx
      .insert(pushSubscription)
      .values({
        userId: subscriber.userId,
        sessionIdHash: subscriber.sessionIdHash,
        channel: request.channel,
        endpoint: seal(secretKey, request.endpoint),
        endpointHash,
        keys: seal(secretKey, JSON.stringify(request.keys)),
        endpointHint: new URL(request.endpoint).host,
      })
      .returning(),
  );
  return { kind: "registered", row };
}

export type TestRequestWindow = {
  limit: number;
  remaining: number;
  resetAt: number;
};

type TestPushRequest = { window: TestRequestWindow } & (
  | { kind: "queued" }
  | { kind: "limited"; retryAfterSeconds: number }
);

async function testRequestWindow(
  tx: Transaction,
  userId: ActorId,
): Promise<TestRequestWindow> {
  const counted = await tx
    .select({
      requests: sql<number>`count(*)::int`,
      resetAt: sql<number>`ceil(extract(epoch FROM max(${pushTestRequest.requestedAt}) + make_interval(mins => ${testRequestWindowMinutes})) * 1000)::double precision`,
    })
    .from(pushTestRequest)
    .where(
      and(
        eq(pushTestRequest.userId, userId),
        withinWindow(pushTestRequest.requestedAt, testRequestWindowMinutes),
      ),
    );
  const { requests, resetAt } = one(counted);
  return {
    limit: testRequestsPerWindow,
    remaining: Math.max(0, testRequestsPerWindow - requests),
    resetAt,
  };
}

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
      return {
        kind: "limited",
        retryAfterSeconds,
        window: await testRequestWindow(tx, userId),
      };
    }
    await tx.insert(pushTestRequest).values({ userId });
    const window = await testRequestWindow(tx, userId);
    const subscriptions = await tx
      .select({ subscriptionId: pushSubscription.id })
      .from(pushSubscription)
      .where(eq(pushSubscription.userId, userId))
      .for("key share");
    if (subscriptions.length > 0) {
      await tx.insert(pushTest).values(subscriptions);
    }
    return { kind: "queued", window };
  });
}
