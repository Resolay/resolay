import { ActorId, CommentId, TaskId } from "@resolay/schema";
import { and, asc, eq, gt, inArray, lte, max, sql } from "drizzle-orm";
import type { Database, Queryable, Transaction } from "../db/client.ts";
import {
  archivedNow,
  readAnsweredMentions,
  readUndoneHandoffs,
  updateInIdOrder,
} from "../db/notifications.ts";
import { activeTeam } from "../db/projects.ts";
import {
  event,
  notification,
  notificationFanout,
  pullRequest,
  task,
} from "../db/schema.ts";
import { lockTaskRows } from "../db/tasks.ts";
import { addressOf } from "../domain/pull-requests.ts";
import { emailDigestDelaySeconds } from "../email/digest.ts";
import { type NewNotification, queuePushDeliveries } from "../push/fan-out.ts";
import {
  deliverableSeqs,
  type Viewer,
  visibleColumns,
  visibleTo,
} from "./matching.ts";
import { publicTeamIds, viewerOf } from "./viewer.ts";

export const inboxCap = 2000;
const fanOutBatch = 500;
const insertBatch = 1000;

const inboxColumns = {
  ...visibleColumns,
  taskId: event.taskId,
  actorId: event.actorId,
  actorKind: event.actorKind,
  occurredAt: event.occurredAt,
  notifications: event.notifications,
  resolver: sql<
    string | null
  >`CASE WHEN ${event.type} = 'comment.resolution_changed' THEN ${event.data} #>> '{object,resolvedById}' END`,
  pullRequestUrl: sql<
    string | null
  >`CASE WHEN ${event.type} = 'pull_request.updated' THEN ${event.data} -> 'object' ->> 'url' END`,
};

async function checksFailureState(
  tx: Transaction,
  userId: ActorId,
  taskId: TaskId,
  url: string,
) {
  const { owner, name, number } = addressOf(url);
  const { rows } = await tx.execute<{ head_sha: string | null; skip: boolean }>(
    sql`WITH pr AS (
      SELECT head_sha FROM ${pullRequest}
      WHERE owner = ${owner} AND name = ${name} AND number = ${number}
    )
    SELECT (SELECT head_sha FROM pr) AS head_sha, EXISTS (
      SELECT 1 FROM ${notification}
      WHERE user_id = ${userId} AND task_id = ${taskId}
        AND type = 'pullRequestChecksFailed' AND pull_request_url = ${url}
        AND ((read_at IS NULL AND archived_at IS NULL AND emailed_at IS NULL
            AND created_at > now() - make_interval(secs => ${emailDigestDelaySeconds}))
          OR pull_request_head_sha = (SELECT head_sha FROM pr))
    ) AS skip`,
  );
  return { skip: rows[0]?.skip ?? false, headSha: rows[0]?.head_sha ?? null };
}

export async function fanOutNotifications(db: Database) {
  return db.transaction(async (tx) => {
    const [cursor] = await tx
      .select({ fanoutSeq: notificationFanout.fanoutSeq })
      .from(notificationFanout)
      .for("update", { skipLocked: true });
    const batch = cursor && (await fanOutEventsAfter(tx, cursor.fanoutSeq));
    return batch ?? { queued: 0, more: false };
  });
}

export async function newestEventSeq(db: Queryable): Promise<number> {
  const [newest] = await db.select({ seq: max(event.seq) }).from(event);
  return newest?.seq ?? 0;
}

export async function newestTaskEventSeq(
  db: Queryable,
  taskId: TaskId,
): Promise<number> {
  const [newest] = await db
    .select({ seq: max(event.seq) })
    .from(event)
    .where(eq(event.taskId, taskId));
  if (newest?.seq !== null && newest?.seq !== undefined) return newest.seq;
  const [notified] = await db
    .select({ seq: max(notification.eventSeq) })
    .from(notification)
    .where(eq(notification.taskId, taskId));
  return notified?.seq ?? 0;
}

export async function fanOutEventsAfter(
  tx: Transaction,
  fanoutSeq: number,
  batchSize: number = fanOutBatch,
  through?: number,
) {
  const batch = await tx
    .select(inboxColumns)
    .from(event)
    .where(
      and(
        gt(event.seq, fanoutSeq),
        through === undefined ? undefined : lte(event.seq, through),
      ),
    )
    .orderBy(asc(event.seq))
    .limit(batchSize);
  const lastRead = batch.at(-1);
  if (!lastRead) return null;
  const candidates = batch.filter(
    (row) =>
      row.taskId !== null &&
      (row.notifications.length ||
        row.type === "comment.created" ||
        row.resolver),
  );
  const current = await deliverableSeqs(
    tx,
    candidates.map((row) => row.seq),
  );
  const events = candidates.filter((row) => current.has(row.seq));
  const publicTeams = events.some(
    (row) =>
      row.taskId !== null && row.notifications.length > 0 && row.teamPublic,
  )
    ? await publicTeamIds(tx)
    : undefined;
  const viewers = new Map<string, Viewer>();
  const viewer = async (userId: string) => {
    const known =
      viewers.get(userId) ?? (await viewerOf(tx, userId, publicTeams));
    viewers.set(userId, known);
    return known;
  };
  const rows: (typeof notification.$inferInsert)[] = [];
  const seenChecks = new Set<string>();
  for (const row of events) {
    if (row.taskId === null) continue;
    const taskId = TaskId.parse(row.taskId);
    for (const { userId, type, commentId = null } of row.notifications) {
      if (!visibleTo(await viewer(userId), row)) continue;
      let headSha: string | null = null;
      if (type === "pullRequestChecksFailed" && row.pullRequestUrl) {
        const key = `${userId} ${taskId} ${row.pullRequestUrl}`;
        if (seenChecks.has(key)) continue;
        const state = await checksFailureState(
          tx,
          userId,
          taskId,
          row.pullRequestUrl,
        );
        if (state.skip) continue;
        seenChecks.add(key);
        headSha = state.headSha;
      }
      rows.push({
        userId,
        eventSeq: row.seq,
        type,
        taskId,
        commentId:
          row.subject.type === "comment"
            ? CommentId.parse(row.subject.id)
            : commentId,
        actorId: row.actorKind === "system" ? null : ActorId.parse(row.actorId),
        pullRequestUrl: row.pullRequestUrl,
        pullRequestHeadSha: headSha,
        createdAt: row.occurredAt,
      });
    }
  }
  if (rows.length > 0) {
    await lockTaskRows(
      tx,
      [...new Set(rows.map((row) => row.taskId))],
      "key share",
    );
  }
  const inserted: NewNotification[] = [];
  for (let start = 0; start < rows.length; start += insertBatch) {
    inserted.push(
      ...(await tx
        .insert(notification)
        .values(rows.slice(start, start + insertBatch))
        .onConflictDoNothing()
        .returning({
          id: notification.id,
          userId: notification.userId,
          type: notification.type,
          eventSeq: notification.eventSeq,
        })),
    );
  }
  const handoffs = inserted.flatMap(({ type, id }) =>
    type === "taskReturnedToYou" || type === "taskDelegatedToYou" ? [id] : [],
  );
  if (handoffs.length)
    await readUndoneHandoffs(
      tx,
      sql`SELECT task_id, actor_id, (data #>> '{object,version}')::int, data #>> '{object,assigneeId}'
        FROM ${event} WHERE type = 'task.delegated' AND actor_kind = 'human'
          AND data #>> '{object,holderId}' = actor_id::text AND data #>> '{handoff,id}' IS NULL`,
      inArray(notification.id, handoffs),
    );
  if (rows.length > 0) {
    await archivePastCap(tx, [...new Set(rows.map((row) => row.userId))]);
  }
  await readAnsweredMentions(
    tx,
    events.flatMap(({ type, subject, seq, actorKind, resolver }) =>
      actorKind === "human" &&
      (type === "comment.created" ||
        (type === "comment.resolution_changed" && resolver))
        ? [{ id: subject.id, beforeSeq: seq, resolver }]
        : [],
    ),
  );
  await queuePushDeliveries(tx, inserted);
  await tx.update(notificationFanout).set({ fanoutSeq: lastRead.seq });
  return { queued: rows.length, more: batch.length === batchSize };
}

async function archivePastCap(
  tx: Transaction,
  userIds: readonly string[],
): Promise<void> {
  await updateInIdOrder(
    tx,
    sql`${notification.archivedAt} IS NULL AND ${notification.id} IN (SELECT id FROM (
          SELECT n.id, row_number() OVER (PARTITION BY n.user_id ORDER BY n.event_seq DESC) AS newer
          FROM ${notification} n JOIN ${task} ON ${task.id} = n.task_id
          WHERE n.user_id IN ${userIds} AND n.archived_at IS NULL
            AND ${activeTeam(task.projectId)}
        ) ranked WHERE ranked.newer > ${inboxCap})`,
    archivedNow,
  );
}
