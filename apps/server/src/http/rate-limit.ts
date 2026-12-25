import { and, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import { type Database, one, type Queryable } from "../db/client.ts";
import { queryFailure } from "../db/query-failure.ts";
import { failureLimitAddress, rateLimitBucket } from "../db/schema.ts";
import type { AppEnv, Caller } from "./caller.ts";

export type Clock = () => Date;

export const requestsPerHour = {
  human: 2500,
  agent: 5000,
  oauth: 5000,
  unauthenticated: 600,
} as const;

export type Bucket = { key: string | SQL; requestsPerHour: number };

const secondsPerHour = 3600;

const roundingTolerance = 1e-6;

function addressKey(kind: string, ip: string | null): SQL {
  const address = failureLimitAddress(sql`${ip}::inet`);
  return sql`${kind}::text || ':' || coalesce(${address}::text, '')`;
}

export function addressBucket(ip: string | null): Bucket {
  return {
    key: addressKey("ip", ip),
    requestsPerHour: requestsPerHour.unauthenticated,
  };
}

export function refusedDeliveryBucket(ip: string | null): Bucket {
  return { key: addressKey("github-webhook", ip), requestsPerHour: 60 };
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
    case "oauth":
      return {
        key: `oauth:${caller.actor.id}`,
        requestsPerHour: requestsPerHour.oauth,
      };
  }
}

export function chatTestBucket(actorId: string) {
  return { key: `chat-test:${actorId}`, requestsPerHour: 180, burst: 3 };
}

export type Spend = {
  limit: number;
  remaining: number;
  resetAt: number;
} & ({ allowed: true } | { allowed: false; retryAfterSeconds: number });

function levelsOf(bucket: Bucket & { burst?: number }, now: Date) {
  const limit = bucket.burst ?? bucket.requestsPerHour;
  const at = sql`${now.toISOString()}::timestamptz`;
  const drained = (row: "b" | "old") => {
    const stored = sql.raw(row);
    return sql`greatest(0, ${stored}.level - (greatest(0, extract(epoch FROM ${at} - ${stored}.updated_at)) * ${bucket.requestsPerHour}::int / ${secondsPerHour}::int)::double precision)`;
  };
  const fits = (row: "b" | "old") =>
    sql`${drained(row)} + 1 <= ${limit}::int + ${roundingTolerance}::double precision`;
  return { limit, at, drained, fits };
}

export async function isSpent(
  db: Queryable,
  bucket: Bucket,
  now: Date,
): Promise<boolean> {
  const { fits } = levelsOf(bucket, now);
  const { rows } = await db.execute(
    sql`SELECT FROM ${rateLimitBucket} AS b WHERE b.key = ${bucket.key} AND NOT ${fits("b")}`,
  );
  return rows.length > 0;
}

export async function spendRequest(
  db: Queryable,
  bucket: Bucket & { burst?: number },
  now: Date,
): Promise<Spend> {
  const { limit, at, drained, fits } = levelsOf(bucket, now);
  const { rows } = await db.execute<{
    level: number;
    levelAt: number;
    allowed: boolean;
  }>(sql`
    INSERT INTO ${rateLimitBucket} AS b (key, level, updated_at)
    VALUES (${bucket.key}, 1, ${at})
    ON CONFLICT (key) DO UPDATE
      SET level = CASE WHEN ${fits("b")} THEN least(${limit}::int, ${drained("b")} + 1) ELSE ${drained("b")} END,
          updated_at = greatest(b.updated_at, ${at})
    RETURNING new.level AS level,
      (extract(epoch FROM new.updated_at) * 1000)::double precision AS "levelAt",
      (old.key IS NULL OR ${fits("old")}) AS allowed`);
  const { level, levelAt, allowed } = one(rows);
  const msPerRequest = (secondsPerHour * 1000) / bucket.requestsPerHour;
  const roundedUp = (value: number) => Math.ceil(value - roundingTolerance);
  const resetAt = levelAt + roundedUp(level * msPerRequest);
  if (allowed) {
    const remaining = Math.floor(limit - level + roundingTolerance);
    return { limit, remaining, resetAt, allowed };
  }
  const oneFitsAt = levelAt + (level + 1 - limit) * msPerRequest;
  const retryAfterSeconds = Math.max(
    1,
    roundedUp((oneFitsAt - now.getTime()) / 1000),
  );
  return { limit, remaining: 0, resetAt, allowed, retryAfterSeconds };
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

export type CountedSurface = "api" | "registration" | "tokenEndpoint";

const tokenEndpoints = new Set(["/oauth/token", "/oauth/revoke"]);

export function countedSurface(path: string): CountedSurface | null {
  const normalized = path.toLowerCase().replace(/\/{2,}/g, "/");
  if (tokenEndpoints.has(normalized)) return "tokenEndpoint";
  if (normalized === "/oauth/register") return "registration";
  const counted =
    normalized === "/api/v1" ||
    normalized.startsWith("/api/v1/") ||
    normalized.startsWith("/oauth/");
  return counted ? "api" : null;
}

const replicaClockMarginMinutes = 5;
const idleBucketBatch = 20_000;
const idleBucketPruneIntervalMs = 60_000;
const fullBatchPauseMs = 1_000;

export async function pruneIdleBuckets(
  db: Database,
  now: Date,
  batch: number = idleBucketBatch,
): Promise<number> {
  const idle = lte(
    rateLimitBucket.updatedAt,
    sql`${now.toISOString()}::timestamptz - make_interval(hours => 1, mins => ${replicaClockMarginMinutes})`,
  );
  const pruned = await db
    .delete(rateLimitBucket)
    .where(
      and(
        inArray(
          rateLimitBucket.key,
          db
            .select({ key: rateLimitBucket.key })
            .from(rateLimitBucket)
            .where(idle)
            .limit(batch),
        ),
        idle,
      ),
    )
    .returning({ key: rateLimitBucket.key });
  return pruned.length;
}

export function startPruningIdleBuckets(
  db: Database,
  now: Clock,
  pace: { intervalMs: number; batch: number } = {
    intervalMs: idleBucketPruneIntervalMs,
    batch: idleBucketBatch,
  },
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout;
  const pass = async () => {
    const pruned = await pruneIdleBuckets(db, now(), pace.batch).catch(
      (error) => {
        process.stderr.write(
          `rate limit pruning: ${queryFailure(error) ?? error}\n`,
        );
        return 0;
      },
    );
    if (stopped) return;
    const fullBatch = pruned === pace.batch;
    timer = setTimeout(
      pass,
      fullBatch ? Math.min(fullBatchPauseMs, pace.intervalMs) : pace.intervalMs,
    );
  };
  timer = setTimeout(pass, pace.intervalMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
