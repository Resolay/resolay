import type { ProblemSlug } from "@resolay/schema";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Context } from "hono";
import { sha256 } from "../auth/secrets.ts";
import type { Database, Transaction } from "../db/client.ts";
import { tryLockIdempotencyKey } from "../db/locks.ts";
import { saveRequiredTaskPlaces } from "../db/required-tasks.ts";
import { idempotencyKey, replayWindow } from "../db/schema.ts";
import { type Refusable, transactWithEvents } from "../events/log.ts";
import type { AppEnv } from "./caller.ts";
import { type ProblemResponse, problem } from "./problem.ts";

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
  ifMatch?: string,
): IdempotencyRequest | null {
  if (key === undefined) return null;
  const precondition = ifMatch === undefined ? "" : `\nIf-Match: ${ifMatch}`;
  return {
    actorId,
    key,
    fingerprint: sha256(
      `${c.req.method} ${c.req.path}\n${JSON.stringify(body ?? null)}${precondition}`,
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

export function expectedTag(ifMatch: string | undefined): string | null {
  return ifMatch === undefined || ifMatch === "*" ? null : ifMatch.slice(1, -1);
}

export function expectedVersion(ifMatch: string | undefined): number | null {
  const tag = expectedTag(ifMatch);
  return tag === null ? null : Number(tag);
}

export function replayHeaders(
  replayed: boolean,
): Record<string, string> | Record<never, never> {
  return replayed ? { "Idempotency-Replayed": "true" } : {};
}

type Refused<Refusal extends { problem: ProblemSlug }> = Refusal extends unknown
  ? ProblemResponse<Refusal["problem"], Omit<Refusal, "problem">>
  : never;

export function unanswered<Refusal extends { problem: ProblemSlug }>(
  c: Context<AppEnv>,
  run: Exclude<IdempotentRun<Refusal>, { outcome: "answered" }>,
):
  | ProblemResponse<"idempotency-key-in-use", Record<never, never>>
  | ProblemResponse<"idempotency-key-reused", Record<never, never>>
  | Refused<Refusal> {
  switch (run.outcome) {
    case "running":
      return problem(c, "idempotency-key-in-use");
    case "reused":
      return problem(c, "idempotency-key-reused");
    case "refused": {
      const { problem: slug, ...details } = run.refusal;
      return problem(c, slug, details) as Refused<Refusal>;
    }
  }
}

export async function transactRefusable<Result, Refusal>(
  db: Database,
  work: (tx: Transaction) => Promise<Refusable<Result, Refusal>>,
): Promise<{ result: Result } | { refusal: Refusal }> {
  try {
    const { result } = await transactWithEvents<Result>(db, async (tx) => {
      const outcome = await work(tx);
      if ("refusal" in outcome) throw new RolledBack(outcome.refusal);
      await saveRequiredTaskPlaces(tx, outcome.events);
      return outcome;
    });
    return { result };
  } catch (error) {
    if (error instanceof RolledBack) return { refusal: error.refusal };
    throw error;
  }
}

export async function transactIdempotently<Result, Refusal>(
  db: Database,
  request: IdempotencyRequest | null,
  work: (tx: Transaction) => Promise<Refusable<Result, Refusal>>,
  respond: (result: Result) => StoredResponse,
): Promise<IdempotentRun<Refusal>> {
  const run = await transactRefusable<IdempotentRun<Refusal>, Refusal>(
    db,
    async (tx) => {
      const prior = request ? await claim(tx, request) : null;
      if (prior) return { result: prior, events: [] };
      const outcome = await work(tx);
      if ("refusal" in outcome) return outcome;
      const response = respond(outcome.result);
      if (request) await remember(tx, request, response);
      return {
        result: { outcome: "answered", response, replayed: false },
        events: outcome.events,
      };
    },
  );
  return "refusal" in run
    ? { outcome: "refused", refusal: run.refusal }
    : run.result;
}
