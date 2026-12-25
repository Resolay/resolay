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

type FailureLimit = keyof typeof failureLimits | "browser";

export const signInFailureLimit = 10;

export const signInFailureWindowMinutes = 60;

export const accountFailureLimit = 10;

type AccountFailureReason = "totp" | "password";

export const failureWindowMinutes = 15;

export const accountFailureTime = sql`statement_timestamp()`;

const blockReason = "too-many-attempts";

export type Attempt =
  | { action: "login"; detail: { email: string; browser?: string } }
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
  minutes: number,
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
        withinWindow(authAudit.at, minutes, asOf),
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
  const browser =
    attempt.action === "login" ? (attempt.detail.browser ?? null) : undefined;
  const clientKey = failureLimitAddress(sql`${ip}::inet`);
  if (!browser) {
    if (account) {
      await lockWindowKey(tx, `${attempt.action}:account:${account.value}`);
    }
    await lockWindowKey(
      tx,
      sql`${`${attempt.action}:ip:`} || coalesce(${clientKey}::text, '')`,
    );
  }
  const sameAction = and(
    eq(authAudit.action, attempt.action),
    browser === undefined
      ? undefined
      : sql`${authAudit.detail} ->> 'via' IS DISTINCT FROM 'sign-in-link' AND ${authAudit.detail} ->> 'browser' IS NOT DISTINCT FROM ${browser}`,
  );
  const rowKey = failureLimitAddress(authAudit.ip);
  const sameIp =
    ip === null ? sql`${rowKey} IS NULL` : sql`${rowKey} = ${clientKey}`;
  const keys: [FailureLimit, SQL | undefined, number, number][] = [];
  if (account) {
    const { field, value } = account;
    const sameAccount = and(
      sameAction,
      sql`${authAudit.detail} ->> ${sql.raw(`'${field}'`)} = ${value}`,
    );
    if (browser === undefined) {
      keys.push(
        [
          "account-ip",
          and(sameAccount, sameIp),
          failureLimits["account-ip"],
          failureWindowMinutes,
        ],
        ["account", sameAccount, failureLimits.account, failureWindowMinutes],
      );
    } else {
      keys.push([
        browser ? "browser" : "account",
        sameAccount,
        signInFailureLimit,
        signInFailureWindowMinutes,
      ]);
    }
  }
  if (!browser) {
    keys.push([
      "ip",
      and(sameAction, sameIp),
      failureLimits.ip,
      failureWindowMinutes,
    ]);
  }
  const countedAttempt =
    attempt.action === "setup"
      ? eq(authAudit.outcome, "failure")
      : refusedAttempt;
  let retryAfter: number | null = null;
  for (const [limit, sameKey, failures, minutes] of keys) {
    const blockedFor = await windowFullForSeconds(tx, {
      table: authAudit,
      at: authAudit.at,
      counted: and(sameKey, countedAttempt),
      limit: failures,
      minutes,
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
      minutes,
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
  const sameAccount = and(
    eq(authAudit.userId, attempt.userId),
    ne(authAudit.action, "login"),
  );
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
    failureWindowMinutes,
    accountFailureTime,
  );
  return blockedFor;
}
