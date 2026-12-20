import type { AuditEntryType } from "@resolay/schema";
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

export const accountFailureLimit = 10;

type AccountFailureReason = "totp" | "password";

export const failureWindowMinutes = 15;

export const accountFailureTime = sql`statement_timestamp()`;

const blockReason = "too-many-attempts";

export type Attempt =
  | { action: "login"; detail: { email: string } }
  | { action: "clientAuth"; detail: { clientId: string } }
  | { action: "setup"; detail: Record<string, never> };

export type AccountAttempt = {
  action: AuditEntryType;
  userId: string;
  detail: Record<string, unknown>;
};

export type TwoFactorAttempt = AccountAttempt & {
  action: "totpEnable" | "totpDisable" | "recoveryCodesRegenerate";
};

type AddressLimitedAttempt = Attempt | TwoFactorAttempt;

type BlockedAttempt = {
  action: AuditEntryType;
  userId?: string;
  detail: Record<string, unknown>;
};

function accountOf(
  attempt: AddressLimitedAttempt,
): { field: string; value: string } | null {
  if (attempt.action === "login") {
    return { field: "email", value: attempt.detail.email };
  }
  if (attempt.action === "clientAuth") {
    return { field: "clientId", value: attempt.detail.clientId };
  }
  return null;
}

const refusedAttempt = and(
  ne(authAudit.outcome, "success"),
  sql`${authAudit.detail} ->> 'reason' IS DISTINCT FROM ${blockReason}`,
);

async function recordBlock(
  tx: Transaction,
  attempt: BlockedAttempt,
  client: ClientInfo,
  limit: FailureLimit | `account-${AccountFailureReason}`,
  sameKey: SQL | undefined,
  counted: SQL | undefined,
  asOf?: SQL,
): Promise<void> {
  const block = { reason: blockReason, limit };
  const [latest] = await tx
    .select({ reason: sql<string | null>`${authAudit.detail} ->> 'reason'` })
    .from(authAudit)
    .where(
      and(
        sameKey,
        or(
          counted,
          sql`${authAudit.detail} @> ${JSON.stringify(block)}::jsonb`,
        ),
        withinWindow(authAudit.at, failureWindowMinutes, asOf),
      ),
    )
    .orderBy(desc(authAudit.at), desc(authAudit.id))
    .limit(1);
  if (latest?.reason === blockReason) return;
  await audit(tx, {
    action: attempt.action,
    at: asOf,
    outcome: "denied",
    userId: attempt.userId ?? null,
    client,
    detail: { ...attempt.detail, ...block },
  });
}

export async function enforceFailureLimits(
  tx: Transaction,
  attempt: AddressLimitedAttempt,
  client: ClientInfo,
  asOf?: SQL,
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
  const sameAction = and(
    eq(authAudit.action, attempt.action),
    attempt.action === "login"
      ? sql`${authAudit.detail} ->> 'via' IS DISTINCT FROM 'sign-in-link'`
      : undefined,
  );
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
      ...(asOf === undefined ? {} : { asOf }),
    });
    if (blockedFor === null) continue;
    await recordBlock(
      tx,
      attempt,
      client,
      limit,
      sameKey,
      countedAttempt,
      asOf,
    );
    retryAfter = Math.max(retryAfter ?? 0, blockedFor);
  }
  return retryAfter;
}

export function lockAccountFailureLimit(
  tx: Transaction,
  userId: string,
): Promise<void> {
  return lockWindowKey(tx, `account-failures:${userId}`);
}

export async function enforceAccountFailureLimit(
  tx: Transaction,
  attempt: AccountAttempt,
  reason: AccountFailureReason,
  client: ClientInfo,
): Promise<number | null> {
  await lockAccountFailureLimit(tx, attempt.userId);
  const sameAccount = eq(authAudit.userId, attempt.userId);
  const failedForReason = and(
    eq(authAudit.outcome, "failure"),
    sql`${authAudit.detail} ->> 'reason' = ${reason}`,
  );
  const blockedFor = await windowFullForSeconds(tx, {
    table: authAudit,
    at: authAudit.at,
    counted: and(sameAccount, failedForReason),
    limit: accountFailureLimit,
    minutes: failureWindowMinutes,
    asOf: accountFailureTime,
  });
  if (blockedFor === null) return null;
  await recordBlock(
    tx,
    attempt,
    client,
    `account-${reason}`,
    sameAccount,
    failedForReason,
    accountFailureTime,
  );
  return blockedFor;
}
