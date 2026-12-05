import { and, count, eq, gt, max, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";

export const loginFailureLimit = 10;
export const loginWindowMinutes = 15;

export function loginAttemptDetail(email: string): { email: string } {
  return { email };
}

export async function loginBlockedForSeconds(
  db: Queryable,
  email: string,
  ip: string | null,
): Promise<number | null> {
  const window = sql`make_interval(mins => ${loginWindowMinutes})`;
  const [row] = await db
    .select({
      failures: count(),
      retryAfter: sql<number>`ceil(extract(epoch FROM ${max(authAudit.at)} + ${window} - now()))::int`,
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
    );
  return row && row.failures >= loginFailureLimit ? row.retryAfter : null;
}
