import { isDeepStrictEqual } from "node:util";
import type {
  ChatIntegrationId,
  ChatTarget,
  DeliveryState,
  DisabledReason,
  PushSubscriptionId,
  TaskId,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  not,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { Webhook } from "standardwebhooks";
import { auditCutoff } from "../auth/audit.ts";
import { forgetKnownBrowsers } from "../auth/known-browsers.ts";
import { pruneOAuthSignIn } from "../auth/oauth/grants.ts";
import { endSessions, liveSession } from "../auth/sessions.ts";
import { connectedLine } from "../chat/content.ts";
import { type ChatNoticeResult, chatNoticeOf } from "../chat/notice.ts";
import { type ChatTargetRules, chatTargets } from "../chat/targets.ts";
import {
  type Database,
  type Queryable,
  type Transaction,
  transactOnWatchedConnection,
} from "../db/client.ts";
import {
  holdEmailConfiguration,
  holdEmailStartup,
  lockChatClaims,
  lockEmailOfPerson,
} from "../db/locks.ts";
import {
  outcomeVisibility,
  outcomeVisibilityOfTeam,
} from "../db/outcome-visibility.ts";
import { queryFailure } from "../db/query-failure.ts";
import {
  actor,
  agent,
  authAudit,
  chatDelivery,
  chatIntegration,
  chatPing,
  connectionEvent,
  event,
  idempotencyKey,
  knownBrowser,
  notification,
  notificationEmail,
  outcomeNotice,
  project,
  pushDelivery,
  pushSubscription,
  pushTest,
  pushTestRequest,
  replayWindow,
  samlAssertion,
  samlRequest,
  ssoFlow,
  webhookDelivery,
  webhookSubscription,
  webSession,
} from "../db/schema.ts";
import { purgeDueTeams } from "../db/team-purge.ts";
import { readWorkspace } from "../db/workspace.ts";
import {
  type Digest,
  digestsOf,
  type EmailDelivery,
  queueEmailDigests,
  sendDigest,
} from "../email/digest.ts";
import {
  type NotificationPush,
  notificationPushesOf,
  type PushTarget,
  pushDeliveryKey,
  pushTargetsOf,
  sendPush,
  testPushPayload,
} from "../push/send.ts";
import { testRequestWindowMinutes } from "../push/subscriptions.ts";
import { readVapidKeys, type VapidKeys } from "../push/vapid.ts";
import { open, openedOrNull, type SecretKey } from "../secret-box.ts";
import { type EgressAllowList, personAsking } from "./egress.ts";
import { httpPost } from "./http-post.ts";
import { fanOutNotifications } from "./inbox.ts";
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
  deliverable,
  deliverableAt,
  matchableColumns,
  shownTo,
  shownToOwnTeam,
  shownWithNeighbours,
  subscriptionMatches,
  type Viewer,
  type VisibleEvent,
  visibleColumns,
  visibleTo,
} from "./matching.ts";
import { messageEventsOf } from "./message-events.ts";
import { matchableOf, publicTeamIds, viewerOf } from "./viewer.ts";

export const retryDelaysSeconds = [
  5, 300, 1800, 7200, 18000, 36000, 50400, 72000, 86400,
] as const;
export const maxAttempts = retryDelaysSeconds.length + 1;
export const chatRetryDelaysSeconds = retryDelaysSeconds.slice(0, 3);
export const chatMaxAttempts = chatRetryDelaysSeconds.length + 1;
export const retryJitter = 0.2;
const rateLimited = 429;
const chatRateLimitDefaultSeconds = 30;
const chatRateLimitMaxAgeMs = 24 * 60 * 60 * 1000;
const retryAfterStatuses = new Set([rateLimited, 502, 504]);
export const maxInFlightPerReceiver = 4;
export const deliveryTimeoutMs = 15_000;
const claimLeaseSeconds = 60;
const deliveryRecordingMarginMs = 5_000;
const sendBudgetMs =
  claimLeaseSeconds * 1000 - deliveryTimeoutMs - deliveryRecordingMarginMs;
export const pollIntervalMs = 5_000;
const pruneIntervalMs = 60 * 60 * 1000;
const fanOutBatch = 500;
export const maxInFlightPerQueue = 100;
const secretOverlapHours = 24;
const chatUserAgent = "Resolay-Chat/1";
const internalError =
  "An internal error stopped this attempt. The server log has the details.";
const unreadableSigningSecret =
  "The signing secret does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or rotate the signing secret.";
const unreadableCustomHeader =
  "A custom header does not open with RESOLAY_SECRET_KEY. Restore the key it was saved with, or enter the custom headers again.";

export type DispatcherDependencies = {
  db: Database;
  publicUrl: URL;
  secretKey: SecretKey;
  egressAllow: EgressAllowList;
  pushEgressAllow: EgressAllowList;
  email: EmailDelivery | null;
  random: () => number;
  monotonicNow?: () => number;
  wallNow?: () => number;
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
  limit_key: string;
  person: string | null;
  key: string;
  prev_seq: string | null;
  attempt: number;
  last_status: number | null;
  claimed_until: string;
  destination?: Record<string, unknown>;
};

export type Outcome =
  | { kind: "succeeded"; status: number }
  | { kind: "gone"; status: number }
  | { kind: "dropped"; error: string }
  | { kind: "rejected"; status: number; error: string }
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

type SendOne = (delivery: ClaimedDelivery) => Promise<void>;

export type InFlight = Map<Promise<void>, { queue: Queue; limitKey: string }>;

type Started = (sent: Promise<void>) => void;

type ChatSender = {
  target: ChatTarget;
  sealedUrl: Buffer;
  userId: string | null;
};

type QueuedEvent = VisibleEvent & { row: EventRow };

const notVisible: Outcome = { kind: "dropped", error: "not-visible" };

function hiddenFrom(reader: Viewer, queued: QueuedEvent): boolean {
  return (
    reader.active &&
    queued.type !== "webhook.ping" &&
    !visibleTo(reader, queued)
  );
}

type Receiver = {
  table: PgTable & { id: PgColumn };
  accountColumn: PgColumn;
  disabledColumn: PgColumn | null;
  destination?: Record<string, PgColumn>;
  disable(
    tx: Transaction,
    ownerId: string,
    reason: DisabledReason,
  ): Promise<NewEvent[]>;
};

type Queue<Pass extends DispatcherDependencies = DispatcherDependencies> = {
  deliveries: PgTable & { state: PgColumn; nextAttemptAt: PgColumn };
  ownerIdColumn: PgColumn;
  keyColumn: PgColumn;
  prevSeqColumn: SQL;
  sendable: SQL;
  limitKey?: SQL;
  inTurn?: SQL;
  prunable: SQL;
  retryDelays: readonly number[];
  retryAfterCapSeconds: number;
  prepare(deps: DispatcherDependencies): Promise<Pass | null>;
  readBatch(pass: Pass, claimed: readonly ClaimedDelivery[]): Promise<SendOne>;
  receiver: Receiver | null;
};

const everyPass = async (deps: DispatcherDependencies) => deps;

type EventFedQueue = Queue & {
  receiver: Receiver & { disabledColumn: PgColumn };
  fanOutOne: (db: Database, ownerId: string) => Promise<FannedOut>;
};

type FannedOut = { queued: number; more: boolean };

function integrationIs(id: string): SQL {
  return eq(chatIntegration.id, id as ChatIntegrationId);
}

function finishedWithPrunedEvent(deliveries: {
  state: PgColumn;
  eventSeq: PgColumn;
}): SQL {
  return sql`${deliveries.state} <> 'pending' AND NOT EXISTS (SELECT 1 FROM ${event} WHERE ${event.seq} = ${deliveries.eventSeq})`;
}

const webhookQueue: EventFedQueue = {
  deliveries: webhookDelivery,
  ownerIdColumn: webhookDelivery.subscriptionId,
  keyColumn: webhookDelivery.eventSeq,
  prevSeqColumn: sql`${webhookDelivery.prevSeq}`,
  sendable: sql`EXISTS (
      SELECT 1 FROM ${webhookSubscription} s
      WHERE s.id = ${webhookDelivery.subscriptionId}
        AND s.disabled_reason IS NULL
        AND (s.resource <> 'legacy' OR EXISTS (
          SELECT 1 FROM ${actor} owner
          WHERE owner.id = s.owner_id AND owner.deactivated_at IS NULL)))`,
  prunable: finishedWithPrunedEvent(webhookDelivery),
  retryDelays: retryDelaysSeconds,
  retryAfterCapSeconds: Math.max(...retryDelaysSeconds),
  fanOutOne: fanOutSubscription,
  prepare: everyPass,
  readBatch: async (deps, claimed) => {
    const events = await eventsOf(deps.db, claimed);
    return (delivery) =>
      sendWebhook(deps, delivery, events.get(Number(delivery.key)));
  },
  receiver: {
    table: webhookSubscription,
    accountColumn: webhookSubscription.ownerId,
    disabledColumn: webhookSubscription.disabledReason,
    destination: {
      url: webhookSubscription.url,
      signingSecret: webhookSubscription.signingSecret,
      customHeaders: webhookSubscription.customHeaders,
    },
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
          teamId: webhookSubscription.teamId,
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
          disabled.teamId,
        ),
      ];
    },
  },
};

function sendableToChat(integrationId: PgColumn): SQL {
  return sql`EXISTS (
      SELECT 1 FROM ${chatIntegration} i
      LEFT JOIN ${actor} recipient ON recipient.id = i.user_id
      WHERE i.id = ${integrationId}
        AND i.disabled_reason IS NULL
        AND (i.user_id IS NULL OR recipient.deactivated_at IS NULL))`;
}

function ownerOfChannel(integrationId: PgColumn): SQL {
  return sql`(SELECT coalesce(i.user_id, i.project_id) FROM ${chatIntegration} i WHERE i.id = ${integrationId})`;
}

function nextOfEachChannel(
  messages: typeof chatDelivery | typeof chatPing,
  key: PgColumn,
): SQL {
  return sql`(${messages.integrationId}, ${key}) IN (
    SELECT ${messages.integrationId}, min(${key}) FROM ${messages}
    WHERE ${messages.state} = 'pending' GROUP BY ${messages.integrationId}
    HAVING max(${messages.nextAttemptAt}) <= statement_timestamp())`;
}

const chatRules = {
  prevSeqColumn: sql.raw("NULL"),
  retryDelays: chatRetryDelaysSeconds,
  retryAfterCapSeconds: Math.max(...chatRetryDelaysSeconds),
  prepare: everyPass,
  receiver: {
    table: chatIntegration,
    accountColumn: chatIntegration.createdById,
    disabledColumn: chatIntegration.disabledReason,
    destination: { url: chatIntegration.url },
    disable: async (tx, ownerId, reason) => {
      await tx
        .update(chatIntegration)
        .set({ disabledReason: reason })
        .where(
          and(integrationIs(ownerId), isNull(chatIntegration.disabledReason)),
        );
      return [];
    },
  },
} satisfies Partial<EventFedQueue>;

const chatQueue: EventFedQueue = {
  ...chatRules,
  deliveries: chatDelivery,
  ownerIdColumn: chatDelivery.integrationId,
  keyColumn: chatDelivery.eventSeq,
  sendable: sendableToChat(chatDelivery.integrationId),
  limitKey: ownerOfChannel(chatDelivery.integrationId),
  inTurn: sql`${nextOfEachChannel(chatDelivery, chatDelivery.eventSeq)}
    AND ${chatDelivery.integrationId} NOT IN (
      SELECT ${chatPing.integrationId} FROM ${chatPing} WHERE ${chatPing.state} = 'pending')`,
  prunable: finishedWithPrunedEvent(chatDelivery),
  fanOutOne: fanOutChatIntegration,
  readBatch: async (deps, claimed) => {
    const events = await messageEventsOf(
      deps.db,
      claimed.map((delivery) => Number(delivery.key)),
    );
    const senders = await chatSendersOf(deps.db, claimed);
    const notices = new Map<number, Promise<ChatNoticeResult>>();
    const noticeOf = (
      seq: number,
      userId: string | null,
    ): Promise<ChatNoticeResult> | undefined => {
      const queued = events.get(seq);
      if (!queued) return undefined;
      if (userId !== null) {
        return chatNoticeOf(deps.db, deps.publicUrl, queued, {
          account: userId,
          visits: queued.teamPublic,
        });
      }
      const notice =
        notices.get(seq) ?? chatNoticeOf(deps.db, deps.publicUrl, queued);
      notices.set(seq, notice);
      return notice;
    };
    const hasPublicEvent = [...events.values()].some((row) => row.teamPublic);
    let publicTeams: Promise<ReadonlySet<string>> | undefined;
    const openTeams = () => {
      if (!publicTeams) publicTeams = publicTeamIds(deps.db);
      return publicTeams;
    };
    const readers = new Map<string, Promise<Viewer>>();
    const readerOf = (userId: string): Promise<Viewer> => {
      const reader =
        readers.get(userId) ??
        (hasPublicEvent
          ? openTeams().then((open) => viewerOf(deps.db, userId, open))
          : viewerOf(deps.db, userId));
      readers.set(userId, reader);
      return reader;
    };
    return async (delivery) => {
      const sender = senders.get(delivery.owner_id);
      const queued = events.get(Number(delivery.key));
      if (
        sender?.userId &&
        queued &&
        hiddenFrom(await readerOf(sender.userId), queued)
      ) {
        await record(
          deps,
          chatQueue,
          delivery,
          delivery.attempt + 1,
          notVisible,
        );
        return;
      }
      if (
        delivery.last_status === rateLimited &&
        queued &&
        Date.now() - queued.row.occurredAt.getTime() > chatRateLimitMaxAgeMs
      ) {
        const tooOld: Outcome = { kind: "dropped", error: "rate-limited" };
        await record(deps, chatQueue, delivery, delivery.attempt, tooOld);
        return;
      }
      if (!sender) return;
      await sendChatNotice(
        deps,
        delivery,
        sender,
        await noticeOf(Number(delivery.key), sender.userId),
      );
    };
  },
};

const chatPingQueue: Queue = {
  ...chatRules,
  deliveries: chatPing,
  ownerIdColumn: chatPing.integrationId,
  keyColumn: chatPing.id,
  sendable: sendableToChat(chatPing.integrationId),
  limitKey: ownerOfChannel(chatPing.integrationId),
  inTurn: sql`${nextOfEachChannel(chatPing, chatPing.id)}
    AND ${chatPing.integrationId} NOT IN (
      SELECT ${chatDelivery.integrationId} FROM ${chatDelivery}
      WHERE ${chatDelivery.state} = 'pending' AND ${chatDelivery.nextAttemptAt} > statement_timestamp())`,
  prunable: sql`${chatPing.state} <> 'pending'`,
  readBatch: async (deps, claimed) => {
    const senders = await chatSendersOf(deps.db, claimed);
    return async (delivery) => {
      const sender = senders.get(delivery.owner_id);
      if (!sender) return;
      await postToChat(deps, chatPingQueue, delivery, sender, (target) =>
        target.lineMessage(connectedLine),
      );
    };
  },
};

type EmailPass = DispatcherDependencies & { email: EmailDelivery };

function deliveryKey(queue: Queue, delivery: ClaimedDelivery) {
  return and(
    eq(queue.ownerIdColumn, delivery.owner_id),
    eq(queue.keyColumn, Number(delivery.key)),
  );
}

function withDeliveryLock<Result>(
  db: Queryable,
  queue: Queue,
  delivery: ClaimedDelivery,
  write: (tx: Transaction) => Promise<Result>,
): Promise<Result> {
  const lockAndWrite = async (tx: Transaction) => {
    await tx
      .select({ key: queue.keyColumn })
      .from(queue.deliveries)
      .where(deliveryKey(queue, delivery))
      .for("update");
    return write(tx);
  };
  return "$client" in db ? db.transaction(lockAndWrite) : lockAndWrite(db);
}

function stillClaimedBy(
  queue: Queue,
  delivery: ClaimedDelivery,
): SQL | undefined {
  return and(
    deliveryKey(queue, delivery),
    eq(queue.deliveries.state, "pending"),
    sql`${queue.deliveries.nextAttemptAt} = ${delivery.claimed_until}::timestamptz`,
    queue === emailQueue
      ? undefined
      : gt(queue.deliveries.nextAttemptAt, sql`clock_timestamp()`),
  );
}

async function renewClaimForSend(
  {
    db,
    random,
    monotonicNow = () => performance.now(),
    wallNow = Date.now,
  }: DispatcherDependencies,
  queue: Queue,
  delivery: ClaimedDelivery,
): Promise<(() => boolean) | null> {
  const monotonicDeadline = monotonicNow() + sendBudgetMs;
  const wallDeadline = wallNow() + sendBudgetMs;
  const allowed =
    queue === pushTestQueue
      ? sql<boolean>`true`
      : queue === chatPingQueue
        ? sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ${chatIntegration} i JOIN ${project} p ON p.id = i.project_id
      WHERE i.id = ${delivery.owner_id} AND p.deleted_at IS NOT NULL)`
        : deliverableAt(Number(delivery.key));
  const [renewed] = await withDeliveryLock(db, queue, delivery, (tx) =>
    tx
      .update(queue.deliveries)
      .set({
        nextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${claimLeaseSeconds})`,
      })
      .where(and(stillClaimedBy(queue, delivery), queue.sendable))
      .returning({
        allowed,
        until: sql<string>`${queue.deliveries.nextAttemptAt}::text`,
      }),
  );
  if (!renewed) return null;
  delivery.claimed_until = renewed.until;
  if (!renewed.allowed) {
    await record(
      { db, random },
      queue,
      delivery,
      delivery.attempt + 1,
      notVisible,
    );
    return null;
  }
  return () => monotonicNow() < monotonicDeadline && wallNow() < wallDeadline;
}

const acceptedDigestWriteTries = 3;

type Accepted = Extract<Outcome, { kind: "succeeded" }>;

async function sendClaimedDigest(
  pass: EmailPass,
  delivery: ClaimedDelivery,
  digest: Digest,
): Promise<void> {
  const attempt = delivery.attempt + 1;
  const send: { accepted?: Accepted } = {};
  try {
    await transactOnWatchedConnection(pass.db, async (tx, connectionLost) => {
      await holdEmailConfiguration(tx);
      await lockEmailOfPerson(tx, digest.userId);
      const [stillClaimedHere] = await tx
        .select({ id: notificationEmail.id })
        .from(notificationEmail)
        .where(stillClaimedBy(emailQueue, delivery))
        .for("update");
      if (!stillClaimedHere) return;
      const underLock = { ...pass, db: tx };
      const outcome = await sendDigest(
        underLock,
        pass.email,
        digest,
        AbortSignal.any([
          AbortSignal.timeout(deliveryTimeoutMs),
          connectionLost,
        ]),
      );
      if (outcome.kind !== "succeeded") {
        await record(underLock, emailQueue, delivery, attempt, outcome);
        return;
      }
      send.accepted = outcome;
      await recordAcceptedUnderTheSendLocks(tx, delivery, attempt, outcome);
    });
  } catch (error) {
    if (!send.accepted) throw error;
    await recordAcceptedAfterTheSendLocks(
      pass,
      delivery,
      attempt,
      send.accepted,
    );
  }
}

function writeAccepted(
  db: Queryable,
  delivery: ClaimedDelivery,
  attempt: number,
  accepted: Accepted,
): Promise<boolean> {
  return setDelivery(db, emailQueue, delivery, {
    state: "succeeded",
    attempt,
    lastStatus: accepted.status,
    lastError: null,
  });
}

async function recordAcceptedUnderTheSendLocks(
  tx: Transaction,
  delivery: ClaimedDelivery,
  attempt: number,
  accepted: Accepted,
): Promise<void> {
  for (let tries = 0; tries < acceptedDigestWriteTries; tries += 1) {
    try {
      await tx.transaction(async (savepoint) => {
        if (!(await writeAccepted(savepoint, delivery, attempt, accepted))) {
          throw new Error("The locked digest did not take the sent outcome");
        }
      });
      return;
    } catch {}
  }
  const recorded = await setDelivery(tx, emailQueue, delivery, {
    state: "dead",
    attempt,
    lastStatus: accepted.status,
    lastError: "failed-to-record",
  });
  if (!recorded) {
    throw new Error("The locked digest did not take the recording failure");
  }
  process.stderr.write(
    `dispatcher: email digest ${delivery.key} was accepted but recording success failed after ${acceptedDigestWriteTries} attempts\n`,
  );
}

async function recordAcceptedAfterTheSendLocks(
  pass: EmailPass,
  delivery: ClaimedDelivery,
  attempt: number,
  accepted: Accepted,
): Promise<void> {
  let failure: unknown;
  for (let tries = 0; tries < acceptedDigestWriteTries; tries += 1) {
    try {
      if (!(await writeAccepted(pass.db, delivery, attempt, accepted))) {
        process.stderr.write(
          `dispatcher: email digest ${delivery.key} was accepted, and its claim was lost before that was recorded\n`,
        );
      }
      return;
    } catch (error) {
      failure = error;
    }
  }
  process.stderr.write(
    `dispatcher: email digest ${delivery.key} was accepted and not recorded: ${queryFailure(failure) ?? failure}\n`,
  );
}

const emailQueue: Queue<EmailPass> = {
  deliveries: notificationEmail,
  ownerIdColumn: notificationEmail.userId,
  keyColumn: notificationEmail.id,
  prevSeqColumn: sql.raw("NULL"),
  sendable: sql`true`,
  prunable: sql`${notificationEmail.state} <> 'pending'`,
  retryDelays: retryDelaysSeconds,
  retryAfterCapSeconds: Math.max(...retryDelaysSeconds),
  prepare: async (deps) => (deps.email ? { ...deps, email: deps.email } : null),
  readBatch: async (pass, claimed) => {
    const digests = await digestsOf(
      pass.db,
      claimed.map((delivery) => Number(delivery.key)),
    );
    let earlierSends: Promise<void> = Promise.resolve();
    return (delivery) => {
      const digest = digests.get(Number(delivery.key));
      if (!digest) return Promise.resolve();
      const sent = earlierSends.then(() =>
        sendClaimedDigest(pass, delivery, digest),
      );
      earlierSends = sent.catch(() => undefined);
      return sent;
    };
  },
  receiver: null,
};

function sendableToPush(subscriptionId: PgColumn): SQL {
  return sql`EXISTS (
      SELECT 1 FROM ${pushSubscription}
      JOIN ${webSession} ON ${webSession.idHash} = ${pushSubscription.sessionIdHash}
      WHERE ${pushSubscription.id} = ${subscriptionId} AND ${liveSession})`;
}

type PushPass = DispatcherDependencies & { vapid: VapidKeys };

async function pushTo(
  pass: PushPass,
  queue: Queue<PushPass>,
  delivery: ClaimedDelivery,
  target: PushTarget,
  push: NotificationPush,
): Promise<void> {
  if (push.kind === "drop") {
    await record(pass, queue, delivery, delivery.attempt + 1, {
      kind: "dropped",
      error: push.reason,
    });
    return;
  }
  const canWrite = await renewClaimForSend(pass, queue, delivery);
  if (!canWrite) return;
  await record(
    pass,
    queue,
    delivery,
    delivery.attempt + 1,
    await sendPush(
      pass,
      pass.vapid,
      target,
      push.payload,
      deliveryTimeoutMs,
      canWrite,
    ),
  );
}

const pushRules = {
  prevSeqColumn: sql.raw("NULL"),
  retryDelays: chatRetryDelaysSeconds,
  retryAfterCapSeconds: Math.max(...chatRetryDelaysSeconds),
  prepare: async (deps) => {
    const vapid = await readVapidKeys(deps.db, deps.secretKey);
    return vapid && { ...deps, vapid };
  },
  receiver: {
    table: pushSubscription,
    accountColumn: pushSubscription.userId,
    disabledColumn: null,
    disable: async (tx, subscriptionId) => {
      await tx
        .delete(pushSubscription)
        .where(eq(pushSubscription.id, subscriptionId as PushSubscriptionId));
      return [];
    },
  },
} satisfies Partial<Queue<PushPass>>;

const pushQueue: Queue<PushPass> = {
  ...pushRules,
  deliveries: pushDelivery,
  ownerIdColumn: pushDelivery.subscriptionId,
  keyColumn: pushDelivery.eventSeq,
  sendable: sendableToPush(pushDelivery.subscriptionId),
  prunable: sql`${pushDelivery.state} <> 'pending'`,
  readBatch: async (pass, claimed) => {
    const keys = claimed.map(({ owner_id, key }) => ({
      subscriptionId: owner_id,
      eventSeq: Number(key),
    }));
    const [targets, pushes] = await Promise.all([
      pushTargetsOf(
        pass.db,
        pass.secretKey,
        keys.map(({ subscriptionId }) => subscriptionId),
      ),
      notificationPushesOf(pass, keys),
    ]);
    return async (delivery) => {
      const target = targets.get(delivery.owner_id);
      const push = pushes.get(
        pushDeliveryKey({
          subscriptionId: delivery.owner_id,
          eventSeq: Number(delivery.key),
        }),
      );
      if (!target || !push) return;
      await pushTo(pass, pushQueue, delivery, target, push);
    };
  },
};

const pushTestQueue: Queue<PushPass> = {
  ...pushRules,
  deliveries: pushTest,
  ownerIdColumn: pushTest.subscriptionId,
  keyColumn: pushTest.id,
  sendable: sendableToPush(pushTest.subscriptionId),
  prunable: sql`${pushTest.state} <> 'pending'`,
  readBatch: async (pass, claimed) => {
    const targets = await pushTargetsOf(
      pass.db,
      pass.secretKey,
      claimed.map(({ owner_id }) => owner_id),
    );
    const payload = testPushPayload(pass.publicUrl);
    return async (delivery) => {
      const target = targets.get(delivery.owner_id);
      if (!target) return;
      await pushTo(pass, pushTestQueue, delivery, target, {
        kind: "send",
        payload,
      });
    };
  },
};

const eventFedQueues = [webhookQueue, chatQueue];
const queues: Queue[] = [
  ...eventFedQueues,
  chatPingQueue,
  emailQueue,
  pushQueue,
  pushTestQueue,
];

async function sendingOwnerIds(
  db: Database,
  queue: EventFedQueue,
): Promise<string[]> {
  const rows = await db
    .select({ id: queue.receiver.table.id })
    .from(queue.receiver.table)
    .where(
      and(
        isNull(queue.receiver.disabledColumn),
        sql`NOT EXISTS (
          SELECT 1 FROM ${queue.deliveries}
          WHERE ${queue.ownerIdColumn} = ${queue.receiver.table.id}
            AND ${queue.deliveries.state} = 'pending'
            AND ${queue.deliveries.nextAttemptAt} <= now()
          OFFSET ${fanOutBatch - 1})`,
      ),
    );
  return rows.map(({ id }) => String(id));
}

async function setDelivery(
  db: Queryable,
  queue: Queue,
  delivery: ClaimedDelivery,
  values: DeliveryColumns,
): Promise<boolean> {
  const write = async (writer: Queryable) =>
    writer
      .update(queue.deliveries)
      .set(values)
      .where(stillClaimedBy(queue, delivery));
  const { rowCount } =
    queue === emailQueue
      ? await write(db)
      : await withDeliveryLock(db, queue, delivery, write);
  return rowCount === 1;
}

async function eventsOf(
  db: Database,
  claimed: readonly ClaimedDelivery[],
): Promise<Map<number, QueuedEvent>> {
  const seqs = [...new Set(claimed.map((delivery) => Number(delivery.key)))];
  const rows = await db
    .select({ ...visibleColumns, row: event })
    .from(event)
    .where(inArray(event.seq, seqs));
  return new Map(rows.map((queued) => [queued.seq, queued]));
}

async function chatSendersOf(
  db: Database,
  claimed: readonly ClaimedDelivery[],
): Promise<Map<string, ChatSender>> {
  const ids = [...new Set(claimed.map((delivery) => delivery.owner_id))];
  const rows = await db
    .select({
      id: chatIntegration.id,
      target: chatIntegration.target,
      sealedUrl: chatIntegration.url,
      userId: chatIntegration.userId,
    })
    .from(chatIntegration)
    .where(inArray(chatIntegration.id, ids as ChatIntegrationId[]));
  return new Map(rows.map(({ id, ...sender }) => [id, sender]));
}

export async function fanOut(db: Database): Promise<FannedOut> {
  const total = await fanOutNotifications(db);
  for (const queue of eventFedQueues) {
    for (const ownerId of await sendingOwnerIds(db, queue)) {
      const { queued, more } = await queue.fanOutOne(db, ownerId);
      total.queued += queued;
      total.more ||= more;
    }
  }
  return total;
}

function fannedOut(read: number, queued: number): FannedOut {
  return { queued, more: read === fanOutBatch };
}

async function fanOutSubscription(
  db: Database,
  subscriptionId: string,
): Promise<FannedOut> {
  return db.transaction(async (tx) => {
    const [subscription] = await tx
      .select({
        id: webhookSubscription.id,
        ownerId: webhookSubscription.ownerId,
        filter: webhookSubscription.filter,
        resource: webhookSubscription.resource,
        teamId: webhookSubscription.teamId,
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
    if (!subscription) return fannedOut(0, 0);
    const after = gt(event.seq, subscription.fanoutSeq);
    const batch = subscription.teamId
      ? sql`${event.seq} IN (
      WITH page AS (
        SELECT seq, project_id, type FROM ${event} WHERE ${after} ORDER BY seq LIMIT ${fanOutBatch}
      )
      SELECT seq FROM page
      WHERE project_id = ${subscription.teamId} OR type = 'webhook.ping'
        OR seq = (SELECT min(seq) FROM page) OR seq = (SELECT max(seq) FROM page))`
      : after;
    const events = await tx
      .select({ ...matchableColumns, deliverable })
      .from(event)
      .where(batch)
      .orderBy(asc(event.seq))
      .limit(fanOutBatch);
    const [first] = events;
    if (!first) return fannedOut(0, 0);
    const matchable = await matchableOf(tx, subscription, first.seq);
    const skippedPrunedEvents = first.seq > subscription.fanoutSeq + 1;
    let lastMatched = skippedPrunedEvents ? null : subscription.lastMatchedSeq;
    let lastRead = first.seq;
    const deliveries: { eventSeq: number; prevSeq: number | null }[] = [];
    for (const row of events) {
      lastRead = row.seq;
      if (row.deliverable && subscriptionMatches(matchable, row)) {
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
    return fannedOut(lastRead - first.seq + 1, deliveries.length);
  });
}

async function fanOutChatIntegration(
  db: Database,
  integrationId: string,
): Promise<FannedOut> {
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
    if (!integration) return fannedOut(0, 0);
    const events = await tx
      .select({ ...chatMatchableColumns, deliverable })
      .from(event)
      .where(gt(event.seq, integration.fanoutSeq))
      .orderBy(asc(event.seq))
      .limit(fanOutBatch);
    const lastRead = events.at(-1);
    if (!lastRead) return fannedOut(0, 0);
    const recipient =
      integration.userId === null
        ? null
        : await viewerOf(
            tx,
            integration.userId,
            events.some((row) => row.teamPublic)
              ? await publicTeamIds(tx)
              : undefined,
          );
    const posted = events.filter(
      (row) => row.deliverable && chatScopeMatches(integration, recipient, row),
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
    return fannedOut(events.length, posted.length);
  });
}

async function claimDue(
  db: Database,
  queue: Queue,
  limit: number,
  busy: readonly string[],
): Promise<ClaimedDelivery[]> {
  const owner = queue.ownerIdColumn;
  const key = queue.keyColumn;
  const state = queue.deliveries.state;
  const limitKey = queue.limitKey ?? sql`${owner}`;
  const { receiver } = queue;
  const person = receiver
    ? sql`(SELECT coalesce(${agent.ownerId}, ${receiver.accountColumn})
        FROM ${receiver.table}
        LEFT JOIN ${agent} ON ${agent.actorId} = ${receiver.accountColumn}
        WHERE ${receiver.table.id} = ${owner})`
    : sql`NULL`;
  const claim = sql`
    WITH ranked AS (
      SELECT ${owner} AS owner_id, ${key} AS key, next_attempt_at,
        ${limitKey}::text AS limit_key,
        row_number() OVER (PARTITION BY ${limitKey} ORDER BY ${key}) AS rank
      FROM ${queue.deliveries}
      WHERE ${queue.sendable}
        AND ${state} = 'pending' AND next_attempt_at <= statement_timestamp()
        AND ${limitKey}::text <> ALL(${sql.param(busy)}::text[])
        AND ${queue.inTurn ?? sql`true`}
    ), chosen AS (
      SELECT ${owner} AS owner_id, ${key} AS key, r.limit_key
      FROM ${queue.deliveries}
      JOIN ranked r ON r.owner_id = ${owner} AND r.key = ${key}
      WHERE r.rank <= ${maxInFlightPerReceiver}
      ORDER BY r.rank, r.next_attempt_at, r.key
      LIMIT ${limit}
      FOR UPDATE OF ${queue.deliveries} SKIP LOCKED
    )
    UPDATE ${queue.deliveries}
    SET next_attempt_at = statement_timestamp() + make_interval(secs => ${claimLeaseSeconds})
    FROM chosen
    WHERE ${owner} = chosen.owner_id AND ${key} = chosen.key
      AND ${state} = 'pending' AND next_attempt_at <= statement_timestamp()
    RETURNING ${owner} AS owner_id, ${key} AS key, chosen.limit_key,
      ${person} AS person,
      ${queue.prevSeqColumn} AS prev_seq, attempt, last_status,
      next_attempt_at::text AS claimed_until`;
  const lock =
    queue === emailQueue
      ? holdEmailStartup
      : queue.inTurn
        ? lockChatClaims
        : null;
  const result = lock
    ? await db.transaction(async (tx) => {
        await lock(tx);
        return tx.execute<ClaimedDelivery>(claim);
      })
    : await db.execute<ClaimedDelivery>(claim);
  return result.rows;
}

export async function sendDue(deps: DispatcherDependencies): Promise<number> {
  const sends: Promise<void>[] = [];
  try {
    return await startDue(deps, new Map(), (sent) => sends.push(sent));
  } finally {
    await Promise.all(sends);
  }
}

export async function startDue(
  deps: DispatcherDependencies,
  inFlight: InFlight,
  started: Started,
  mayClaim: () => boolean = () => true,
): Promise<number> {
  const prepared = await Promise.all(
    queues.map(async (queue) => ({ queue, pass: await queue.prepare(deps) })),
  );
  if (!mayClaim()) return 0;
  let inTurn: Promise<unknown> = Promise.resolve();
  const claims = await Promise.allSettled(
    prepared.map(({ queue, pass }) => {
      if (pass === null) return 0;
      const run = () => startDueOf(pass, queue, inFlight, started);
      if (!queue.inTurn) return run();
      const claimed = inTurn.then(run, run);
      inTurn = claimed;
      return claimed;
    }),
  );
  let total = 0;
  for (const claim of claims) {
    if (claim.status === "rejected") throw claim.reason;
    total += claim.value;
  }
  return total;
}

async function startDueOf(
  pass: DispatcherDependencies,
  queue: Queue,
  inFlight: InFlight,
  started: Started,
): Promise<number> {
  const busy = [...inFlight.values()]
    .filter((sending) => sending.queue === queue)
    .map(({ limitKey }) => limitKey);
  const places = queue === emailQueue ? 1 : maxInFlightPerQueue;
  if (busy.length >= places) return 0;
  const claimed = await claimDue(
    pass.db,
    queue,
    maxInFlightPerQueue - busy.length,
    busy,
  );
  if (claimed.length === 0) return 0;
  const batch = queue.readBatch(pass, claimed);
  for (const delivery of claimed) {
    const sent = batch
      .then((send) =>
        personAsking.run(delivery.person ?? undefined, () => send(delivery)),
      )
      .catch(async (error: unknown) => {
        if (queue === webhookQueue) {
          process.stderr.write(
            `dispatcher: webhook ${delivery.owner_id}, event ${delivery.key}: ${queryFailure(error) ?? error}\n`,
          );
          await setDelivery(pass.db, queue, delivery, {
            attempt: delivery.attempt,
            lastStatus: null,
            lastError: internalError,
          });
          return;
        }
        await record(pass, queue, delivery, delivery.attempt + 1, {
          kind: "failed",
          status: null,
          error: `dispatcher: ${queryFailure(error, { frames: false }) ?? error}`,
          retryAfterSeconds: null,
        });
      });
    inFlight.set(sent, { queue, limitKey: delivery.limit_key });
    const finished = () => inFlight.delete(sent);
    sent.then(finished, finished);
    started(sent);
  }
  return claimed.length;
}

function openedHeadersOrNull(
  key: SecretKey,
  sealed: (typeof webhookSubscription.$inferSelect)["customHeaders"],
): Record<string, string> | null {
  const opened: [string, string][] = [];
  for (const { name, sealedValue } of sealed) {
    const value = openedOrNull(key, Buffer.from(sealedValue, "base64"));
    if (value === null) return null;
    opened.push([name, value]);
  }
  return Object.fromEntries(opened);
}

async function sendWebhook(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
  queued: QueuedEvent | undefined,
): Promise<void> {
  const { db } = deps;
  const [subscription] = await db
    .select()
    .from(webhookSubscription)
    .where(eq(webhookSubscription.id, delivery.owner_id));
  if (!subscription) return;
  const attempt = delivery.attempt + 1;
  if (!queued) {
    await record(deps, webhookQueue, delivery, attempt, {
      kind: "dropped",
      error: "event-pruned",
    });
    return;
  }
  const { row } = queued;
  const owner =
    subscription.resource === "legacy"
      ? await viewerOf(db, subscription.ownerId)
      : null;
  if (owner && hiddenFrom(owner, queued)) {
    await record(deps, webhookQueue, delivery, attempt, notVisible);
    return;
  }
  delivery.destination = {
    url: subscription.url,
    signingSecret: subscription.signingSecret,
    customHeaders: subscription.customHeaders,
  };
  const signingSecret = openedOrNull(
    deps.secretKey,
    subscription.signingSecret,
  );
  const customHeaders = openedHeadersOrNull(
    deps.secretKey,
    subscription.customHeaders,
  );
  if (signingSecret === null || customHeaders === null) {
    await record(deps, webhookQueue, delivery, attempt, {
      kind: "failed",
      status: null,
      error:
        signingSecret === null
          ? unreadableSigningSecret
          : unreadableCustomHeader,
      retryAfterSeconds: null,
    });
    return;
  }
  const occurred = toEvent(row);
  const outcomes = owner
    ? await outcomeVisibility(db, { account: subscription.ownerId })
    : await outcomeVisibilityOfTeam(db, occurred.projectId);
  const shown = await shownWithNeighbours(db, (locate) => {
    const hidden = (id: TaskId, teamId: string) =>
      locate(id, teamId) === "hidden" ? ("hidden" as const) : undefined;
    return owner
      ? shownTo(owner, occurred, outcomes, hidden)
      : shownToOwnTeam(occurred, outcomes, hidden);
  });
  const body = JSON.stringify(shown);
  const sentAt = new Date();
  const previousStillSigns =
    subscription.secretRotatedAt !== null &&
    sentAt.getTime() - subscription.secretRotatedAt.getTime() <
      secretOverlapHours * 60 * 60 * 1000;
  const signatures = [
    signingSecret,
    previousStillSigns && subscription.previousSecret !== null
      ? openedOrNull(deps.secretKey, subscription.previousSecret)
      : null,
  ]
    .filter((secret) => secret !== null)
    .map((secret) => new Webhook(secret).sign(row.id, sentAt, body));
  const headers: Record<string, string> = {
    ...customHeaders,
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
  const canWrite = await renewClaimForSend(deps, webhookQueue, delivery);
  if (!canWrite) return;
  const result = await httpPost(
    new URL(subscription.url),
    headers,
    body,
    deps.egressAllow,
    deliveryTimeoutMs,
    { canWrite },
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

async function sendChatNotice(
  deps: DispatcherDependencies,
  delivery: ClaimedDelivery,
  sender: ChatSender,
  notice: ChatNoticeResult | undefined,
): Promise<void> {
  if (notice === "not-visible") {
    await record(deps, chatQueue, delivery, delivery.attempt + 1, notVisible);
    return;
  }
  if (!notice) {
    await record(deps, chatQueue, delivery, delivery.attempt + 1, {
      kind: "dropped",
      error: notice === undefined ? "event-pruned" : "event-not-postable",
    });
    return;
  }
  await postToChat(deps, chatQueue, delivery, sender, (target) =>
    target.message(notice),
  );
}

async function postToChat(
  deps: DispatcherDependencies,
  queue: Queue,
  delivery: ClaimedDelivery,
  sender: ChatSender,
  messageFor: (target: ChatTargetRules) => object,
): Promise<void> {
  delivery.destination = { url: sender.sealedUrl };
  const canWrite = await renewClaimForSend(deps, queue, delivery);
  if (!canWrite) return;
  const target = chatTargets[sender.target];
  const result = await httpPost(
    new URL(open(deps.secretKey, sender.sealedUrl)),
    { "content-type": "application/json", "user-agent": chatUserAgent },
    JSON.stringify(messageFor(target)),
    deps.egressAllow,
    deliveryTimeoutMs,
    { readBody: true, canWrite },
  );
  await record(
    deps,
    queue,
    delivery,
    delivery.attempt + 1,
    result.kind === "failed"
      ? {
          kind: "failed",
          status: null,
          error: result.error,
          retryAfterSeconds: null,
        }
      : target.outcomeOf(result),
  );
}

async function destinationReplaced(
  db: Queryable,
  receiver: Receiver,
  { owner_id, destination }: ClaimedDelivery,
): Promise<boolean> {
  const [locked] = await db
    .select(receiver.destination ?? { id: receiver.table.id })
    .from(receiver.table)
    .where(eq(receiver.table.id, owner_id))
    .for("update");
  return Boolean(
    locked && destination && !isDeepStrictEqual(locked, destination),
  );
}

async function record(
  deps: { db: Queryable; random: () => number },
  queue: Queue,
  delivery: ClaimedDelivery,
  attempt: number,
  outcome: Outcome,
): Promise<void> {
  if (outcome.kind === "succeeded") {
    await setDelivery(deps.db, queue, delivery, {
      state: "succeeded",
      attempt,
      lastStatus: outcome.status,
      lastError: null,
    });
    return;
  }
  const { receiver } = queue;
  const limited =
    queue.inTurn !== undefined &&
    outcome.kind === "failed" &&
    outcome.status === rateLimited;
  const uncounted = limited && queue === chatQueue;
  const delay = uncounted
    ? 1
    : outcome.kind === "failed"
      ? nextAttemptDelaySeconds(attempt, deps.random, queue.retryDelays)
      : null;
  const retryAfter =
    ("retryAfterSeconds" in outcome ? outcome.retryAfterSeconds : null) ??
    (limited ? chatRateLimitDefaultSeconds : 0);
  const reasonByOutcome: Record<typeof outcome.kind, DisabledReason | null> = {
    gone: "gone",
    failed:
      delay === null && receiver?.disabledColumn && !limited ? "failing" : null,
    dropped: null,
    rejected: null,
  };
  const reason = reasonByOutcome[outcome.kind];
  const last = {
    lastStatus: "status" in outcome ? outcome.status : null,
    lastError: "error" in outcome ? outcome.error : null,
  };
  await transactWithEvents(deps.db, async (tx) => {
    if (
      receiver &&
      (reason || (queue !== webhookQueue && delivery.destination)) &&
      (await destinationReplaced(tx, receiver, delivery))
    ) {
      await setDelivery(tx, queue, delivery, {
        attempt: delivery.attempt,
        ...last,
      });
      return { result: undefined, events: [] };
    }
    const recorded = await setDelivery(tx, queue, delivery, {
      attempt: uncounted ? delivery.attempt : attempt,
      ...last,
      ...(delay === null
        ? { state: "dead" }
        : {
            nextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${Math.max(delay, Math.min(retryAfter, queue.retryAfterCapSeconds))})`,
          }),
    });
    return {
      result: undefined,
      events:
        recorded && reason && receiver
          ? await receiver.disable(tx, delivery.owner_id, reason)
          : [],
    };
  });
}

export async function pruneExpired(db: Database): Promise<void> {
  await readWorkspace(db);
  await db
    .delete(idempotencyKey)
    .where(lte(idempotencyKey.createdAt, replayWindow));
  await db.delete(authAudit).where(lt(authAudit.at, auditCutoff));
  await db
    .delete(connectionEvent)
    .where(lt(connectionEvent.occurredAt, auditCutoff));
  const workspace = await readWorkspace(db);
  if (!workspace) return;
  await db.delete(event).where(
    sql`${event.seq} < coalesce(
          (SELECT min(${event.seq}) FROM ${event}
            WHERE ${event.occurredAt} >= now() - make_interval(days => ${workspace.settings.eventRetentionDays})),
          (SELECT max(${event.seq}) + 1 FROM ${event}))`,
  );
  for (const queue of queues) {
    await db.delete(queue.deliveries).where(queue.prunable);
  }
  await db
    .delete(notification)
    .where(
      sql`${notification.archivedAt} < now() - make_interval(days => ${workspace.settings.eventRetentionDays})`,
    );
  await db
    .delete(outcomeNotice)
    .where(
      sql`${outcomeNotice.archivedAt} < now() - make_interval(days => ${workspace.settings.eventRetentionDays}) OR ${outcomeNotice.createdAt} < now() - interval '1 year'`,
    );
  await endSessions(db, not(liveSession));
  await forgetKnownBrowsers(db, lte(knownBrowser.expiresAt, sql`now()`));
  await db.delete(samlRequest).where(lte(samlRequest.expiresAt, sql`now()`));
  await db.delete(ssoFlow).where(lte(ssoFlow.expiresAt, sql`now()`));
  await db
    .delete(samlAssertion)
    .where(lte(samlAssertion.expiresAt, sql`now()`));
  await pruneOAuthSignIn(db);
  await db
    .delete(pushTestRequest)
    .where(
      lte(
        pushTestRequest.requestedAt,
        sql`now() - make_interval(mins => ${testRequestWindowMinutes})`,
      ),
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
  send: (deps: DispatcherDependencies) => Promise<number> = sendDue,
): Promise<boolean> {
  let { more } = await fanOut(deps.db);
  if (deps.email) await queueEmailDigests(deps.db, deps.email);
  while ((await send(deps)) > 0) {
    ({ more } = await fanOut(deps.db));
  }
  return more;
}

function logFailure(error: unknown): void {
  process.stderr.write(`dispatcher: ${queryFailure(error) ?? error}\n`);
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
  const loseListener = (error: unknown) => {
    process.stderr.write(`dispatcher listener: ${String(error)}\n`);
    listener?.off("error", loseListener).release(true);
    listener = null;
  };
  const listen = async () => {
    try {
      listener = await pool.connect();
      listener.on("notification", () => wake());
      listener.on("error", loseListener);
      await listener.query(`LISTEN ${eventsChannel}`);
    } catch (error) {
      loseListener(error);
    }
  };
  await listen();
  let running = true;
  let lastPrune = 0;
  let lastRemoval = 0;
  const inFlight: InFlight = new Map();
  const startDueNow = () =>
    startDue(
      deps,
      inFlight,
      (sent) => void sent.catch(logFailure).then(() => wake()),
      () => running,
    );
  const loop = (async () => {
    while (running) {
      notified = false;
      try {
        if (!listener) await listen();
        if (Date.now() - lastRemoval >= 60_000) {
          lastRemoval = Date.now();
          await purgeDueTeams(deps.db, async () => {
            while (
              running &&
              (await dispatchOnce(deps, startDueNow).catch(logFailure))
            ) {}
            return running;
          }).catch(logFailure);
        }
        if (Date.now() - lastPrune > pruneIntervalMs) {
          await pruneExpired(deps.db);
          lastPrune = Date.now();
        }
        if (await dispatchOnce(deps, startDueNow)) notified = true;
      } catch (error) {
        logFailure(error);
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
    listener?.off("error", loseListener).release();
    await Promise.allSettled(inFlight.keys());
  };
}
