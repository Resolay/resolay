import { and, eq, ne, sql } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { authAudit } from "../db/schema.ts";
import { limitedForSeconds } from "../db/sliding-window.ts";

export const failureLimit = 10;
export const failureWindowMinutes = 15;

export type Attempt =
  | { action: "login"; detail: { email: string } }
  | { action: "client-auth"; detail: { clientId: string } };

export async function blockedForSeconds(
  tx: Transaction,
  { action, detail }: Attempt,
  ip: string | null,
): Promise<number | null> {
  return limitedForSeconds(tx, {
    lockKey: `${action}:${Object.values(detail).join()}:${ip ?? ""}`,
    table: authAudit,
    at: authAudit.at,
    counted: and(
      eq(authAudit.action, action),
      ne(authAudit.outcome, "success"),
      sql`${authAudit.detail} @> ${JSON.stringify(detail)}::jsonb`,
      sql`${authAudit.ip} IS NOT DISTINCT FROM ${ip}::inet`,
    ),
    limit: failureLimit,
    minutes: failureWindowMinutes,
  });
}
