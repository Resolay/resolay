import { ActorId, CommentId, TaskId } from "@resolay/schema";
import { asc, gt, inArray, max, sql } from "drizzle-orm";
import type { Database, Transaction } from "../db/client.ts";
import { lockNotificationFanOut } from "../db/locks.ts";
import { archivedNow } from "../db/notifications.ts";
import { event, notification, notificationFanout } from "../db/schema.ts";
import { type NewNotification, queuePushDeliveries } from "../push/fan-out.ts";
import { type Viewer, visibleColumns, visibleTo } from "./matching.ts";
import { viewerOf } from "./viewer.ts";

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
};

export async function fanOutNotifications(db: Database): Promise<number> {
  return db.transaction(async (tx) => {
    const [cursor] = await tx
      .select({ fanoutSeq: notificationFanout.fanoutSeq })
      .from(notificationFanout)
      .for("update", { skipLocked: true });
    if (!cursor) return 0;
    const fannedOut = await fanOutEventsAfter(
      tx,
      cursor.fanoutSeq,
      fanOutBatch,
    );
    return fannedOut?.notifications ?? 0;
  });
}

export async function fanOutEveryEventSoFar(
  tx: Transaction,
  batchSize: number = fanOutBatch,
): Promise<void> {
  let fanoutSeq = await lockNotificationFanOut(tx);
  if (fanoutSeq === null) return;
  const [newest] = await tx.select({ seq: max(event.seq) }).from(event);
  while (fanoutSeq < (newest?.seq ?? 0)) {
    const fannedOut = await fanOutEventsAfter(tx, fanoutSeq, batchSize);
    if (!fannedOut) return;
    fanoutSeq = fannedOut.lastSeq;
  }
}

async function fanOutEventsAfter(
  tx: Transaction,
  fanoutSeq: number,
  batchSize: number,
): Promise<{ notifications: number; lastSeq: number } | null> {
  const events = await tx
    .select(inboxColumns)
    .from(event)
    .where(gt(event.seq, fanoutSeq))
    .orderBy(asc(event.seq))
    .limit(batchSize);
  const lastRead = events.at(-1);
  if (!lastRead) return null;
  const viewers = new Map<string, Viewer>();
  const viewer = async (userId: string) => {
    const known = viewers.get(userId) ?? (await viewerOf(tx, userId));
    viewers.set(userId, known);
    return known;
  };
  const rows: (typeof notification.$inferInsert)[] = [];
  for (const row of events) {
    if (row.taskId === null) continue;
    for (const { userId, type } of row.notifications) {
      const recipient = await viewer(userId);
      if (!visibleTo(recipient, row)) continue;
      rows.push({
        userId,
        eventSeq: row.seq,
        type,
        taskId: TaskId.parse(row.taskId),
        commentId:
          row.subject.type === "comment"
            ? CommentId.parse(row.subject.id)
            : null,
        actorId: row.actorKind === "system" ? null : ActorId.parse(row.actorId),
        createdAt: row.occurredAt,
      });
    }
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
  if (rows.length > 0) {
    await archivePastCap(tx, [...new Set(rows.map((row) => row.userId))]);
  }
  await queuePushDeliveries(tx, inserted);
  await tx.update(notificationFanout).set({ fanoutSeq: lastRead.seq });
  return { notifications: rows.length, lastSeq: lastRead.seq };
}

async function archivePastCap(
  tx: Transaction,
  userIds: readonly string[],
): Promise<void> {
  await tx
    .update(notification)
    .set(archivedNow)
    .where(
      inArray(
        notification.id,
        sql`(SELECT id FROM (
          SELECT n.id, row_number() OVER (PARTITION BY n.user_id ORDER BY n.event_seq DESC) AS newer
          FROM ${notification} n
          WHERE n.user_id IN ${userIds} AND n.archived_at IS NULL
        ) ranked WHERE ranked.newer > ${inboxCap})`,
      ),
    );
}
