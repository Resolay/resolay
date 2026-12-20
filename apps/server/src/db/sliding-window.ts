import { and, desc, gt, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Transaction } from "./client.ts";

export type SlidingWindow = {
  table: PgTable;
  at: PgColumn;
  counted: SQL | undefined;
  limit: number;
  minutes: number;
  asOf?: SQL;
};

export async function lockWindowKey(
  tx: Transaction,
  lockKey: string | SQL,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );
}

function windowLength(minutes: number): SQL {
  return sql`make_interval(mins => ${minutes})`;
}

export function withinWindow(
  at: PgColumn,
  minutes: number,
  asOf: SQL = sql`(SELECT clock_timestamp())`,
): SQL {
  return gt(at, sql`${asOf} - ${windowLength(minutes)}`);
}

export async function windowFullForSeconds(
  tx: Transaction,
  { table, at, counted, limit, minutes, asOf }: SlidingWindow,
): Promise<number | null> {
  const clock = sql`window_clock.at`;
  const [oldestCounted] = await tx
    .select({
      limitedFor: sql<number>`ceil(extract(epoch FROM ${at} + ${windowLength(minutes)} - ${clock}))::int`,
    })
    .from(table)
    .crossJoin(
      sql`(SELECT ${asOf ?? sql`clock_timestamp()`} AS at) AS window_clock`,
    )
    .where(and(counted, withinWindow(at, minutes, clock)))
    .orderBy(desc(at))
    .offset(limit - 1)
    .limit(1);
  return oldestCounted ? oldestCounted.limitedFor : null;
}

export async function limitedForSeconds(
  tx: Transaction,
  { lockKey, ...window }: SlidingWindow & { lockKey: string },
): Promise<number | null> {
  await lockWindowKey(tx, lockKey);
  return windowFullForSeconds(tx, window);
}
