import {
  ChatIntegrationId,
  type DeliveryState,
  type DisabledReason,
} from "@resolay/schema";
import { and, asc, eq, gt, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { Webhook } from "standardwebhooks";
import { chatNoticeOf } from "../chat/notice.ts";
import {
  type ChatOutcome,
  type ChatResponse,
  chatTargets,
} from "../chat/targets.ts";
import type { Database, Queryable, Transaction } from "../db/client.ts";
import {
  actor,
  chatDelivery,
  chatIntegration,
  event,
  webhookDelivery,
  webhookSubscription,
} from "../db/schema.ts";
import { readWorkspace } from "../db/workspace.ts";
import { open, type SecretKey } from "../secret-box.ts";
import type { EgressAllowList } from "./egress.ts";
import { type PostResult, postJson } from "./http-post.ts";
import {
  type EventRow,
  eventsChannel,
  type NewEvent,
  newEvent,
  systemActor,
  toEvent,
  transactWithEvents,
} from "./log.ts";
import {
  chatMatchableColumns,
  chatScopeMatches,
  matchableColumns,
  shownTo,
  subscriptionMatches,
} from "./matching.ts";
import { viewerOf } from "./viewer.ts";

export const retryDelaysSeconds = [
  5, 300, 1800, 7200, 18000, 36000, 50400, 72000, 86400,
] as const;
export const maxAttempts = retryDelaysSeconds.length + 1;
export const chatRetryDelaysSeconds = retryDelaysSeconds.slice(0, 3);
export const chatMaxAttempts = chatRetryDelaysSeconds.length + 1;
export const retryJitter = 0.2;
const retryAfterStatuses = new Set([429, 502, 504]);
export const maxInFlightPerReceiver = 4;
export const deliveryTimeoutMs = 15_000;
const claimLeaseSeconds = 60;
export const pollIntervalMs = 5_000;
const pruneIntervalMs = 60 * 60 * 1000;
const fanOutBatch = 500;
const sendBatch = 100;
const secretOverlapHours = 24;
const chatUserAgent = "Resolay-Chat/1";

export type DispatcherDependencies = {
  db: Database;
  publicUrl: URL;
  secretKey: SecretKey;
  egressAllow: EgressAllowList;
  random: () => number;
};

export function nextAttemptDelaySeconds(
  attemptsMade: number,
  random: () => number,
  delays: readonly number[] = retryDelaysSeconds,
): number | null {
  const base = delays[attemptsMade - 1];
  if (base === undefined) return null;
  return base * (1 - retryJitter + 2 * retryJitter * random());
}

type ClaimedDelivery = {
  owner_id: string;
  event_seq: string;
  prev_seq: string | null;
  attempt: number;
};

type Outcome =
  | { kind: "succeeded"; status: number }
  | { kind: "gone"; status: number }
  | { kind: "dropped"; error: string }
  | {
      kind: "failed";
      status: number | null;
      error: string | null;
      retryAfterSeconds: number | null;
    };

type DeliveryColumns = {
  state?: DeliveryState;
  attempt: number;
  lastStatus?: number | null;
  lastError?: string | null;
  nextAttemptAt?: SQL;
};

type Queue = {
  deliveries: PgTable;
  ownerColumn: SQL;
  prevSeqColumn: SQL;
  sendable: SQL;
  retryDelays: readonly number[];
  sendingOwnerIds: (db: Database) => Promise<string[]>;
  fanOutOne: (db: Database, ownerId: string) => Promise<number>;
  send: (
    deps: DispatcherDependencies,
    delivery: ClaimedDelivery,
    row: EventRow | undefined,
  ) => Promise<void>;
  deliveryKey: (ownerId: string, eventSeq: number) => SQL;
  setDelivery: (
    db: Queryable,
    key: SQL,
    values: DeliveryColumns,
  ) => Promise<unknown>;
  disable: (
    tx: Transaction,
    ownerId: string,
    reason: DisabledReason,
  ) => Promise<NewEvent[]>;
  pruneFinished: (db: Database) => Promise<unknown>;
};

function integrationIs(id: string): SQL {
  return eq(chatIntegration.id, ChatIntegrationId.parse(id));
}

const webhookQueue: Queue = {
  deliveries: webhookDelivery,
  ownerColumn: sql.raw("subscription_id"),
  prevSeqColumn: sql.raw("d.prev_seq"),
  sendable: sql`
    JOIN ${webhookSubscription} s ON s.id = d.subscription_id
    JOIN ${actor} owner ON owner.id = s.owner_id
    WHERE s.disabled_reason IS NULL AND owner.deactivated_at IS NULL`,
  retryDelays: retryDelaysSeconds,
  sendingOwnerIds: async (db) =>
    (
      await db
        .select({ id: webhookSubscription.id })
        .from(webhookSubscription)
        .where(isNull(webhookSubscription.disabledReason))
    ).map(({ id }) => id),
  fanOutOne: fanOutSubscription,
  send: sendWebhook,
  deliveryKey: (ownerId, eventSeq) =>
    and(
      eq(webhookDelivery.subscriptionId, ownerId),
      eq(webhookDelivery.eventSeq, eventSeq),
    ) as SQL,
  setDelivery: (db, key, values) =>
    db.update(webhookDelivery).set(values).where(key),
  disable: async (tx, ownerId, reason) => {
    const [disabled] = await tx
      .update(webhookSubscription)
      .set({ disabledReason: reason })
      .where(
        and(
          eq(webhookSubscription.id, ownerId),
          isNull(webhookSubscription.disabledReason),
        ),
      )
      .returning({
        id: webhookSubscription.id,
        ownerId: webhookSubscription.ownerId,
      });
    if (!disabled) return [];
    return [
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
    ];
  },
  pruneFinished: (db) =>
    db
      .delete(webhookDelivery)
      .where(
        sql`${webhookDelivery.state} <> 'pending' AND NOT EXISTS (SELECT 1 FROM ${event} WHERE ${event.seq} = ${webhookDelivery.eventSeq})`,
      ),
};

const chatQueue: Queue = {
  deliveries: chatDelivery,
  ownerColumn: sql.raw("integration_id"),
  prevSeqColumn: sql.raw("NULL"),
  sendable: sql`
    JOIN ${chatIntegration} i ON i.id = d.integration_id
    LEFT JOIN ${actor} recipient ON recipient.id = i.user_id
    WHERE i.disabled_reason IS NULL
      AND (i.user_id IS NULL OR recipient.deactivated_at IS NULL)`,
  retryDelays: chatRetryDelaysSeconds,
  sendingOwnerIds: async (db) =>
    (
      await db
        .select({ id: chatIntegration.id })
        .from(chatIntegration)
        .where(isNull(chatIntegration.disabledReason))
    ).map(({ id }) => id),
  fanOutOne: fanOutChatIntegration,
  send: sendChatNotice,
  deliveryKey: (ownerId, eventSeq) =>
    and(
      eq(chatDelivery.integrationId, ownerId),
      eq(chatDelivery.eventSeq, eventSeq),
    ) as SQL,
  setDelivery: (db, key, values) =>
    db.update(chatDelivery).set(values).where(key),
  disable: async (tx, ownerId, reason) => {
    await tx
      .update(chatIntegration)
      .set({ disabledReason: reason })
      .where(
        and(integrationIs(ownerId), isNull(chatIntegration.disabledReason)),
      );
    return [];
  },
  pruneFinished: (db) =>
    db
      .delete(chatDelivery)
      .where(
        sql`${chatDelivery.state} <> 'pending' AND NOT EXISTS (SELECT 1 FROM ${event} WHERE ${event.seq} = ${chatDelivery.eventSeq})`,
      ),
};

const queues = [webhookQueue, chatQueue];

export async function fanOut(db: Database): Promise<number> {
  let inserted = 0;
  for (const queue of queues) {
    for (const ownerId of await queue.sendingOwnerIds(db)) {
      inserted += await queue.fanOutOne(db, ownerId);
    }
  }
  return inserted;
}

async function fanOutSubscription(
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
      .select(matchableColumns)
      .from(event)
      .where(gt(event.seq, subscription.fanoutSeq))
      .orderBy(asc(event.seq))
      .limit(fanOutBatch);
    const [first] = events;
    if (!first) return 0;
    const matchable = {
      id: subscription.id,
      filter: subscription.filter,
      owner: await viewerOf(tx, subscription.ownerId),
    };
    const skippedPrunedEvents = first.seq > subscription.fanoutSeq + 1;
    let lastMatched = skippedPrunedEvents ? null : subscription.lastMatchedSeq;
    let lastRead = first.seq;
    const deliveries: { eventSeq: number; prevSeq: number | null }[] = [];
    for (const row of events) {
      lastRead = row.seq;
      if (subscriptionMatches(matchable, row)) {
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

async function fanOutChatIntegration(
  db: Database,
  integrationId: string,
): Promise<number> {
  return db.transaction(async (tx) => {
    const [integration] = await tx
      .select({
        projectId: chatIntegration.projectId,
        types: chatIntegration.types,
        userId: chatIntegration.userId,
        mentions: chatIntegration.mentions,
        fanoutSeq: chatIntegration.fanoutSeq,
      })
      .from(chatIntegration)
      .where(
        and(
          integrationIs(integrationId),
          isNull(chatIntegration.disabledReason),
        ),
      )
      .for("update", { skipLocked: true });
    if (!integration) return 0;
    const events = await tx
      .select(chatMatchableColumns)
      .from(event)
      .where(gt(event.seq, integration.fanoutSeq))
      .orderBy(asc(event.seq))
      .limit(fanOutBatch);
    const lastRead = events.at(-1);
    if (!lastRead) return 0;
    const recipient =
      integration.userId === null
        ? null
        : await viewerOf(tx, integration.userId);
    const posted = events.filter((row) =>
      chatScopeMatches(integration, recipient, row),
    );
    if (posted.length > 0) {
      await tx
        .insert(chatDelivery)
        .values(posted.map((row) => ({ integrationId, eventSeq: row.seq })))
        .onConflictDoNothing();
    }
    await tx
      .update(chatIntegration)
      .set({ fanoutSeq: lastRead.seq })
      .where(integrationIs(integrationId));
    return posted.length;
  });
}

async function claimDue(
  db: Database,
  queue: Queue,
  limit: number,
): Promise<ClaimedDelivery[]> {
  const owner = queue.ownerColumn;
  const result = await db.execute<ClaimedDelivery>(sql`
    WITH ranked AS (
      SELECT d.${owner} AS owner_id, d.event_seq, d.next_attempt_at,
        row_number() OVER (PARTITION BY d.${owner} ORDER BY d.event_seq) AS rank
      FROM ${queue.deliveries} d ${queue.sendable}
        AND d.state = 'pending' AND d.next_attempt_at <= now()
    ), chosen AS (
      SELECT d.${owner} AS owner_id, d.event_seq
      FROM ${queue.deliveries} d
      JOIN ranked r ON r.owner_id = d.${owner} AND r.event_seq = d.event_seq
      WHERE r.rank <= ${maxInFlightPerReceiver}
      ORDER BY r.next_attempt_at, r.event_seq
      LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE ${queue.deliveries} d
    SET next_attempt_at = now() + make_interval(secs => ${claimLeaseSeconds})
    FROM chosen
    WHERE d.${owner} = chosen.owner_id AND d.event_seq = chosen.event_seq
      AND d.state = 'pending' AND d.next_attempt_at <= now()
    RETURNING d.${owner} AS owner_id, d.event_seq,
      ${queue.prevSeqColumn} AS prev_seq, d.attempt`);
  return result.rows;
}

export async function sendDue(deps: DispatcherDependencies): Promise<number> {
  let claimed = 0;
  for (const queue of queues) claimed += await sendDueOf(deps, queue);
  return claimed;
}

async function sendDueOf(
  deps: DispatcherDependencies,
  queue: Queue,
): Promise<number> {
  const claimed = await claimDue(deps.db, queue, sendBatch);
  if (claimed.length === 0) return 0;
  const seqs = new Set(claimed.map((delivery) => Number(delivery.event_seq)));
  const eventBySeq = deps.db
    .select()
    .from(event)
    .where(inArray(event.seq, [...seqs]))
    .then((rows) => new Map(rows.map((row) => [row.seq, row])));
  await Promise.all(
    claimed.map((delivery) =>
      eventBySeq
        .then((events) =>
          queue.send(deps, delivery, events.get(Number(delivery.event_seq))),
        )
        .catch((error: unknown) =>
          record(deps, queue, delivery, delivery.attempt + 1, {
            kind: "failed",
            status: null,
            error: `dispatcher: ${String(error)}`,
            retryAfterSeconds: null,
          }),
        ),
    ),
  );
  return claimed.length;
}

async function sendWebhook(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
  row: EventRow | undefined,
): Promise<void> {
  const { db } = deps;
  const [subscription] = await db
    .select()
    .from(webhookSubscription)
    .where(eq(webhookSubscription.id, delivery.owner_id));
  if (!subscription) return;
  const attempt = delivery.attempt + 1;
  if (!row) {
    await record(deps, webhookQueue, delivery, attempt, {
      kind: "dropped",
      error: "event-pruned",
    });
    return;
  }
  const body = JSON.stringify(
    shownTo(await viewerOf(db, subscription.ownerId), toEvent(row)),
  );
  const sentAt = new Date();
  const previousStillSigns =
    subscription.secretRotatedAt !== null &&
    sentAt.getTime() - subscription.secretRotatedAt.getTime() <
      secretOverlapHours * 60 * 60 * 1000;
  const signatures = [
    subscription.signingSecret,
    previousStillSigns ? subscription.previousSecret : null,
  ]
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
  await record(deps, webhookQueue, delivery, attempt, outcome);
}

function chatOutcome(
  result: PostResult,
  classify: (response: ChatResponse) => ChatOutcome,
): Outcome {
  if (result.kind === "failed") {
    return {
      kind: "failed",
      status: null,
      error: result.error,
      retryAfterSeconds: null,
    };
  }
  const outcome = classify(result);
  switch (outcome.kind) {
    case "delivered":
      return { kind: "succeeded", status: result.status };
    case "gone":
      return { kind: "gone", status: result.status };
    case "failed":
      return {
        kind: "failed",
        status: result.status,
        error: null,
        retryAfterSeconds: outcome.retryAfterSeconds,
      };
  }
}

async function sendChatNotice(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
  row: EventRow | undefined,
): Promise<void> {
  const { db } = deps;
  const [integration] = await db
    .select()
    .from(chatIntegration)
    .where(integrationIs(delivery.owner_id));
  if (!integration) return;
  const attempt = delivery.attempt + 1;
  const notice = row ? await chatNoticeOf(db, deps.publicUrl, row) : null;
  if (!notice) {
    await record(deps, chatQueue, delivery, attempt, {
      kind: "dropped",
      error: row ? "event-not-postable" : "event-pruned",
    });
    return;
  }
  const target = chatTargets[integration.target];
  const result = await postJson(
    new URL(open(deps.secretKey, integration.url)),
    { "content-type": "application/json", "user-agent": chatUserAgent },
    JSON.stringify(target.message(notice)),
    deps.egressAllow,
    deliveryTimeoutMs,
  );
  await record(
    deps,
    chatQueue,
    delivery,
    attempt,
    chatOutcome(result, target.outcomeOf),
  );
}

async function record(
  deps: DispatcherDependencies,
  queue: Queue,
  delivery: ClaimedDelivery,
  attempt: number,
  outcome: Outcome,
): Promise<void> {
  const key = queue.deliveryKey(delivery.owner_id, Number(delivery.event_seq));
  if (outcome.kind === "succeeded") {
    await queue.setDelivery(deps.db, key, {
      state: "succeeded",
      attempt,
      lastStatus: outcome.status,
      lastError: null,
    });
    return;
  }
  if (outcome.kind === "failed") {
    const delay = nextAttemptDelaySeconds(
      attempt,
      deps.random,
      queue.retryDelays,
    );
    if (delay !== null) {
      const wait = Math.max(
        delay,
        Math.min(
          outcome.retryAfterSeconds ?? 0,
          Math.max(...queue.retryDelays),
        ),
      );
      await queue.setDelivery(deps.db, key, {
        attempt,
        lastStatus: outcome.status,
        lastError: outcome.error,
        nextAttemptAt: sql`now() + make_interval(secs => ${wait})`,
      });
      return;
    }
  }
  const reasonByOutcome: Record<typeof outcome.kind, DisabledReason | null> = {
    gone: "gone",
    failed: "failing",
    dropped: null,
  };
  const reason = reasonByOutcome[outcome.kind];
  await transactWithEvents(deps.db, async (tx) => {
    await queue.setDelivery(tx, key, {
      state: "dead",
      attempt,
      lastStatus: "status" in outcome ? outcome.status : null,
      lastError: "error" in outcome ? outcome.error : null,
    });
    if (reason === null) return { result: undefined, events: [] };
    return {
      result: undefined,
      events: await queue.disable(tx, delivery.owner_id, reason),
    };
  });
}

export async function pruneExpired(db: Database): Promise<void> {
  const workspace = await readWorkspace(db);
  if (!workspace) return;
  await db.delete(event).where(
    sql`${event.seq} <= (SELECT max(${event.seq}) FROM ${event}
          WHERE ${event.occurredAt} < now() - make_interval(days => ${workspace.settings.eventRetentionDays}))`,
  );
  for (const queue of queues) await queue.pruneFinished(db);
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
  let notified = false;
  let wake = () => {
    notified = true;
  };
  let listener: pg.PoolClient | null = null;
  const listen = async () => {
    try {
      const client = await pool.connect();
      client.on("notification", () => wake());
      client.on("error", (error) => {
        process.stderr.write(`dispatcher listener: ${String(error)}\n`);
        if (listener === client) listener = null;
        client.release(error);
      });
      await client.query(`LISTEN ${eventsChannel}`);
      listener = client;
    } catch (error) {
      process.stderr.write(`dispatcher listener: ${String(error)}\n`);
    }
  };
  await listen();
  let running = true;
  let lastPrune = 0;
  const loop = (async () => {
    while (running) {
      notified = false;
      try {
        if (!listener) await listen();
        if (Date.now() - lastPrune > pruneIntervalMs) {
          await pruneExpired(deps.db);
          lastPrune = Date.now();
        }
        await dispatchOnce(deps);
      } catch (error) {
        process.stderr.write(`dispatcher: ${String(error)}\n`);
      }
      if (notified || !running) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollIntervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = () => {
        notified = true;
      };
    }
  })();
  return async () => {
    running = false;
    wake();
    await loop;
    listener?.release();
  };
}
