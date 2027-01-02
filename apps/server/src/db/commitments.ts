import {
  Commitment,
  type CommitmentId,
  type CommitmentList,
  type OutcomeId,
} from "@resolay/schema";
import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Refusable } from "../events/log.ts";
import type { Caller } from "../http/caller.ts";
import { pageOf } from "../http/pagination.ts";
import { type Database, one, type Transaction } from "./client.ts";
import { lockOutcomeWrite, readInOutcome } from "./outcomes.ts";
import { planningTags } from "./planning-tag.ts";
import { outcomeDecision } from "./schema.ts";

export const staleCommitment = {
  problem: "precondition-failed",
  title: "The commitment changed since the etag in If-Match",
} as const;

export const staleCommitments = {
  problem: "precondition-failed",
  title: "The project's commitments changed since the etag in If-Match",
} as const;

type Refusal =
  | typeof staleCommitment
  | typeof staleCommitments
  | { problem: "not-found" | "outcome-archived" | "commitment-settled" };

const { outcomeId: ofOutcome, itemId, version, body } = outcomeDecision;
const settled = alias(outcomeDecision, "settled");

async function shown(
  tx: Transaction,
  outcomeId: OutcomeId,
  where: SQL | undefined,
  limit = 1,
) {
  const isSettlement = and(
    eq(settled.outcomeId, outcomeId),
    eq(settled.itemId, itemId),
    eq(settled.version, 2),
  );
  const rows = await tx
    .select({ id: itemId, text: body, settlement: settled.body })
    .from(outcomeDecision)
    .leftJoin(settled, isSettlement)
    .where(and(eq(ofOutcome, outcomeId), eq(version, 1), where))
    .orderBy(desc(itemId))
    .limit(limit);
  const tag = await planningTags(tx);
  return rows.map((row) => {
    const state = row.settlement === null ? "open" : "settled";
    const etag = tag("commitment", outcomeId, row.id, state);
    return Commitment.parse({ ...row, outcomeId, etag });
  });
}

async function setTag(tx: Transaction, outcomeId: OutcomeId) {
  const rows = await tx
    .select({ id: itemId })
    .from(outcomeDecision)
    .where(and(eq(ofOutcome, outcomeId), eq(version, 1)))
    .orderBy(asc(itemId));
  const tag = await planningTags(tx);
  return tag("commitments", outcomeId, ...rows.map(({ id }) => id));
}

export const findCommitment = (
  db: Database,
  caller: Caller,
  outcomeId: OutcomeId,
  id: CommitmentId,
) =>
  readInOutcome(db, caller, outcomeId, async (tx) => {
    const [found] = await shown(tx, outcomeId, eq(itemId, id));
    return found ?? null;
  });

export const listCommitments = (
  db: Database,
  caller: Caller,
  outcomeId: OutcomeId,
  state: "open" | "settled" | undefined,
  after: string | null,
  limit: number,
): Promise<CommitmentList | null> =>
  readInOutcome(db, caller, outcomeId, async (tx) => {
    const inState = state && { open: isNull, settled: isNotNull }[state];
    const older = after ? lt(itemId, after) : undefined;
    const where = and(older, inState?.(settled.body));
    const rows = await shown(tx, outcomeId, where, limit + 1);
    const page = pageOf(rows, limit, (row) => row);
    return { ...page, etag: await setTag(tx, outcomeId) };
  });

export async function createCommitment(
  tx: Transaction,
  authenticated: Caller,
  outcomeId: OutcomeId,
  text: string,
  expectedTag: string,
): Promise<Refusable<{ id: CommitmentId }, Refusal>> {
  const access = await lockOutcomeWrite(tx, authenticated, { id: outcomeId });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  if (expectedTag !== (await setTag(tx, outcomeId)))
    return { refusal: staleCommitments };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  const actorId = access.caller.actor.id;
  const accepted = { outcomeId, version: 1, body: text, actorId } as const;
  const rows = await tx
    .insert(outcomeDecision)
    .values({ ...accepted, itemId: sql`uuidv7()` })
    .returning({ id: itemId });
  return { result: Commitment.pick({ id: true }).parse(one(rows)), events: [] };
}

export async function settleCommitment(
  tx: Transaction,
  authenticated: Caller,
  outcomeId: OutcomeId,
  id: CommitmentId,
  settlement: string,
  expectedTag: string,
): Promise<Refusable<{ id: CommitmentId }, Refusal>> {
  const access = await lockOutcomeWrite(tx, authenticated, { id: outcomeId });
  if (!access?.row) return { refusal: { problem: "not-found" } };
  const [found] = await shown(tx, outcomeId, eq(itemId, id));
  if (!found) return { refusal: { problem: "not-found" } };
  if (expectedTag !== found.etag) return { refusal: staleCommitment };
  if (access.row.archivedAt)
    return { refusal: { problem: "outcome-archived" } };
  if (found.settlement !== null)
    return { refusal: { problem: "commitment-settled" } };
  const actorId = access.caller.actor.id;
  await tx
    .insert(outcomeDecision)
    .values({ outcomeId, itemId: id, version: 2, body: settlement, actorId });
  return { result: { id }, events: [] };
}
