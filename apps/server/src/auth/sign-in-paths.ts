import type { SignInPaths } from "@resolay/schema";
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import type { Queryable, Transaction } from "../db/client.ts";
import { lockUserAccounts } from "../db/locks.ts";
import {
  actor,
  appUser,
  identityProvider,
  userIdentity,
} from "../db/schema.ts";
import {
  defaultWorkspaceSettings,
  readWorkspace,
  updateWorkspaceSettings,
  type WorkspaceLock,
  type WorkspaceSettings,
} from "../db/workspace.ts";
import { audit } from "./audit.ts";
import {
  type ClientInfo,
  endedWithPasswordSignIn,
  endSessions,
  passwordSessionsOf,
} from "./sessions.ts";

export const noProviderEnabled =
  "No identity provider is enabled, so with password sign-in off members could not sign in. Enable one first.";

export const ownerNotLinked =
  "No active workspace owner has an identity at an enabled identity provider, so with password sign-in off no owner could sign in again without the server's shell. Link an owner's account to an enabled provider first.";

export function lastProviderDetail(change: "Disabling" | "Deleting"): string {
  return `${change} this provider would leave members no way to sign in, because it is the only enabled identity provider and password sign-in is off.`;
}

type LinkedIdentityRef = {
  id: string;
  providerId: string;
  providerEnabled: boolean;
};

export async function passwordSignInOf(
  db: Queryable,
  lock: WorkspaceLock = {},
): Promise<boolean> {
  const workspace = await readWorkspace(db, lock);
  return (workspace?.settings ?? defaultWorkspaceSettings).passwordSignIn;
}

export function lockPasswordSignIn(tx: Transaction): Promise<boolean> {
  return passwordSignInOf(tx, { lock: "update" });
}

export function holdPasswordSignIn(tx: Transaction): Promise<boolean> {
  return passwordSignInOf(tx, { lock: "share" });
}

export async function applyPasswordSignIn(
  tx: Transaction,
  passwordSignIn: boolean,
  by: { userId: string; client: ClientInfo },
): Promise<
  | (WorkspaceSettings & { sessionsEnded: number })
  | "sign-in-lockout"
  | "owner-not-linked"
> {
  const turnsOff = (await lockPasswordSignIn(tx)) && !passwordSignIn;
  if (!(await membersCanSignIn(tx, passwordSignIn))) return "sign-in-lockout";
  if (turnsOff && !(await holdLinkedOwners(tx))) return "owner-not-linked";
  const sessionsEnded = turnsOff
    ? (await endSessions(tx, endedWithPasswordSignIn)).length
    : 0;
  await audit(tx, {
    action: "setPolicy",
    outcome: "success",
    actorId: by.userId,
    userId: by.userId,
    client: by.client,
    detail: { passwordSignIn, sessionsEnded },
  });
  return {
    ...(await updateWorkspaceSettings(tx, { passwordSignIn })),
    sessionsEnded,
  };
}

async function linkedOwners(db: Queryable): Promise<string[]> {
  const owners = await db
    .selectDistinct({ id: appUser.actorId })
    .from(appUser)
    .innerJoin(actor, eq(actor.id, appUser.actorId))
    .innerJoin(userIdentity, eq(userIdentity.userId, appUser.actorId))
    .innerJoin(
      identityProvider,
      eq(identityProvider.id, userIdentity.providerId),
    )
    .where(
      and(
        eq(appUser.owner, true),
        isNull(actor.deactivatedAt),
        eq(identityProvider.enabled, true),
      ),
    );
  return owners.map((owner) => owner.id);
}

async function holdLinkedOwners(tx: Transaction): Promise<boolean> {
  await lockUserAccounts(tx, await linkedOwners(tx), "share");
  return (await linkedOwners(tx)).length > 0;
}

export async function authPolicyOf(db: Queryable, sessionId: string | null) {
  const [passwordSignIn, passwordSessions, owners] = await Promise.all([
    passwordSignInOf(db),
    passwordSessionsOf(db, sessionId),
    linkedOwners(db),
  ]);
  return {
    passwordSignIn,
    passwordSessions,
    canTurnOffPasswordSignIn: owners.length > 0,
  };
}

export async function membersCanSignIn(
  tx: Transaction,
  passwordSignIn: boolean,
  withoutProviderId?: string,
): Promise<boolean> {
  return passwordSignIn || (await anyProviderEnabled(tx, withoutProviderId));
}

async function anyProviderEnabled(
  db: Queryable,
  withoutProviderId: string | undefined,
): Promise<boolean> {
  const [enabled] = await db
    .select({ id: identityProvider.id })
    .from(identityProvider)
    .where(
      and(
        eq(identityProvider.enabled, true),
        withoutProviderId === undefined
          ? undefined
          : ne(identityProvider.id, withoutProviderId),
      ),
    )
    .limit(1);
  return enabled !== undefined;
}

export async function lockSignInPaths(
  tx: Transaction,
  userIds: readonly string[],
): Promise<Map<string, SignInPaths<LinkedIdentityRef>>> {
  if (userIds.length === 0) return new Map();
  const accounts = await tx
    .select({ id: appUser.actorId, passwordHash: appUser.passwordHash })
    .from(appUser)
    .where(inArray(appUser.actorId, [...userIds]))
    .orderBy(asc(appUser.actorId))
    .for("update");
  const identities = await tx
    .select({
      id: userIdentity.id,
      userId: userIdentity.userId,
      providerId: userIdentity.providerId,
      providerEnabled: identityProvider.enabled,
    })
    .from(userIdentity)
    .innerJoin(
      identityProvider,
      eq(identityProvider.id, userIdentity.providerId),
    )
    .where(inArray(userIdentity.userId, [...userIds]));
  return new Map(
    accounts.map((account) => [
      account.id,
      {
        hasPassword: account.passwordHash !== null,
        identities: identities.filter(
          (identity) => identity.userId === account.id,
        ),
      },
    ]),
  );
}
