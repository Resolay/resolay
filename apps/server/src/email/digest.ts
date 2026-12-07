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
import type { Database, Queryable } from "../db/client.ts";
import { summaries } from "../db/graph.ts";
import { awake } from "../db/notifications.ts";
import {
  appUser,
  comment,
  event,
  notification,
  notificationEmail,
  notificationSettings,
  task,
} from "../db/schema.ts";
import { actorRefs, visibleTo } from "../db/tasks.ts";
import { findUser } from "../db/users.ts";
import type { DispatcherDependencies, Outcome } from "../events/dispatcher.ts";
import { toEvent } from "../events/log.ts";
import { notificationContent } from "../events/notification-content.ts";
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

const categoryOfType = JSON.stringify(notificationCategoryOf);

const emailable = and(
  isNull(notification.readAt),
  isNull(notification.archivedAt),
  awake(notification.snoozedUntilAt),
  sql`coalesce((
    SELECT (preferences.channel_preferences ->> 'email')::boolean
      AND (preferences.category_preferences -> (${categoryOfType}::jsonb ->> ${notification.type}) ->> 'email')::boolean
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
          isNull(notification.emailedAt),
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
    .leftJoin(
      notificationSettings,
      eq(notificationSettings.userId, appUser.actorId),
    )
    .where(
      and(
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
    const [unclaimedByOthers] = await tx
      .select({ id: appUser.actorId })
      .from(appUser)
      .where(eq(appUser.actorId, userId))
      .for("no key update", { skipLocked: true });
    if (!unclaimedByOthers) return 0;
    const claimed = await tx
      .update(notification)
      .set({ emailedAt: sql`now()` })
      .where(
        and(
          eq(notification.userId, userId),
          isNull(notification.emailedAt),
          emailable,
          oldestUnemailedPastDelay(tx, sql`${userId}`, digestDelaySeconds),
        ),
      )
      .returning({ id: notification.id });
    if (claimed.length === 0) return 0;
    await tx
      .insert(notificationEmail)
      .values({ userId, notificationIds: claimed.map(({ id }) => id) });
    return 1;
  });
}

type Digest = { userId: ActorId; notificationIds: NotificationId[] };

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

const systemWriter = "Resolay";

async function unreadGroups(
  { db, publicUrl }: DispatcherDependencies,
  user: User,
  notificationIds: readonly NotificationId[],
): Promise<DigestGroup[]> {
  const rows = await db
    .select({
      type: notification.type,
      taskId: notification.taskId,
      eventSeq: notification.eventSeq,
      actorId: notification.actorId,
      commentDeleted: sql<boolean>`${comment.deletedAt} IS NOT NULL`,
    })
    .from(notification)
    .innerJoin(task, eq(task.id, notification.taskId))
    .leftJoin(comment, eq(comment.id, notification.commentId))
    .where(
      and(
        inArray(notification.id, [...notificationIds]),
        eq(notification.userId, user.id),
        emailable,
        visibleTo(user),
      ),
    )
    .orderBy(asc(notification.eventSeq));
  if (rows.length === 0) return [];
  const [events, tasks, writers] = await Promise.all([
    db
      .select()
      .from(event)
      .where(
        inArray(
          event.seq,
          rows.map((row) => row.eventSeq),
        ),
      ),
    summaries(
      db,
      rows.map((row) => row.taskId),
    ),
    actorRefs(
      db,
      rows.map((row) => row.actorId),
    ),
  ]);
  const eventsBySeq = new Map(events.map((row) => [row.seq, toEvent(row)]));
  const groups = new Map<TaskId, DigestGroup & { newestSeq: number }>();
  for (const row of rows) {
    const shown = tasks.get(row.taskId);
    const source = eventsBySeq.get(row.eventSeq);
    if (!shown || !source) continue;
    const taskUrl = new URL(`/tasks/${shown.identifier}`, publicUrl).href;
    const content = notificationContent({
      type: row.type,
      event: source,
      writer:
        (row.actorId && writers.get(row.actorId)?.displayName) ?? systemWriter,
      task: { identifier: shown.identifier, title: shown.title },
      taskUrl,
    });
    if (!content) continue;
    const group = groups.get(row.taskId) ?? {
      taskUrl,
      lines: [],
      newestSeq: row.eventSeq,
    };
    group.lines.push(
      row.commentDeleted ? { ...content, excerpt: null } : content,
    );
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
  if (status !== null && status >= 500 && status < 600) {
    return { kind: "rejected", status, error: reply };
  }
  return { kind: "failed", status, error: reply, retryAfterSeconds: null };
}

export async function sendDigest(
  deps: DispatcherDependencies,
  email: EmailDelivery,
  digest: Digest,
  timeoutMs: number,
): Promise<Outcome> {
  const user = await findUser(deps.db, digest.userId);
  if (!user || user.deactivatedAt !== null) {
    return { kind: "dropped", error: "user-deactivated" };
  }
  const groups = await unreadGroups(deps, user, digest.notificationIds);
  if (groups.length === 0) {
    return { kind: "dropped", error: "nothing-to-send" };
  }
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
    settings: new URL("/settings/notifications", deps.publicUrl),
    unsubscribePage,
    oneClickUnsubscribe,
  });
  try {
    const sent = await email.transport.sendMail({
      from: email.from,
      to: user.email,
      ...message,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { kind: "succeeded", status: replyCodeOf(sent.response) ?? 250 };
  } catch (error) {
    return smtpFailureOutcome(error);
  }
}
