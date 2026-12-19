import { and, desc, eq, ne, or, type SQL, sql } from "drizzle-orm";
import type { Transaction } from "../db/client.ts";
import { authAudit, failureLimitAddress } from "../db/schema.ts";
import {
  lockWindowKey,
  windowFullForSeconds,
  withinWindow,
} from "../db/sliding-window.ts";
import { audit } from "./audit.ts";
import type { ClientInfo } from "./sessions.ts";

export const failureLimits = {
  "account-ip": 10,
  account: 30,
  ip: 100,
} as const;

type FailureLimit = keyof typeof failureLimits;

export const failureWindowMinutes = 15;

const blockReason = "too-many-attempts";

export type Attempt =
  | { action: "login"; detail: { email: string } }
  | { action: "clientAuth"; detail: { clientId: string } }
  | { action: "setup"; detail: Record<string, never> };

function accountOf(attempt: Attempt): { field: string; value: string } | null {
  if (attempt.action === "setup") return null;
  return attempt.action === "login"
    ? { field: "email", value: attempt.detail.email }
    : { field: "clientId", value: attempt.detail.clientId };
}

const refusedAttempt = and(
  ne(authAudit.outcome, "success"),
  sql`${authAudit.detail} ->> 'reason' IS DISTINCT FROM ${blockReason}`,
);

async function recordBlock(
  tx: Transaction,
  attempt: Attempt,
  client: ClientInfo,
  limit: FailureLimit,
  sameKey: SQL | undefined,
): Promise<void> {
  const block = { reason: blockReason, limit };
  const [latest] = await tx
    .select({ reason: sql<string | null>`${authAudit.detail} ->> 'reason'` })
    .from(authAudit)
    .where(
      and(
        sameKey,
        or(
          refusedAttempt,
          sql`${authAudit.detail} @> ${JSON.stringify(block)}::jsonb`,
        ),
        withinWindow(authAudit.at, failureWindowMinutes),
      ),
    )
    .orderBy(desc(authAudit.at))
    .limit(1);
  if (latest?.reason === blockReason) return;
  await audit(tx, {
    action: attempt.action,
    outcome: "denied",
    client,
    detail: { ...attempt.detail, ...block },
  });
}

export async function enforceFailureLimits(
  tx: Transaction,
  attempt: Attempt,
  client: ClientInfo,
): Promise<number | null> {
  const { ip } = client;
  const account = accountOf(attempt);
  if (account) {
    await lockWindowKey(tx, `${attempt.action}:account:${account.value}`);
  }
  const clientKey = failureLimitAddress(sql`${ip}::inet`);
  await lockWindowKey(
    tx,
    sql`${`${attempt.action}:ip:`} || coalesce(${clientKey}::text, '')`,
  );
  const sameAction = eq(authAudit.action, attempt.action);
  const rowKey = failureLimitAddress(authAudit.ip);
  const sameIp =
    ip === null ? sql`${rowKey} IS NULL` : sql`${rowKey} = ${clientKey}`;
  const keys: [FailureLimit, SQL | undefined][] = [];
  if (account) {
    const { field, value } = account;
    const sameAccount = sql`${authAudit.detail} ->> ${sql.raw(`'${field}'`)} = ${value}`;
    keys.push(
      ["account-ip", and(sameAction, sameAccount, sameIp)],
      ["account", and(sameAction, sameAccount)],
    );
  }
  keys.push(["ip", and(sameAction, sameIp)]);
  const countedAttempt =
    attempt.action === "setup"
      ? eq(authAudit.outcome, "failure")
      : refusedAttempt;
  let retryAfter: number | null = null;
  for (const [limit, sameKey] of keys) {
    const blockedFor = await windowFullForSeconds(tx, {
      table: authAudit,
      at: authAudit.at,
      counted: and(sameKey, countedAttempt),
      limit: failureLimits[limit],
      minutes: failureWindowMinutes,
    });
    if (blockedFor === null) continue;
    await recordBlock(tx, attempt, client, limit, sameKey);
    retryAfter = Math.max(retryAfter ?? 0, blockedFor);
  }
  return retryAfter;
}
