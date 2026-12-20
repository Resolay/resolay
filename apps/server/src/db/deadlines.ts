import { sql } from "drizzle-orm";
import { one, type Transaction } from "./client.ts";

export async function stillBefore(
  tx: Transaction,
  deadline: Date,
): Promise<boolean> {
  const { rows } = await tx.execute<{ live: boolean }>(
    sql`SELECT ${deadline.toISOString()}::timestamptz > clock_timestamp() AS live`,
  );
  return one(rows).live;
}
