import { and, desc, eq, gt, sql } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";

export const loginFailureLimit = 10;
export const loginWindowMinutes = 15;

export function loginAttemptDetail(email: string): { email: string } {
  return { email };
}

export async function lockLoginAttempts(
  tx: Transaction,
  email: string,
  ip: string | null,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`login:${email}:${ip ?? ""}`}, 0))`,
  );
}

export async function loginBlockedForSeconds(
  db: Queryable,
  email: string,
  ip: string | null,
): Promise<number | null> {
  const window = sql`make_interval(mins => ${loginWindowMinutes})`;
  const [oldestCounted] = await db
    .select({
      blockedFor: sql<number>`ceil(extract(epoch FROM ${authAudit.at} + ${window} - now()))::int`,
    })
    .from(authAudit)
    .where(
      and(
        eq(authAudit.action, "login"),
        eq(authAudit.outcome, "failure"),
        sql`${authAudit.detail} @> ${JSON.stringify(loginAttemptDetail(email))}::jsonb`,
        sql`${authAudit.ip} IS NOT DISTINCT FROM ${ip}::inet`,
        gt(authAudit.at, sql`now() - ${window}`),
      ),
    )
    .orderBy(desc(authAudit.at))
    .offset(loginFailureLimit - 1)
    .limit(1);
  return oldestCounted ? oldestCounted.blockedFor : null;
}
