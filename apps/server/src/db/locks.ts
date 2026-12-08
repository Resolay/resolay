import { asc, eq, sql } from "drizzle-orm";
import type { Transaction } from "./client.ts";
import { projectMember } from "./schema.ts";

const lockSpace = { taskGraph: 1, labelNames: 2, pushEndpoints: 3 } as const;

export async function lockTaskGraph(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.taskGraph}::integer, 0)`,
  );
}

const namedKinds = { label: 0, labelGroup: 1 } as const;

export async function lockLabelNames(
  tx: Transaction,
  kind: keyof typeof namedKinds,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.labelNames}::integer, ${namedKinds[kind]}::integer)`,
  );
}

export async function lockMembershipsOf(
  tx: Transaction,
  actorId: string,
): Promise<void> {
  await tx
    .select({ projectId: projectMember.projectId })
    .from(projectMember)
    .where(eq(projectMember.actorId, actorId))
    .orderBy(asc(projectMember.projectId))
    .for("update");
}

export async function lockPushEndpoint(
  tx: Transaction,
  endpointHash: Buffer,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.pushEndpoints}::integer, ${endpointHash.readInt32BE(0)}::integer)`,
  );
}

export async function tryLockIdempotencyKey(
  tx: Transaction,
  actorId: string,
  key: string,
): Promise<boolean> {
  const { rows } = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${actorId} || ':' || ${key}, 0)) AS locked`,
  );
  return rows[0]?.locked === true;
}
