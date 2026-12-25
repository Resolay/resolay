import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { actsAsWorkspaceAdmin, type Reader } from "../auth/scopes.ts";
import type { Connection, Transaction } from "./client.ts";
import {
  actor,
  appUser,
  notificationFanout,
  oauthGrant,
  projectMember,
} from "./schema.ts";

const lockSpace = {
  taskGraph: 1,
  labelNames: 2,
  pushEndpoints: 3,
  emailConfiguration: 4,
  emailStartup: 5,
  identitySubject: 6,
} as const;

export async function lockIdentitySubject(
  tx: Transaction,
  providerId: string,
  subject: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.identitySubject}::integer, hashtext(${providerId} || ':' || ${subject}))`,
  );
}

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

export async function lockOAuthGrantsOf(
  tx: Transaction,
  userId: string,
): Promise<void> {
  await tx
    .select({ id: oauthGrant.id })
    .from(oauthGrant)
    .where(eq(oauthGrant.userId, userId))
    .orderBy(asc(oauthGrant.id))
    .for("update");
}

const accountLockStrength = {
  share: "share",
  change: "no key update",
  "key-change": "update",
} as const;

export type AccountLock = keyof typeof accountLockStrength;

export async function lockActor(
  tx: Transaction,
  actorId: string,
  mode: "share" | "change",
) {
  const [row] = await tx
    .select({ deactivatedAt: actor.deactivatedAt })
    .from(actor)
    .where(eq(actor.id, actorId))
    .for(accountLockStrength[mode]);
  return row;
}

export async function lockUserAccounts(
  tx: Transaction,
  userIds: readonly string[],
  mode: AccountLock,
): Promise<void> {
  if (userIds.length === 0) return;
  await tx
    .select({ id: appUser.actorId })
    .from(appUser)
    .where(inArray(appUser.actorId, [...userIds]))
    .orderBy(asc(appUser.actorId))
    .for(accountLockStrength[mode]);
}

export function lockUserAccount(
  tx: Transaction,
  userId: string,
  mode: AccountLock,
): Promise<void> {
  return lockUserAccounts(tx, [userId], mode);
}

export async function holdCallerRole<Caller extends Reader>(
  tx: Transaction,
  caller: Caller,
): Promise<Caller> {
  if (!actsAsWorkspaceAdmin(caller)) return caller;
  const [held] = await tx
    .select({ role: appUser.role })
    .from(appUser)
    .where(eq(appUser.actorId, caller.actor.id))
    .for("share");
  return held?.role === "admin" ? caller : { ...caller, authority: "member" };
}

export async function lockCallerAndTarget(
  tx: Transaction,
  callerId: string,
  targetId: string,
): Promise<{ owner: boolean } | undefined> {
  await lockUserAccounts(tx, [callerId, targetId], "change");
  const [activeAdmin] = await tx
    .select({ owner: appUser.owner })
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId))
    .where(
      and(
        eq(appUser.actorId, callerId),
        eq(appUser.role, "admin"),
        isNull(actor.deactivatedAt),
      ),
    );
  return activeAdmin;
}

export async function lockAccountForChange(
  tx: Transaction,
  id: string,
  kind: "human" | "agent",
): Promise<void> {
  if (kind === "human") await lockUserAccount(tx, id, "change");
  await lockActor(tx, id, "change");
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

export async function lockNotificationFanOut(
  tx: Transaction,
): Promise<number | null> {
  const [cursor] = await tx
    .select({ fanoutSeq: notificationFanout.fanoutSeq })
    .from(notificationFanout)
    .for("update");
  return cursor?.fanoutSeq ?? null;
}

export async function duringEmailStartup(
  connection: Connection,
  work: () => Promise<void>,
): Promise<void> {
  await connection.execute(
    sql`SELECT pg_advisory_lock(${lockSpace.emailStartup}::integer, 0)`,
  );
  try {
    await work();
  } finally {
    await connection.execute(
      sql`SELECT pg_advisory_unlock(${lockSpace.emailStartup}::integer, 0)`,
    );
  }
}

export async function holdEmailStartup(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(${lockSpace.emailStartup}::integer, 0)`,
  );
}

export async function holdEmailConfiguration(tx: Transaction): Promise<void> {
  await holdEmailStartup(tx);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(${lockSpace.emailConfiguration}::integer, 0)`,
  );
}

export async function lockEmailConfiguration(tx: Transaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.emailConfiguration}::integer, 0)`,
  );
}

export async function lockEmailOfPerson(
  tx: Transaction,
  userId: string,
): Promise<void> {
  await lockActor(tx, userId, "change");
}
