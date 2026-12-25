import { ActorId, CommentId, TaskId } from "@resolay/schema";
import { and, asc, gt, inArray, lte, max, sql } from "drizzle-orm";
import type { Database, Transaction } from "../db/client.ts";
import { archivedNow, updateInIdOrder } from "../db/notifications.ts";
import { event, notification, notificationFanout } from "../db/schema.ts";
import { lockTaskRows } from "../db/tasks.ts";
import { type NewNotification, queuePushDeliveries } from "../push/fan-out.ts";
import { type Viewer, visibleColumns, visibleTo } from "./matching.ts";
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
};

export async function fanOutNotifications(db: Database): Promise<number> {
  return db.transaction(async (tx) => {
    const [cursor] = await tx
      .select({ fanoutSeq: notificationFanout.fanoutSeq })
      .from(notificationFanout)
      .for("update", { skipLocked: true });
    if (!cursor) return 0;
    return (await fanOutEventsAfter(tx, cursor.fanoutSeq)) ?? 0;
  });
}

export async function newestEventSeq(tx: Transaction): Promise<number> {
  const [newest] = await tx.select({ seq: max(event.seq) }).from(event);
  return newest?.seq ?? 0;
}

export async function fanOutEventsAfter(
  tx: Transaction,
  fanoutSeq: number,
  batchSize: number = fanOutBatch,
  through?: number,
): Promise<number | null> {
  const events = await tx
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
  const lastRead = events.at(-1);
  if (!lastRead) return null;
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
  if (rows.length > 0) {
    await archivePastCap(tx, [...new Set(rows.map((row) => row.userId))]);
  }
  await queuePushDeliveries(tx, inserted);
  await tx.update(notificationFanout).set({ fanoutSeq: lastRead.seq });
  return rows.length;
}

async function archivePastCap(
  tx: Transaction,
  userIds: readonly string[],
): Promise<void> {
  await updateInIdOrder(
    tx,
    inArray(
      notification.id,
      sql`(SELECT id FROM (
          SELECT n.id, row_number() OVER (PARTITION BY n.user_id ORDER BY n.event_seq DESC) AS newer
          FROM ${notification} n
          WHERE n.user_id IN ${userIds} AND n.archived_at IS NULL
        ) ranked WHERE ranked.newer > ${inboxCap})`,
    ),
    archivedNow,
  );
}
