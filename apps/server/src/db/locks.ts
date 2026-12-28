import { asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { narrowed, type Reader } from "../auth/scopes.ts";
import type { Connection, Transaction } from "./client.ts";
import {
  actor,
  appUser,
  notificationFanout,
  oauthGrant,
  project,
  projectMember,
} from "./schema.ts";

const lockSpace = {
  taskGraph: 1,
  labelNames: 2,
  pushEndpoints: 3,
  emailConfiguration: 4,
  emailStartup: 5,
  identitySubject: 6,
  chatClaims: 7,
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

export async function lockChatClaims(tx: Transaction): Promise<void> {
  await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '3s'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${lockSpace.chatClaims}::integer, 0)`,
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

export async function lockTeams(
  tx: Transaction,
  where: SQL,
  strength: "key share" | "no key update" | "update" = "key share",
) {
  const rows = await tx
    .select({
      id: project.id,
      visibility: project.visibility,
      deletedAt: project.deletedAt,
    })
    .from(project)
    .where(where)
    .orderBy(asc(project.id))
    .for(strength);
  return new Map(
    rows.flatMap(({ id, visibility, deletedAt }) =>
      deletedAt === null ? [[id, visibility] as const] : [],
    ),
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
  people: readonly string[] = [],
): Promise<Caller> {
  const me = caller.actor.id;
  const ids = [me, ...people];
  const held = await tx
    .select({ id: appUser.actorId, role: appUser.role, owner: appUser.owner })
    .from(appUser)
    .where(inArray(appUser.actorId, ids))
    .orderBy(asc(appUser.actorId))
    .for("share");
  const heldUsers = new Set(held.map(({ id }) => id));
  const nonUsers = ids.filter((id) => !heldUsers.has(id.toLowerCase()));
  if (nonUsers.length > 0) {
    await tx
      .select({ id: actor.id })
      .from(actor)
      .where(inArray(actor.id, nonUsers))
      .orderBy(asc(actor.id))
      .for("share");
  }
  return narrowed(
    caller,
    held.find(({ id }) => id === me),
  );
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
