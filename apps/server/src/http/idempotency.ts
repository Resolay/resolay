import { and, eq, gt, sql } from "drizzle-orm";
import type { Context } from "hono";
import { sha256 } from "../auth/secrets.ts";
import type { Database, Transaction } from "../db/client.ts";
import { tryLockIdempotencyKey } from "../db/locks.ts";
import { idempotencyKey } from "../db/schema.ts";
import { type Refusable, transactWithEvents } from "../events/log.ts";

export type IdempotencyRequest = {
  actorId: string;
  key: string;
  fingerprint: Buffer;
};

export type StoredResponse = { status: number; body: unknown };

export type IdempotentRun<Refusal> =
  | { outcome: "answered"; response: StoredResponse; replayed: boolean }
  | { outcome: "refused"; refusal: Refusal }
  | { outcome: "running" }
  | { outcome: "reused" };

const replayWindow = sql`now() - interval '24 hours'`;

class RolledBack<Refusal> extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super("The work refused, so its transaction rolled back.");
    this.refusal = refusal;
  }
}

export function idempotencyRequest(
  c: Context,
  actorId: string,
  key: string | undefined,
  body: unknown,
): IdempotencyRequest | null {
  if (key === undefined) return null;
  return {
    actorId,
    key,
    fingerprint: sha256(
      `${c.req.method} ${c.req.path}\n${JSON.stringify(body ?? null)}`,
    ),
  };
}

async function claim(
  tx: Transaction,
  request: IdempotencyRequest,
): Promise<IdempotentRun<never> | null> {
  if (!(await tryLockIdempotencyKey(tx, request.actorId, request.key))) {
    return { outcome: "running" };
  }
  const [stored] = await tx
    .select()
    .from(idempotencyKey)
    .where(
      and(
        eq(idempotencyKey.actorId, request.actorId),
        eq(idempotencyKey.key, request.key),
        gt(idempotencyKey.createdAt, replayWindow),
      ),
    );
  if (!stored) return null;
  if (!stored.fingerprint.equals(request.fingerprint)) {
    return { outcome: "reused" };
  }
  return {
    outcome: "answered",
    response: { status: stored.responseStatus, body: stored.responseBody },
    replayed: true,
  };
}

async function remember(
  tx: Transaction,
  request: IdempotencyRequest,
  response: StoredResponse,
): Promise<void> {
  const row = {
    fingerprint: request.fingerprint,
    responseStatus: response.status,
    responseBody: response.body,
    createdAt: sql`now()`,
  };
  await tx
    .insert(idempotencyKey)
    .values({ actorId: request.actorId, key: request.key, ...row })
    .onConflictDoUpdate({
      target: [idempotencyKey.actorId, idempotencyKey.key],
      set: row,
    });
}

export async function transactIdempotently<Result, Refusal>(
  db: Database,
  request: IdempotencyRequest | null,
  work: (tx: Transaction) => Promise<Refusable<Result, Refusal>>,
  respond: (result: Result) => StoredResponse,
): Promise<IdempotentRun<Refusal>> {
  try {
    const { result } = await transactWithEvents<IdempotentRun<Refusal>>(
      db,
      async (tx) => {
        const prior = request ? await claim(tx, request) : null;
        if (prior) return { result: prior, events: [] };
        const outcome = await work(tx);
        if ("refusal" in outcome) throw new RolledBack(outcome.refusal);
        const response = respond(outcome.result);
        if (request) await remember(tx, request, response);
        return {
          result: { outcome: "answered", response, replayed: false },
          events: outcome.events,
        };
      },
    );
    return result;
  } catch (error) {
    if (error instanceof RolledBack) {
      return { outcome: "refused", refusal: error.refusal };
    }
    throw error;
  }
}
