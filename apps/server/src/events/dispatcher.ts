import type { DisabledReason } from "@resolay/schema";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type pg from "pg";
import { Webhook } from "standardwebhooks";
import type { Database, Queryable } from "../db/client.ts";
import {
  appUser,
  event,
  webhookDelivery,
  webhookSubscription,
} from "../db/schema.ts";
import { readWorkspace } from "../db/workspace.ts";
import { open, type SecretKey } from "../secret-box.ts";
import type { EgressAllowList } from "./egress.ts";
import { postJson } from "./http-post.ts";
import {
  eventsChannel,
  newEvent,
  systemActor,
  toEvent,
  transactWithEvents,
} from "./log.ts";
import { subscriptionMatches, type Viewer } from "./matching.ts";

export const retryDelaysSeconds = [
  5, 300, 1800, 7200, 18000, 36000, 50400, 72000, 86400,
] as const;
export const maxAttempts = retryDelaysSeconds.length + 1;
export const retryJitter = 0.2;
const retryAfterStatuses = new Set([429, 502, 504]);
export const maxInFlightPerSubscription = 4;
export const deliveryTimeoutMs = 15_000;
const claimLeaseSeconds = 60;
export const pollIntervalMs = 5_000;
const pruneIntervalMs = 60 * 60 * 1000;
const fanOutBatch = 500;
const sendBatch = 100;
const secretOverlapHours = 24;

export type DispatcherDependencies = {
  db: Database;
  secretKey: SecretKey;
  egressAllow: EgressAllowList;
  random: () => number;
};

export function nextAttemptDelaySeconds(
  attemptsMade: number,
  random: () => number,
): number | null {
  const base = retryDelaysSeconds[attemptsMade - 1];
  if (base === undefined) return null;
  return base * (1 - retryJitter + 2 * retryJitter * random());
}

export async function ownerViewer(
  db: Queryable,
  ownerId: string,
): Promise<Viewer> {
  const [owner] = await db
    .select({ role: appUser.role })
    .from(appUser)
    .where(eq(appUser.actorId, ownerId));
  return {
    id: ownerId,
    isAdmin: owner?.role === "admin",
    projectIds: new Set(),
  };
}

export async function fanOut(db: Database): Promise<number> {
  const subscriptions = await db
    .select({ id: webhookSubscription.id })
    .from(webhookSubscription)
    .where(isNull(webhookSubscription.disabledReason));
  let inserted = 0;
  for (const { id } of subscriptions) {
    inserted += await fanOutOne(db, id);
  }
  return inserted;
}

async function fanOutOne(
  db: Database,
  subscriptionId: string,
): Promise<number> {
  return db.transaction(async (tx) => {
    const [subscription] = await tx
      .select({
        id: webhookSubscription.id,
        ownerId: webhookSubscription.ownerId,
        filter: webhookSubscription.filter,
        fanoutSeq: webhookSubscription.fanoutSeq,
        lastMatchedSeq: webhookSubscription.lastMatchedSeq,
      })
      .from(webhookSubscription)
      .where(
        and(
          eq(webhookSubscription.id, subscriptionId),
          isNull(webhookSubscription.disabledReason),
        ),
      )
      .for("update", { skipLocked: true });
    if (!subscription) return 0;
    const events = await tx
      .select()
      .from(event)
      .where(gt(event.seq, subscription.fanoutSeq))
      .orderBy(asc(event.seq))
      .limit(fanOutBatch);
    const [first] = events;
    if (!first) return 0;
    const owner = await ownerViewer(tx, subscription.ownerId);
    const skippedPrunedEvents = first.seq > subscription.fanoutSeq + 1;
    let lastMatched = skippedPrunedEvents ? null : subscription.lastMatchedSeq;
    let lastRead = first.seq;
    const deliveries: { eventSeq: number; prevSeq: number | null }[] = [];
    for (const row of events) {
      lastRead = row.seq;
      const matchable = {
        type: row.type,
        subject: { type: row.subjectType, id: row.subjectId },
        projectId: row.projectId,
      };
      if (subscriptionMatches({ ...subscription, owner }, matchable)) {
        deliveries.push({ eventSeq: row.seq, prevSeq: lastMatched });
        lastMatched = row.seq;
      }
    }
    if (deliveries.length > 0) {
      await tx
        .insert(webhookDelivery)
        .values(deliveries.map((d) => ({ ...d, subscriptionId })))
        .onConflictDoNothing();
    }
    await tx
      .update(webhookSubscription)
      .set({
        fanoutSeq: lastRead,
        lastMatchedSeq: lastMatched,
      })
      .where(eq(webhookSubscription.id, subscriptionId));
    return deliveries.length;
  });
}

type ClaimedDelivery = {
  subscription_id: string;
  event_seq: string;
  prev_seq: string | null;
  attempt: number;
};

async function claimDue(
  db: Database,
  limit: number,
): Promise<ClaimedDelivery[]> {
  const result = await db.execute<ClaimedDelivery>(sql`
    WITH locked AS (
      SELECT d.subscription_id, d.event_seq
      FROM ${webhookDelivery} d
      JOIN ${webhookSubscription} s ON s.id = d.subscription_id
      WHERE d.state = 'pending' AND d.next_attempt_at <= now() AND s.disabled_reason IS NULL
      ORDER BY d.next_attempt_at, d.event_seq
      LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED
    ), ranked AS (
      SELECT subscription_id, event_seq,
        row_number() OVER (PARTITION BY subscription_id ORDER BY event_seq) AS rank
      FROM locked
    )
    UPDATE ${webhookDelivery} d
    SET next_attempt_at = now() + make_interval(secs => ${claimLeaseSeconds})
    FROM ranked
    WHERE d.subscription_id = ranked.subscription_id AND d.event_seq = ranked.event_seq
      AND ranked.rank <= ${maxInFlightPerSubscription}
    RETURNING d.subscription_id, d.event_seq, d.prev_seq, d.attempt`);
  return result.rows;
}

type Outcome =
  | { kind: "succeeded"; status: number }
  | { kind: "gone"; status: number }
  | { kind: "pruned" }
  | {
      kind: "failed";
      status: number | null;
      error: string | null;
      retryAfterSeconds: number | null;
    };

export async function sendDue(deps: DispatcherDependencies): Promise<number> {
  const claimed = await claimDue(deps.db, sendBatch);
  await Promise.all(claimed.map((delivery) => sendOne(deps, delivery)));
  return claimed.length;
}

async function sendOne(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
): Promise<void> {
  const { db } = deps;
  const eventSeq = Number(delivery.event_seq);
  const [row] = await db.select().from(event).where(eq(event.seq, eventSeq));
  const [subscription] = await db
    .select()
    .from(webhookSubscription)
    .where(eq(webhookSubscription.id, delivery.subscription_id));
  if (!subscription) return;
  const attempt = delivery.attempt + 1;
  if (!row) {
    await record(deps, delivery, attempt, { kind: "pruned" });
    return;
  }
  const body = JSON.stringify(toEvent(row));
  const sentAt = new Date();
  const signatures = [subscription.signingSecret, subscription.previousSecret]
    .filter((sealed) => sealed !== null)
    .map((sealed) => new Webhook(open(deps.secretKey, sealed)))
    .map((signer) => signer.sign(row.id, sentAt, body));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "Resolay-Webhooks/1",
    "webhook-id": row.id,
    "webhook-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
    "webhook-signature": signatures.join(" "),
    "resolay-event-type": row.type,
    "resolay-event-seq": String(row.seq),
    "resolay-delivery-attempt": String(attempt),
    ...(delivery.prev_seq === null
      ? {}
      : { "resolay-prev-seq": delivery.prev_seq }),
  };
  const result = await postJson(
    new URL(subscription.url),
    headers,
    body,
    deps.egressAllow,
    deliveryTimeoutMs,
  );
  const outcome: Outcome =
    result.kind === "failed"
      ? {
          kind: "failed",
          status: null,
          error: result.error,
          retryAfterSeconds: null,
        }
      : result.status >= 200 && result.status < 300
        ? { kind: "succeeded", status: result.status }
        : result.status === 410
          ? { kind: "gone", status: result.status }
          : {
              kind: "failed",
              status: result.status,
              error: null,
              retryAfterSeconds: retryAfterStatuses.has(result.status)
                ? result.retryAfterSeconds
                : null,
            };
  await record(deps, delivery, attempt, outcome);
}

async function record(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
  attempt: number,
  outcome: Outcome,
): Promise<void> {
  const key = and(
    eq(webhookDelivery.subscriptionId, delivery.subscription_id),
    eq(webhookDelivery.eventSeq, Number(delivery.event_seq)),
  );
  if (outcome.kind === "succeeded") {
    await deps.db
      .update(webhookDelivery)
      .set({
        state: "succeeded",
        attempt,
        lastStatus: outcome.status,
        lastError: null,
      })
      .where(key);
    return;
  }
  const delay =
    outcome.kind === "failed"
      ? nextAttemptDelaySeconds(attempt, deps.random)
      : null;
  if (delay !== null && outcome.kind === "failed") {
    const wait = Math.max(delay, outcome.retryAfterSeconds ?? 0);
    await deps.db
      .update(webhookDelivery)
      .set({
        attempt,
        lastStatus: outcome.status,
        lastError: outcome.error,
        nextAttemptAt: sql`now() + make_interval(secs => ${wait})`,
      })
      .where(key);
    return;
  }
  const reasonByOutcome: Record<typeof outcome.kind, DisabledReason | null> = {
    gone: "gone",
    failed: "failing",
    pruned: null,
  };
  const reason = reasonByOutcome[outcome.kind];
  await transactWithEvents(deps.db, async (tx) => {
    await tx
      .update(webhookDelivery)
      .set({
        state: "dead",
        attempt,
        lastStatus: "status" in outcome ? outcome.status : null,
        lastError:
          outcome.kind === "failed"
            ? outcome.error
            : outcome.kind === "pruned"
              ? "event-pruned"
              : null,
      })
      .where(key);
    if (reason === null) return { result: undefined, events: [] };
    const [disabled] = await tx
      .update(webhookSubscription)
      .set({ disabledReason: reason })
      .where(
        and(
          eq(webhookSubscription.id, delivery.subscription_id),
          isNull(webhookSubscription.disabledReason),
        ),
      )
      .returning({
        id: webhookSubscription.id,
        ownerId: webhookSubscription.ownerId,
      });
    if (!disabled) return { result: undefined, events: [] };
    return {
      result: undefined,
      events: [
        newEvent(
          "webhook.disabled",
          await systemActor(tx),
          { type: "webhook", id: disabled.id },
          {
            object: {
              id: disabled.id,
              ownerId: disabled.ownerId,
              disabledReason: reason,
            },
          },
        ),
      ],
    };
  });
}

export async function pruneExpired(db: Database): Promise<void> {
  const workspace = await readWorkspace(db);
  if (!workspace) return;
  await db
    .delete(event)
    .where(
      sql`${event.occurredAt} < now() - make_interval(days => ${workspace.settings.eventRetentionDays})`,
    );
  await db
    .update(webhookSubscription)
    .set({ previousSecret: null })
    .where(
      sql`${webhookSubscription.previousSecret} IS NOT NULL AND ${webhookSubscription.secretRotatedAt} < now() - make_interval(hours => ${secretOverlapHours})`,
    );
}

export async function dispatchOnce(
  deps: DispatcherDependencies,
): Promise<void> {
  await fanOut(deps.db);
  while ((await sendDue(deps)) > 0) {
    await fanOut(deps.db);
  }
}

export async function startDispatcher(
  pool: pg.Pool,
  deps: DispatcherDependencies,
): Promise<() => Promise<void>> {
  const listener = await pool.connect();
  let wake: () => void = () => {};
  listener.on("notification", () => wake());
  await listener.query(`LISTEN ${eventsChannel}`);
  let running = true;
  let lastPrune = 0;
  const loop = (async () => {
    while (running) {
      try {
        if (Date.now() - lastPrune > pruneIntervalMs) {
          await pruneExpired(deps.db);
          lastPrune = Date.now();
        }
        await dispatchOnce(deps);
      } catch (error) {
        process.stderr.write(`dispatcher: ${String(error)}\n`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return async () => {
    running = false;
    wake();
    await loop;
    listener.release();
  };
}
