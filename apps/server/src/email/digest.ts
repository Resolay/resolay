import { setTimeout as sleep } from "node:timers/promises";
import {
  ActorId,
  type NotificationId,
  notificationCategoryOf,
  type TaskId,
  type User,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNull,
  lte,
  ne,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import {
  createTransport,
  type NodemailerError,
  type SMTPSentMessageInfo,
  type Transporter,
} from "nodemailer";
import type { EmailConfig } from "../config.ts";
import {
  type Database,
  isTransactionConflict,
  onWatchedConnection,
  type Queryable,
  type Transaction,
} from "../db/client.ts";
import {
  duringEmailStartup,
  holdEmailConfiguration,
  lockEmailConfiguration,
  lockNotificationFanOut,
} from "../db/locks.ts";
import {
  awake,
  neverEmailedNorSkipped,
  skipEmailNotYetSent,
  updateInIdOrder,
} from "../db/notifications.ts";
import {
  actor,
  appUser,
  instanceEmail,
  notification,
  notificationEmail,
  notificationSettings,
  task,
} from "../db/schema.ts";
import { visibleTo } from "../db/tasks.ts";
import { findUser } from "../db/users.ts";
import type { DispatcherDependencies, Outcome } from "../events/dispatcher.ts";
import { fanOutEventsAfter, newestEventSeq } from "../events/inbox.ts";
import { notificationRenderer } from "../events/notification-content.ts";
import { type DigestGroup, digestMessage } from "./digest-message.ts";
import { emailUnsubscribeToken } from "./unsubscribe-token.ts";

export const emailDigestDelaySeconds = 15 * 60;

export type EmailDelivery = {
  from: string;
  transport: Transporter<SMTPSentMessageInfo>;
  digestDelaySeconds: number;
};

export function emailDelivery(
  { smtpUrl, from }: EmailConfig,
  digestDelaySeconds: number,
): EmailDelivery {
  return {
    from,
    transport: createTransport({ url: smtpUrl.href }),
    digestDelaySeconds,
  };
}

const hasQueuedAnEmailDigest = sql<boolean>`(
  EXISTS (SELECT 1 FROM ${notificationEmail})
  OR EXISTS (SELECT 1 FROM ${notification} WHERE ${notification.emailedAt} IS NOT NULL))`;

const startAttempts = 3;
const startRetryDelayMs = 200;

export async function prepareEmailAtStart(
  db: Database,
  configured: boolean,
  fanOutBatchSize?: number,
): Promise<void> {
  await onWatchedConnection(db, (connection) =>
    duringEmailStartup(connection, async () => {
      let through: number | undefined;
      const prepareBatch = async (tx: Transaction) => {
        const fanoutSeq = await lockNotificationFanOut(tx);
        await lockEmailConfiguration(tx);
        through ??= await newestEventSeq(tx);
        if (fanoutSeq !== null && fanoutSeq < through) {
          const batch = await fanOutEventsAfter(
            tx,
            fanoutSeq,
            fanOutBatchSize,
            through,
          );
          if (batch !== null) return false;
        }
        await recordEmailConfigured(tx, configured, through);
        return true;
      };
      let attempt = 1;
      for (;;) {
        try {
          if (await connection.transaction(prepareBatch)) return;
        } catch (error) {
          if (attempt === startAttempts || !isTransactionConflict(error)) {
            throw error;
          }
          await sleep(startRetryDelayMs * attempt);
          attempt += 1;
        }
      }
    }),
  );
}

async function recordEmailConfigured(
  tx: Transaction,
  configured: boolean,
  through: number,
): Promise<void> {
  await tx
    .insert(instanceEmail)
    .values({ configured: hasQueuedAnEmailDigest })
    .onConflictDoNothing();
  const changed = await tx
    .update(instanceEmail)
    .set({ configured })
    .where(ne(instanceEmail.configured, configured))
    .returning({ id: instanceEmail.id });
  if (configured && changed.length > 0) {
    await skipEmailNotYetSent(tx, { through });
  }
}

const categoryOfType = JSON.stringify(notificationCategoryOf);

const emailable = and(
  isNull(notification.readAt),
  isNull(notification.archivedAt),
  awake(notification.snoozedUntilAt),
  sql`coalesce((
    SELECT (preferences.channel_preferences ->> 'email')::boolean
      AND coalesce((preferences.category_preferences -> (${categoryOfType}::jsonb ->> ${notification.type}) ->> 'email')::boolean, true)
    FROM ${notificationSettings} preferences
    WHERE preferences.user_id = ${notification.userId}), true)`,
);

function oldestUnemailedPastDelay(
  db: Queryable,
  userId: SQLWrapper,
  digestDelaySeconds: number,
): SQL {
  return exists(
    db
      .select({ id: notification.id })
      .from(notification)
      .where(
        and(
          eq(notification.userId, userId),
          neverEmailedNorSkipped,
          emailable,
          lte(
            notification.createdAt,
            sql`now() - make_interval(secs => ${digestDelaySeconds})`,
          ),
        ),
      ),
  );
}

export async function queueEmailDigests(
  db: Database,
  { digestDelaySeconds }: EmailDelivery,
): Promise<number> {
  const due = await db
    .select({ userId: appUser.actorId })
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId))
    .leftJoin(
      notificationSettings,
      eq(notificationSettings.userId, appUser.actorId),
    )
    .where(
      and(
        isNull(actor.deactivatedAt),
        sql`coalesce((${notificationSettings.channelPreferences} ->> 'email')::boolean, true)`,
        oldestUnemailedPastDelay(db, appUser.actorId, digestDelaySeconds),
      ),
    );
  let queued = 0;
  for (const { userId } of due) {
    queued += await queueDigestOf(
      db,
      ActorId.parse(userId),
      digestDelaySeconds,
    );
  }
  return queued;
}

async function queueDigestOf(
  db: Database,
  userId: ActorId,
  digestDelaySeconds: number,
): Promise<number> {
  return db.transaction(async (tx) => {
    await holdEmailConfiguration(tx);
    const [activeAndUnclaimedByOthers] = await tx
      .select({ id: actor.id })
      .from(actor)
      .where(and(eq(actor.id, userId), isNull(actor.deactivatedAt)))
      .for("no key update", { skipLocked: true });
    if (!activeAndUnclaimedByOthers) return 0;
    const claimed = await updateInIdOrder(
      tx,
      and(
        eq(notification.userId, userId),
        neverEmailedNorSkipped,
        emailable,
        oldestUnemailedPastDelay(tx, sql`${userId}`, digestDelaySeconds),
      ),
      { emailedAt: sql`now()` },
    ).returning({ id: notification.id });
    if (claimed.length === 0) return 0;
    await tx
      .insert(notificationEmail)
      .values({ userId, notificationIds: claimed.map(({ id }) => id) });
    return 1;
  });
}

export type Digest = { userId: ActorId; notificationIds: NotificationId[] };

export async function digestsOf(
  db: Database,
  ids: readonly number[],
): Promise<Map<number, Digest>> {
  const rows = await db
    .select({
      id: notificationEmail.id,
      userId: notificationEmail.userId,
      notificationIds: notificationEmail.notificationIds,
    })
    .from(notificationEmail)
    .where(inArray(notificationEmail.id, [...ids]));
  return new Map(rows.map(({ id, ...digest }) => [id, digest]));
}

export type DigestSend = Pick<
  DispatcherDependencies,
  "publicUrl" | "secretKey"
> & { db: Queryable };

async function unreadGroups(
  { db, publicUrl }: DigestSend,
  user: User,
  notificationIds: readonly NotificationId[],
): Promise<DigestGroup[]> {
  const reader = { account: user.id, visits: true };
  const rows = await db
    .select({
      type: notification.type,
      taskId: notification.taskId,
      eventSeq: notification.eventSeq,
      actorId: notification.actorId,
    })
    .from(notification)
    .innerJoin(task, eq(task.id, notification.taskId))
    .where(
      and(
        inArray(notification.id, [...notificationIds]),
        eq(notification.userId, user.id),
        isNull(notification.emailSkippedAt),
        emailable,
        visibleTo(reader),
      ),
    )
    .orderBy(asc(notification.eventSeq));
  if (rows.length === 0) return [];
  const render = await notificationRenderer(db, publicUrl, rows, reader);
  const groups = new Map<TaskId, DigestGroup & { newestSeq: number }>();
  for (const row of rows) {
    const rendered = render(row);
    if (rendered.kind === "unrendered") continue;
    const group = groups.get(row.taskId) ?? {
      taskUrl: rendered.taskUrl,
      lines: [],
      newestSeq: row.eventSeq,
    };
    group.lines.push(rendered.content);
    group.newestSeq = row.eventSeq;
    groups.set(row.taskId, group);
  }
  return [...groups.values()]
    .sort((a, b) => b.newestSeq - a.newestSeq)
    .map(({ taskUrl, lines }) => ({ taskUrl, lines }));
}

function replyCodeOf(response: string): number | null {
  const code = /^[2-5]\d\d/.exec(response);
  return code ? Number(code[0]) : null;
}

function smtpFailureOutcome(error: unknown): Outcome {
  const failure = error instanceof Error ? (error as NodemailerError) : null;
  const status = failure?.responseCode ?? null;
  const reply = failure?.response ?? failure?.message ?? String(error);
  const refusesRecipientOrMessage =
    failure?.permanent &&
    failure.command !== "MAIL FROM" &&
    (failure.code === "EENVELOPE" || failure.code === "EMESSAGE");
  if (status !== null && refusesRecipientOrMessage) {
    return { kind: "rejected", status, error: reply };
  }
  return { kind: "failed", status, error: reply, retryAfterSeconds: null };
}

export async function startDigest(
  deps: DigestSend,
  email: EmailDelivery,
  digest: Digest,
  stop: AbortSignal,
): Promise<{
  sending: Promise<Outcome>;
  unskipped: NotificationId[];
}> {
  const user = await findUser(deps.db, digest.userId);
  if (!user || user.deactivatedAt !== null) {
    return {
      sending: Promise.resolve({ kind: "dropped", error: "user-deactivated" }),
      unskipped: [],
    };
  }
  const groups = await unreadGroups(deps, user, digest.notificationIds);
  if (groups.length === 0) {
    return {
      sending: Promise.resolve({ kind: "dropped", error: "nothing-to-send" }),
      unskipped: [],
    };
  }
  const unskipped = await deps.db
    .select({ id: notification.id })
    .from(notification)
    .where(
      and(
        eq(notification.userId, user.id),
        inArray(notification.id, digest.notificationIds),
        isNull(notification.emailSkippedAt),
      ),
    );
  const token = emailUnsubscribeToken(deps.secretKey, digest.userId);
  const unsubscribePage = new URL("/email-unsubscribe", deps.publicUrl);
  const oneClickUnsubscribe = new URL(
    "/api/v1/email-unsubscribe",
    deps.publicUrl,
  );
  for (const url of [unsubscribePage, oneClickUnsubscribe]) {
    url.searchParams.set("token", token);
  }
  const message = digestMessage(groups, {
    settings: new URL("/settings/account/notifications", deps.publicUrl),
    unsubscribePage,
    oneClickUnsubscribe,
  });
  const sending = email.transport
    .sendMail({
      from: email.from,
      to: user.email,
      ...message,
      signal: stop,
    })
    .then<Outcome, Outcome>(
      (sent) => ({
        kind: "succeeded",
        status: replyCodeOf(sent.response) ?? 250,
      }),
      smtpFailureOutcome,
    );
  return { sending, unskipped: unskipped.map(({ id }) => id) };
}
