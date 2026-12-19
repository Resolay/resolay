import { type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Queryable } from "../db/client.ts";
import { failureLimitAddress, rateLimitBucket } from "../db/schema.ts";
import type { AppEnv, Caller } from "./caller.ts";

export type Clock = () => Date;

export const requestsPerHour = {
  human: 2500,
  agent: 5000,
  unauthenticated: 600,
} as const;

export type Bucket = { key: string | SQL; requestsPerHour: number };

const secondsPerHour = 3600;

export function addressBucket(ip: string | null): Bucket {
  const address = failureLimitAddress(sql`${ip}::inet`);
  return {
    key: sql`'ip:' || coalesce(${address}::text, '')`,
    requestsPerHour: requestsPerHour.unauthenticated,
  };
}

export function bucketOf(
  caller: Caller | null,
  ip: string | null,
): Bucket | null {
  if (!caller) return addressBucket(ip);
  switch (caller.credential.kind) {
    case "session":
      return null;
    case "token":
      return {
        key: `actor:${caller.actor.id}`,
        requestsPerHour: requestsPerHour[caller.actor.kind],
      };
  }
}

export type Spend = {
  limit: number;
  remaining: number;
  resetAt: number;
} & ({ allowed: true } | { allowed: false; retryAfterSeconds: number });

export async function spendRequest(
  db: Queryable,
  bucket: Bucket,
  now: Date,
): Promise<Spend> {
  const limit = bucket.requestsPerHour;
  const at = sql`${now.toISOString()}::timestamptz`;
  const drained = sql`greatest(0, b.level - (greatest(0, extract(epoch FROM ${at} - b.updated_at)) * ${limit}::int / ${secondsPerHour}::int)::double precision)`;
  const spent = await db.execute<{ level: number }>(sql`
    INSERT INTO ${rateLimitBucket} AS b (key, level, updated_at)
    VALUES (${bucket.key}, 1, ${at})
    ON CONFLICT (key) DO UPDATE
      SET level = ${drained} + 1, updated_at = ${at}
      WHERE ${drained} + 1 <= ${limit}::int
    RETURNING level`);
  const allowed = spent.rows[0];
  const level =
    allowed?.level ??
    (
      await db.execute<{ level: number }>(
        sql`SELECT ${drained} AS level FROM ${rateLimitBucket} AS b WHERE key = ${bucket.key}`,
      )
    ).rows[0]?.level ??
    limit;
  const reading = {
    limit,
    remaining: Math.max(0, Math.floor(limit - level)),
    resetAt: now.getTime() + Math.ceil((level * secondsPerHour * 1000) / limit),
  };
  return allowed
    ? { ...reading, allowed: true }
    : {
        ...reading,
        allowed: false,
        retryAfterSeconds: Math.ceil(
          ((level + 1 - limit) * secondsPerHour) / limit,
        ),
      };
}

export async function admitRequest(
  c: Context<AppEnv>,
  db: Queryable,
  bucket: Bucket,
  now: Date,
): Promise<boolean> {
  const spend = await spendRequest(db, bucket, now);
  c.header("x-ratelimit-requests-limit", String(spend.limit));
  c.header("x-ratelimit-requests-remaining", String(spend.remaining));
  c.header("x-ratelimit-requests-reset", String(spend.resetAt));
  if (!spend.allowed) {
    c.header("retry-after", String(spend.retryAfterSeconds));
  }
  return spend.allowed;
}
