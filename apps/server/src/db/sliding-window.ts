import { and, desc, gt, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Transaction } from "./client.ts";

export type SlidingWindow = {
  lockKey: string;
  table: PgTable;
  at: PgColumn;
  counted: SQL | undefined;
  limit: number;
  minutes: number;
};

export async function limitedForSeconds(
  tx: Transaction,
  { lockKey, table, at, counted, limit, minutes }: SlidingWindow,
): Promise<number | null> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );
  const window = sql`make_interval(mins => ${minutes})`;
  const [oldestCounted] = await tx
    .select({
      limitedFor: sql<number>`ceil(extract(epoch FROM ${at} + ${window} - now()))::int`,
    })
    .from(table)
    .where(and(counted, gt(at, sql`now() - ${window}`)))
    .orderBy(desc(at))
    .offset(limit - 1)
    .limit(1);
  return oldestCounted ? oldestCounted.limitedFor : null;
}
