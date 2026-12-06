import { and, desc, eq, gt, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";

export const failureLimit = 10;
export const failureWindowMinutes = 15;

export type Attempt =
  | { action: "login"; detail: { email: string } }
  | { action: "client-auth"; detail: { clientId: string } };

export async function lockAttempts(
  tx: Transaction,
  { action, detail }: Attempt,
  ip: string | null,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${action}:${Object.values(detail).join()}:${ip ?? ""}`}, 0))`,
  );
}

export async function blockedForSeconds(
  db: Queryable,
  { action, detail }: Attempt,
  ip: string | null,
): Promise<number | null> {
  const window = sql`make_interval(mins => ${failureWindowMinutes})`;
  const [oldestCounted] = await db
    .select({
      blockedFor: sql<number>`ceil(extract(epoch FROM ${authAudit.at} + ${window} - now()))::int`,
    })
    .from(authAudit)
    .where(
      and(
        eq(authAudit.action, action),
        eq(authAudit.outcome, "failure"),
        sql`${authAudit.detail} @> ${JSON.stringify(detail)}::jsonb`,
        sql`${authAudit.ip} IS NOT DISTINCT FROM ${ip}::inet`,
        gt(authAudit.at, sql`now() - ${window}`),
      ),
    )
    .orderBy(desc(authAudit.at))
    .offset(failureLimit - 1)
    .limit(1);
  return oldestCounted ? oldestCounted.blockedFor : null;
}
