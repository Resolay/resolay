import { sql } from "drizzle-orm";
import type { Transaction } from "./client.ts";

const lockSpace = { taskGraph: 1 } as const;

export async function lockTaskGraph(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.taskGraph}::integer, 0)`,
  );
}

export async function tryLockIdempotencyKey(
  tx: Transaction,
  actorId: string,
  key: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${actorId} || ':' || ${key}, 0)) AS locked`,
  );
  return rows[0]?.locked === true;
}
