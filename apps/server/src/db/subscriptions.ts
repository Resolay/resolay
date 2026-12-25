import type { ActorId, TaskId } from "@resolay/schema";
import { and, asc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { Reader } from "../auth/scopes.ts";
import type { Queryable } from "./client.ts";
import { actorSummaries, readsTeam } from "./projects.ts";
import { actor, appUser, task, taskSubscriber } from "./schema.ts";

export function canReadTask(userId: SQL | ActorId, taskId: SQL | TaskId): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${appUser} u JOIN ${actor} a ON a.id = u.actor_id
    JOIN ${task} t ON t.id = ${taskId}
    WHERE u.actor_id = ${userId} AND a.deactivated_at IS NULL
      AND ${readsTeam({ account: sql`u.actor_id`, visits: true }, sql`t.project_id`)})`;
}

export async function subscribeReaders(
  db: Queryable,
  wanted: readonly { taskId: TaskId; userId: ActorId }[],
): Promise<void> {
  if (wanted.length === 0) return;
  const pairs = sql.join(
    wanted.map(({ taskId, userId }) => sql`(${taskId}::uuid, ${userId}::uuid)`),
    sql`, `,
  );
  await db.execute(sql`
    INSERT INTO ${taskSubscriber} (task_id, user_id)
    SELECT w.task_id, w.user_id FROM (VALUES ${pairs}) AS w(task_id, user_id)
    WHERE ${canReadTask(sql`w.user_id`, sql`w.task_id`)}
    ON CONFLICT DO NOTHING`);
}

export async function subscribersOf(
  db: Queryable,
  taskIds: readonly TaskId[],
): Promise<Map<string, ActorId[]>> {
  if (taskIds.length === 0) return new Map();
  const rows = await db
    .select({ taskId: taskSubscriber.taskId, userId: taskSubscriber.userId })
    .from(taskSubscriber)
    .where(inArray(taskSubscriber.taskId, [...new Set(taskIds)]));
  const byTask = new Map<string, ActorId[]>();
  for (const { taskId, userId } of rows) {
    const listed = byTask.get(taskId) ?? [];
    listed.push(userId);
    byTask.set(taskId, listed);
  }
  return byTask;
}

export async function peopleAmong(
  db: Queryable,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(inArray(appUser.actorId, [...new Set(ids)]));
  return new Set(rows.map((row) => row.id));
}

export function readingSubscribersAfter(
  db: Queryable,
  reader: Reader,
  taskId: TaskId,
  after: string | null,
  limit: number,
) {
  return actorSummaries(db)
    .innerJoin(taskSubscriber, eq(taskSubscriber.userId, actor.id))
    .innerJoin(task, eq(task.id, taskSubscriber.taskId))
    .where(
      and(
        eq(taskSubscriber.taskId, taskId),
        readsTeam(reader, task.projectId),
        canReadTask(sql`${taskSubscriber.userId}`, taskId),
        after === null
          ? undefined
          : gt(taskSubscriber.userId, after as ActorId),
      ),
    )
    .orderBy(asc(taskSubscriber.userId))
    .limit(limit + 1);
}
